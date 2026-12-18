import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	clampPatternForEffort,
	formatModelRef,
	nextHigherCategory,
	physicalThinkingLevel,
	resolveCategoryModel,
	resolveDecisionModel,
	resolveDecisionTarget,
	thinkingLevelToEffort,
} from "../config.ts";
import {
	consumeEscalation,
	FLOOR_CLEAN_TURNS,
	LOOP_CHECK_EVERY,
	raiseFloor,
	type FusionRuntimeState,
} from "../state.ts";
import {
	FUSION_CATEGORIES,
	type ClassifierDecision,
	type FusionCategory,
	type FusionConfig,
	type FusionEffort,
	type FusionPattern,
	type FusionRouteEntryData,
	type FusionRouteState,
	type ModelLookup,
	type ResolvedDecisionTarget,
	type SessionSignals,
} from "../types.ts";
import { heuristicClassify } from "./classifier.ts";
import { countTurnToolResults, extractSessionSignals, shouldRunClassifier } from "./signals.ts";

export interface RouteRequestInput {
	reason: "user" | "continuation" | "retry" | "direct";
	thinkingLevel: ModelThinkingLevel;
	previous?: {
		model: Model<Api>;
		thinkingLevel?: ModelThinkingLevel;
	};
	failed?: {
		model: Model<Api>;
		thinkingLevel?: ModelThinkingLevel;
		message: AssistantMessage;
	};
	state?: FusionRouteState;
	messages: readonly Message[];
	contextFillRatio?: number;
	signal?: AbortSignal;
}

export interface RouteDecisionOutput {
	model: Model<Api>;
	thinkingLevel: ModelThinkingLevel;
	state?: FusionRouteState;
	routeChanged: boolean;
	routeEntry?: FusionRouteEntryData;
	usedClassifier: boolean;
}

export type ClassifierInvoker = (params: {
	target: ResolvedDecisionTarget;
	signals: SessionSignals;
	messages: readonly Message[];
	config: FusionConfig;
	signal?: AbortSignal;
}) => Promise<ClassifierDecision>;

const FALLBACK_RETRY_PATTERNS = [
	/quota|billing|credit|balance|limit exceeded|usage limit|insufficient/i,
	/context.*(length|window|overflow|too long|exceed)|maximum context|token limit/i,
	/model.*(not found|unavailable|deprecated|unsupported|access|denied)/i,
	/403|404|429/,
];

const CONTEXT_OVERFLOW_PATTERN = /context.*(length|window|overflow|too long|exceed)|maximum context|token limit/i;

const categoryRank = (category: FusionCategory): number => FUSION_CATEGORIES.indexOf(category);

/**
 * Tier upgrades are only allowed from a classifier that explicitly reports high confidence.
 * Loop length, tool errors and context pressure can trigger a check, never an escalation.
 */
function hasEscalationConfidence(decision: ClassifierDecision, config: FusionConfig): boolean {
	return decision.confidence !== undefined && decision.confidence >= config.minEscalationConfidence;
}

export function shouldFallbackOnRetry(errorMessage?: string): {
	fallback: boolean;
	upgradeCategory: boolean;
} {
	if (!errorMessage) return { fallback: false, upgradeCategory: false };
	const upgradeCategory = CONTEXT_OVERFLOW_PATTERN.test(errorMessage);
	const fallback = upgradeCategory || FALLBACK_RETRY_PATTERNS.some((re) => re.test(errorMessage));
	return { fallback, upgradeCategory };
}

/**
 * Low-confidence classifier calls can't move the tier on their own.
 * Hold the previous tier if one exists; otherwise fall back to the effort default.
 */
function gateLowConfidence(
	decision: ClassifierDecision,
	prevState: FusionRouteState | undefined,
	signals: SessionSignals,
	config: FusionConfig,
): ClassifierDecision {
	if (decision.confidence === undefined || decision.confidence >= config.minClassifierConfidence) {
		return decision;
	}
	const pct = Math.round(decision.confidence * 100);
	if (prevState) {
		return {
			category: prevState.category,
			pattern: prevState.pattern,
			shift: "stay",
			reason: `low confidence ${pct}%, held ${prevState.category}`,
			confidence: decision.confidence,
		};
	}
	const fallback = heuristicClassify(signals);
	return {
		...fallback,
		reason: `low confidence ${pct}%, ${fallback.reason}`,
		confidence: decision.confidence,
	};
}

function applyHysteresis(
	decision: ClassifierDecision,
	prevState: FusionRouteState | undefined,
	signals: SessionSignals,
	config: FusionConfig,
): { category: FusionCategory; reason: string; switchedCategory: boolean } {
	if (!prevState) {
		return { category: decision.category, reason: decision.reason, switchedCategory: true };
	}

	if (decision.category === prevState.category) {
		return { category: prevState.category, reason: decision.reason, switchedCategory: false };
	}

	const prevIdx = FUSION_CATEGORIES.indexOf(prevState.category);
	const nextIdx = FUSION_CATEGORIES.indexOf(decision.category);

	// Respect explicit stay signal to preserve prompt cache
	if (decision.shift === "stay") {
		return {
			category: prevState.category,
			reason: `sticky (${prevState.category}): ${decision.reason}`,
			switchedCategory: false,
		};
	}

	// Upgrading: requires an explicit high-confidence classifier verdict, nothing else.
	if (nextIdx > prevIdx) {
		if (decision.shift === "up" && hasEscalationConfidence(decision, config)) {
			return { category: decision.category, reason: decision.reason, switchedCategory: true };
		}
		const requiredPct = Math.round(config.minEscalationConfidence * 100);
		return {
			category: prevState.category,
			reason: `hysteresis held ${prevState.category} (upgrade needs shift=up at >=${requiredPct}% confidence)`,
			switchedCategory: false,
		};
	}

	// Downgrading: cheap tiers are the default, so come down readily on a clear downward
	// shift with no recent errors. Low-confidence verdicts are already held by the gate,
	// so a reported confidence is enough; the heuristic needs a simple cue instead.
	// Context fill is not complexity and no longer vetoes a downgrade.
	const safeDowngrade =
		decision.shift === "down" &&
		signals.recentToolErrors === 0 &&
		(decision.confidence !== undefined || signals.hasSimpleCue);

	if (safeDowngrade) {
		return { category: decision.category, reason: decision.reason, switchedCategory: true };
	}

	return {
		category: prevState.category,
		reason: `cache-sticky (${prevState.category})`,
		switchedCategory: false,
	};
}

/**
 * Mid-turn loop check. A long loop or an error burst only re-runs the classifier,
 * which answers two independent questions: best pattern for the task content, and
 * task complexity (tier). Either, both, or neither may change.
 */
interface LoopCheckContext {
	request: RouteRequestInput;
	config: FusionConfig;
	runtime: FusionRuntimeState;
	lookup: ModelLookup;
	effort: FusionEffort;
	loopState: FusionRouteState;
	turn: { calls: number; errors: number };
	decision: ClassifierDecision;
	prevRef?: string;
}

/**
 * Apply the classifier's two independent verdicts: the pattern that fits the task
 * content (ordinary confidence gate) and the tier for its complexity (high-confidence
 * `up` only). No ladder — a pattern change never forces or blocks a tier change.
 */
function buildLoopRouteUpdate(ctx: LoopCheckContext): RouteDecisionOutput | undefined {
	const { request, config, runtime, lookup, effort, loopState, turn, decision, prevRef } = ctx;
	const confident =
		decision.confidence !== undefined && decision.confidence >= config.minClassifierConfidence;
	const pattern = clampPatternForEffort(
		runtime.patternOverride ?? (confident ? decision.pattern : loopState.pattern),
		effort,
	);

	const wantsTierUp =
		decision.shift === "up" &&
		hasEscalationConfidence(decision, config) &&
		categoryRank(decision.category) > categoryRank(loopState.category);
	const tierModel = wantsTierUp
		? resolveCategoryModel(config, decision.category, lookup, prevRef ? new Set([prevRef]) : undefined)
		: undefined;
	const tierChanged = tierModel !== undefined && formatModelRef(tierModel) !== prevRef;
	const category = tierChanged ? decision.category : loopState.category;
	const patternChanged = pattern !== loopState.pattern;
	if (!tierChanged && !patternChanged) return undefined;

	const model =
		tierChanged && tierModel
			? tierModel
			: (request.previous?.model ?? resolveCategoryModel(config, category, lookup));
	if (!model) return undefined;

	const nextRef = formatModelRef(model);
	if (tierChanged) raiseFloor(runtime, category);
	const thinking = tierChanged
		? physicalThinkingLevel(category, effort)
		: (request.previous?.thinkingLevel ?? loopState.thinkingLevel);
	const pct = Math.round((decision.confidence ?? 0) * 100);
	const changes = [
		tierChanged ? `tier ${loopState.category}->${category}` : undefined,
		patternChanged ? `pattern ${loopState.pattern}->${pattern}` : undefined,
	].filter((part): part is string => part !== undefined);
	const reason = `loop recheck (${pct}% conf, ${turn.calls} calls, ${turn.errors} errors): ${changes.join(", ")} — ${decision.reason}`;

	return {
		model,
		thinkingLevel: thinking,
		state: {
			...loopState,
			category,
			pattern,
			activeModel: nextRef,
			thinkingLevel: thinking,
			reason,
			turnSequence: loopState.turnSequence + 1,
		},
		routeChanged: true,
		routeEntry: {
			fromModel: prevRef,
			toModel: nextRef,
			category,
			pattern,
			effort,
			reason,
			escalated: tierChanged || undefined,
			timestamp: Date.now(),
		},
		usedClassifier: true,
	};
}

async function runMidTurnLoopCheck(params: {
	request: RouteRequestInput;
	config: FusionConfig;
	runtime: FusionRuntimeState;
	lookup: ModelLookup;
	effort: FusionEffort;
	invokeClassifier?: ClassifierInvoker;
}): Promise<{ escalation?: RouteDecisionOutput; usedClassifier: boolean }> {
	const { request, config, runtime, lookup, effort, invokeClassifier } = params;
	const loopState = request.state;
	if (!loopState) return { usedClassifier: false };

	const turn = countTurnToolResults(request.messages);
	const checkpointHit = turn.calls >= runtime.loopCheckpoint;
	const errorHit =
		!runtime.errorRecheckDoneThisTurn && turn.errors >= config.errorEscalationThreshold;
	if (!checkpointHit && !errorHit) return { usedClassifier: false };

	// Advance the checkpoints whether or not the verdict escalates, so a long loop
	// re-checks on cadence instead of on every single tool result.
	if (checkpointHit) runtime.loopCheckpoint = turn.calls + LOOP_CHECK_EVERY;
	if (errorHit) runtime.errorRecheckDoneThisTurn = true;

	const decisionTarget = resolveDecisionTarget(config, lookup);
	if (!decisionTarget || !invokeClassifier) return { usedClassifier: false };

	const signals = extractSessionSignals({
		messages: request.messages,
		state: loopState,
		effort,
		contextFillRatio: request.contextFillRatio,
		contextWindow: request.previous?.model.contextWindow,
	});
	let decision: ClassifierDecision;
	try {
		decision = await invokeClassifier({
			target: decisionTarget,
			signals,
			messages: request.messages,
			config,
			signal: request.signal,
		});
	} catch {
		// Classifier unavailable/failed: stay put, never guess an escalation.
		return { usedClassifier: true };
	}

	const ctx: LoopCheckContext = {
		request,
		config,
		runtime,
		lookup,
		effort,
		loopState,
		turn,
		decision,
		prevRef: request.previous ? formatModelRef(request.previous.model) : loopState.activeModel,
	};
	const escalation = buildLoopRouteUpdate(ctx);
	return { escalation, usedClassifier: true };
}

interface UserTurnRoute {
	category: FusionCategory;
	pattern: FusionPattern;
	reason: string;
	usedClassifier: boolean;
}

/**
 * Classifier verdict → tier and pattern, decided separately: complexity drives the
 * tier (with hysteresis), task content drives the pattern.
 */
function applyUserTurnDecision(params: {
	decision: ClassifierDecision;
	prevState?: FusionRouteState;
	signals: SessionSignals;
	config: FusionConfig;
	runtime: FusionRuntimeState;
	effort: FusionEffort;
}): UserTurnRoute {
	const { prevState, signals, config, runtime, effort } = params;
	const decision = gateLowConfidence(params.decision, prevState, signals, config);
	const stabilized = applyHysteresis(decision, prevState, signals, config);
	const category = stabilized.category;
	let reason = stabilized.reason;
	let pattern = clampPatternForEffort(runtime.patternOverride ?? decision.pattern, effort);
	if (prevState && pattern !== prevState.pattern) {
		reason = `${reason}; pattern ${prevState.pattern}->${pattern} (${signals.taskKind})`;
	}
	// Bare "continue" keeps the working pattern instead of dropping review mid-task.
	if (prevState && signals.taskKind === "followup" && decision.shift !== "down") {
		pattern = clampPatternForEffort(runtime.patternOverride ?? prevState.pattern, effort);
	}
	return { category, pattern, reason, usedClassifier: true };
}

/** Tier + pattern for a user turn: manual override, classifier, or sticky previous route. */
async function resolveUserTurnRoute(params: {
	request: RouteRequestInput;
	config: FusionConfig;
	runtime: FusionRuntimeState;
	lookup: ModelLookup;
	effort: FusionEffort;
	signals: SessionSignals;
	invokeClassifier?: ClassifierInvoker;
}): Promise<UserTurnRoute> {
	const { request, config, runtime, lookup, effort, signals, invokeClassifier } = params;
	const prevState = request.state;

	if (runtime.categoryOverride) {
		return {
			category: runtime.categoryOverride,
			pattern: clampPatternForEffort(
				runtime.patternOverride ?? prevState?.pattern ?? (effort === "standard" ? "single" : "cascade"),
				effort,
			),
			reason: `manual category override (${runtime.categoryOverride})`,
			usedClassifier: false,
		};
	}

	const trigger = shouldRunClassifier(signals, prevState, config);
	if (!trigger.shouldClassify && prevState) {
		return {
			category: prevState.category,
			pattern: clampPatternForEffort(runtime.patternOverride ?? prevState.pattern, effort),
			reason: trigger.reason,
			usedClassifier: false,
		};
	}

	const decisionTarget = resolveDecisionTarget(config, lookup);
	if (!decisionTarget || !invokeClassifier) {
		return {
			...applyUserTurnDecision({
				decision: heuristicClassify(signals),
				prevState,
				signals,
				config,
				runtime,
				effort,
			}),
			usedClassifier: false,
		};
	}

	let decision: ClassifierDecision;
	try {
		decision = await invokeClassifier({
			target: decisionTarget,
			signals,
			messages: request.messages,
			config,
			signal: request.signal,
		});
	} catch {
		return {
			...applyUserTurnDecision({
				decision: heuristicClassify(signals),
				prevState,
				signals,
				config,
				runtime,
				effort,
			}),
			usedClassifier: true,
		};
	}
	return applyUserTurnDecision({ decision, prevState, signals, config, runtime, effort });
}

export async function routeFusionRequest(params: {
	request: RouteRequestInput;
	config: FusionConfig;
	runtime: FusionRuntimeState;
	lookup: ModelLookup;
	invokeClassifier?: ClassifierInvoker;
}): Promise<RouteDecisionOutput> {
	const { request, config, runtime, lookup, invokeClassifier } = params;
	const effort = thinkingLevelToEffort(request.thinkingLevel);

	// 1. Direct requests (compaction, title, extension calls): fast low/decision model, no state mutation.
	if (request.reason === "direct") {
		const directModel =
			resolveCategoryModel(config, "low", lookup) ?? resolveDecisionModel(config, lookup);
		if (!directModel) {
			throw new Error("Fusion has no available authenticated models for direct request");
		}
		return {
			model: directModel,
			thinkingLevel: "low",
			routeChanged: false,
			usedClassifier: false,
		};
	}

	// 2. Retries: stay sticky on transient errors, fall back on quota/model/context-overflow failures.
	if (request.reason === "retry" && request.failed) {
		const failedModel = request.failed.model;
		const failedRef = formatModelRef(failedModel);
		const retryCheck = shouldFallbackOnRetry(request.failed.message.errorMessage);
		const prevState = request.state;

		if (!retryCheck.fallback && lookup.hasConfiguredAuth(failedModel)) {
			return {
				model: failedModel,
				thinkingLevel: request.failed.thinkingLevel ?? prevState?.thinkingLevel ?? "medium",
				state: prevState,
				routeChanged: false,
				usedClassifier: false,
			};
		}

		const baseCategory = prevState?.category ?? "medium";
		const targetCategory = retryCheck.upgradeCategory ? nextHigherCategory(baseCategory) : baseCategory;
		const exclude = new Set<string>([failedRef]);
		const fallbackModel = resolveCategoryModel(config, targetCategory, lookup, exclude) ?? failedModel;
		const nextRef = formatModelRef(fallbackModel);
		const thinking = physicalThinkingLevel(targetCategory, effort);
		const reason = retryCheck.upgradeCategory
			? "retry fallback (context overflow)"
			: "retry fallback (provider/model error)";
		const pattern = clampPatternForEffort(
			runtime.patternOverride ?? prevState?.pattern ?? "single",
			effort,
		);

		const nextState: FusionRouteState = {
			category: targetCategory,
			pattern,
			effort,
			activeModel: nextRef,
			thinkingLevel: thinking,
			reason,
			turnSequence: prevState?.turnSequence ?? 1,
		};

		const changed = nextRef !== failedRef;
		return {
			model: fallbackModel,
			thinkingLevel: thinking,
			state: changed ? nextState : prevState,
			routeChanged: changed,
			routeEntry: changed
				? {
						fromModel: failedRef,
						toModel: nextRef,
						category: targetCategory,
						pattern,
						effort,
						reason,
						timestamp: Date.now(),
					}
				: undefined,
			usedClassifier: false,
		};
	}

	// 3. Continuations: honor pending Cascade escalation; otherwise stay sticky on previous physical model.
	if (request.reason === "continuation") {
		const pending = consumeEscalation(runtime);
		if (pending) {
			const prevRef = request.previous
				? formatModelRef(request.previous.model)
				: request.state?.activeModel;
			const exclude = prevRef ? new Set<string>([prevRef]) : undefined;
			const escalatedModel = resolveCategoryModel(config, pending.targetCategory, lookup, exclude);
			if (!escalatedModel) {
				throw new Error(`Fusion could not resolve an escalated model for tier "${pending.targetCategory}"`);
			}
			const nextRef = formatModelRef(escalatedModel);
			raiseFloor(runtime, pending.targetCategory);
			const thinking = physicalThinkingLevel(pending.targetCategory, effort);
			const pattern = clampPatternForEffort(
				runtime.patternOverride ?? request.state?.pattern ?? "single",
				effort,
			);
			const nextState: FusionRouteState = {
				category: pending.targetCategory,
				pattern,
				effort,
				activeModel: nextRef,
				thinkingLevel: thinking,
				reason: `cascade escalation: ${pending.reason}`,
				turnSequence: (request.state?.turnSequence ?? 0) + 1,
			};
			return {
				model: escalatedModel,
				thinkingLevel: thinking,
				state: nextState,
				routeChanged: true,
				routeEntry: {
					fromModel: pending.fromModel ?? prevRef,
					toModel: nextRef,
					category: pending.targetCategory,
					pattern,
					effort,
					reason: nextState.reason,
					escalated: true,
					timestamp: Date.now(),
				},
				usedClassifier: false,
			};
		}

		const loopCheck = await runMidTurnLoopCheck({
			request,
			config,
			runtime,
			lookup,
			effort,
			invokeClassifier,
		});
		if (loopCheck.escalation) return loopCheck.escalation;

		if (request.previous && lookup.hasConfiguredAuth(request.previous.model)) {
			return {
				model: request.previous.model,
				thinkingLevel:
					request.previous.thinkingLevel ??
					request.state?.thinkingLevel ??
					physicalThinkingLevel(request.state?.category ?? "medium", effort),
				state: request.state,
				routeChanged: false,
				usedClassifier: loopCheck.usedClassifier,
			};
		}
	}

	// 4. User turns (or continuation with no previous model): session-level complexity routing.
	const prevState = request.state;
	const prevModel = request.previous?.model;
	const prevModelRef = prevModel ? formatModelRef(prevModel) : prevState?.activeModel;

	const signals = extractSessionSignals({
		messages: request.messages,
		state: prevState,
		effort,
		contextFillRatio: request.contextFillRatio,
		contextWindow: prevModel?.contextWindow,
	});
	const contextFillPct = Math.round(signals.contextFillRatio * 100);

	const routed = await resolveUserTurnRoute({
		request,
		config,
		runtime,
		lookup,
		effort,
		signals,
		invokeClassifier,
	});
	let { category, pattern, reason } = routed;
	const usedClassifier = routed.usedClassifier;

	// Floor clamps downgrades; any upgrade over the previous tier raises the floor.
	if (!runtime.categoryOverride) {
		const carriedFloor = runtime.escalationFloor;
		const floor = carriedFloor?.category;
		if (floor && categoryRank(category) < categoryRank(floor)) {
			reason = `${reason}; held at floor ${floor}`;
			category = floor;
		}
		if (prevState && categoryRank(category) > categoryRank(prevState.category)) {
			raiseFloor(runtime, category);
		}
		// Decay after routing, and only a floor carried in from an earlier turn: a floor
		// raised by this very turn must survive it and release on the next clean turn.
		const activeFloor = runtime.escalationFloor;
		if (activeFloor && activeFloor === carriedFloor) {
			activeFloor.cleanUserTurns = signals.recentToolErrors === 0 ? activeFloor.cleanUserTurns + 1 : 0;
			if (activeFloor.cleanUserTurns >= FLOOR_CLEAN_TURNS) runtime.escalationFloor = undefined;
		}
	}

	// Keep active physical model when category did not change and previous model is still valid & authenticated
	let chosenModel: Model<Api> | undefined;
	const categoryUnchanged = prevState?.category === category;
	if (categoryUnchanged && prevModel && lookup.hasConfiguredAuth(prevModel)) {
		chosenModel = prevModel;
	} else {
		chosenModel = resolveCategoryModel(config, category, lookup);
	}

	if (!chosenModel) {
		throw new Error(`Fusion could not find any available authenticated model for category "${category}"`);
	}

	const nextModelRef = formatModelRef(chosenModel);
	const thinking = physicalThinkingLevel(category, effort);
	const modelChanged = prevModelRef !== nextModelRef;
	const patternChanged = prevState?.pattern !== pattern;
	const stateChanged =
		!prevState ||
		modelChanged ||
		patternChanged ||
		prevState.category !== category ||
		prevState.effort !== effort;

	const nextState: FusionRouteState = {
		category,
		pattern,
		effort,
		activeModel: nextModelRef,
		thinkingLevel: thinking,
		reason,
		turnSequence: (prevState?.turnSequence ?? 0) + 1,
	};

	const shouldRecordRouteEntry = !prevState || modelChanged || patternChanged;

	return {
		model: chosenModel,
		thinkingLevel: thinking,
		state: stateChanged ? nextState : prevState,
		routeChanged: shouldRecordRouteEntry,
		routeEntry: shouldRecordRouteEntry
			? {
					fromModel: prevModelRef,
					toModel: nextModelRef,
					category,
					pattern,
					effort,
					reason,
					contextFillPct,
					timestamp: Date.now(),
				}
			: undefined,
		usedClassifier,
	};
}
