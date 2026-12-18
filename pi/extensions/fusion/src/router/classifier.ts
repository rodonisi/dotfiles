import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
	Context,
	Message,
	Model,
	ModelsClassifierOptions,
	ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { allowedPatternsForEffort, clampPatternForEffort } from "../config.ts";
import {
	FUSION_CATEGORIES,
	FUSION_PATTERNS,
	type ClassifierDecision,
	type ComplexityShift,
	type FusionCategory,
	type FusionConfig,
	type FusionPattern,
	type FusionTaskKind,
	type SessionSignals,
} from "../types.ts";
import { extractMessageText } from "./signals.ts";

export interface ClassifierPrompt {
	systemPrompt: string;
	userPrompt: string;
}

const VALID_SHIFTS = new Set<ComplexityShift>(["stay", "up", "down"]);

export function buildClassifierPrompt(
	signals: SessionSignals,
	messages: readonly Message[],
	config: FusionConfig,
): ClassifierPrompt {
	const allowedPatterns = allowedPatternsForEffort(signals.effort);

	const recentExcerpt = messages
		.slice(-6)
		.map((msg) => {
			const role = msg.role;
			const text = extractMessageText(msg).trim().replace(/\s+/g, " ");
			const snippet = text.length > 420 ? `${text.slice(0, 420)}…` : text;
			return `[${role}] ${snippet}`;
		})
		.join("\n");

	const systemPrompt = [
		"You are Fusion's session complexity router.",
		"Classify the current coding session turn into a model tier and execution pattern.",
		"Pick the CHEAPEST tier that can reliably do this turn. Most turns are low; medium needs real multi-file reasoning; high is rare.",
		"Loop length, tool errors, long prompts and full context are NOT complexity; never upgrade for them alone.",
		"Preserve prompt cache stability: prefer shift='stay' when difficulty is unchanged, and shift='down' for routine follow-ups.",
		"Choose the pattern from WHAT the task is, not from the tier: questions/exploration and mechanical edits need no review (single); bug fixes and full feature implementation benefit from a judge (cascade); architecture, risky migrations and security/data-loss changes benefit from parallel critique (critique).",
		"Prefer a stronger pattern over a higher tier: review on the current model is cheaper than a tier jump.",
		"Report confidence honestly in [0,1]; upgrades are only applied at high confidence.",
		"Return ONLY valid JSON matching this schema:",
		'{"category":"low"|"medium"|"high","pattern":"single"|"cascade"|"critique","shift":"stay"|"up"|"down","confidence":0.0-1.0,"reason":"short phrase <= 12 words"}',
		"",
		"Categories (default to the lowest one that fits):",
		"- low: questions, lookups, reading code, running commands, small single-file edits, routine fixes, short follow-ups",
		"- medium: multi-file feature work or debugging that needs real reasoning about how parts interact",
		"- high: novel architecture, subtle invariants/concurrency, risky migrations — only when medium would likely fail",
		"",
		`Allowed patterns for effort "${signals.effort}": ${allowedPatterns.join(", ")}.`,
		"- single: questions, exploration, reading code, mechanical edits — no review needed",
		"- cascade: bug fixes and feature implementation — draft then judge catches missed cases; preferred over a tier jump",
		"- critique: architecture/API design, risky migrations, security or data-loss changes — parallel independent critiques",
	].join("\n");

	const userPrompt = [
		`Effort: ${signals.effort}`,
		`Active category: ${signals.activeCategory ?? "none"}`,
		`Turn count: ${signals.turnCount}`,
		`Context fill: ${Math.round(signals.contextFillRatio * 100)}% (high watermark ${Math.round(config.contextFillHighWatermark * 100)}%)`,
		`Recent tool calls: ${signals.recentToolCalls} (errors: ${signals.recentToolErrors})`,
		`Current turn tool calls: ${signals.turnToolCalls} (errors: ${signals.turnToolErrors}) — loop length alone is not complexity`,
		`Task kind (heuristic): ${signals.taskKind}`,
		`Heuristics: chars=${signals.recentUserChars}, codeBlocks=${signals.hasCodeBlocks}, multiFile=${signals.hasMultiFileCue}, complexCue=${signals.hasComplexCue}, simpleCue=${signals.hasSimpleCue}`,
		"",
		"Recent conversation excerpt:",
		recentExcerpt || "(empty)",
	].join("\n");

	return { systemPrompt, userPrompt };
}

export function extractJsonObject(rawText: string): Record<string, unknown> {
	const trimmed = rawText.trim();
	// Try fenced block first
	const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		const start = candidate.indexOf("{");
		const end = candidate.lastIndexOf("}");
		if (start >= 0 && end > start) {
			parsed = JSON.parse(candidate.slice(start, end + 1));
		} else {
			throw new Error("No JSON object found in classifier output");
		}
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Classifier output is not a JSON object");
	}
	return parsed as Record<string, unknown>;
}

export function parseClassifierDecision(
	rawText: string,
	signals: SessionSignals,
): ClassifierDecision {
	const obj = extractJsonObject(rawText);

	const category = obj.category;
	if (typeof category !== "string" || !(FUSION_CATEGORIES as readonly string[]).includes(category)) {
		throw new Error(`Invalid classifier category: ${String(category)}`);
	}

	const rawPattern = typeof obj.pattern === "string" && (FUSION_PATTERNS as readonly string[]).includes(obj.pattern)
		? (obj.pattern as FusionPattern)
		: "single";

	const shift =
		typeof obj.shift === "string" && VALID_SHIFTS.has(obj.shift as ComplexityShift)
			? (obj.shift as ComplexityShift)
			: "stay";

	const reason =
		typeof obj.reason === "string" && obj.reason.trim().length > 0
			? obj.reason.trim().slice(0, 140)
			: "classified session complexity";

	const confidence =
		typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
			? Math.min(1, Math.max(0, obj.confidence))
			: undefined;

	return {
		category: category as FusionCategory,
		pattern: clampPatternForEffort(rawPattern, signals.effort),
		shift,
		reason,
		confidence,
	};
}

/**
 * Pattern follows the content of the work: review pays off on fixes and feature
 * implementation, not on questions, exploration or mechanical edits.
 */
export function patternForTaskKind(kind: FusionTaskKind, signals: SessionSignals): FusionPattern {
	if (kind === "design") return clampPatternForEffort("critique", signals.effort);
	if (kind === "feature") {
		const broad = signals.hasMultiFileCue && signals.hasComplexCue;
		return clampPatternForEffort(broad ? "critique" : "cascade", signals.effort);
	}
	if (kind === "fix") return clampPatternForEffort("cascade", signals.effort);
	return "single";
}

/** Fallback-only prompt-size thresholds; the classifier is the primary judge. */
const HEURISTIC_MEDIUM_CHARS = 900;
const HEURISTIC_HIGH_CHARS = 3000;

function defaultCategoryForEffort(effort: SessionSignals["effort"]): FusionCategory {
	return effort === "standard" ? "low" : "medium";
}

/**
 * Cheap-by-default fallback used when no classifier is available. Tool errors, context
 * fill and loop length deliberately do not raise the tier here — they are not complexity.
 */
export function heuristicClassify(signals: SessionSignals): ClassifierDecision {
	let category: FusionCategory = signals.activeCategory ?? defaultCategoryForEffort(signals.effort);
	let reason = "heuristic complexity estimate";

	if (
		signals.hasComplexCue &&
		(signals.hasMultiFileCue || signals.recentUserChars > HEURISTIC_HIGH_CHARS)
	) {
		category = "high";
		reason = "hard-problem cue with broad scope";
	} else if (signals.hasSimpleCue && !signals.hasMultiFileCue) {
		category = "low";
		reason = "simple prompt heuristic";
	} else if (signals.hasMultiFileCue || signals.recentUserChars > HEURISTIC_MEDIUM_CHARS) {
		category = "medium";
		reason = "multi-file or long-form task";
	} else if (!signals.activeCategory) {
		category = defaultCategoryForEffort(signals.effort);
		reason = `initial ${signals.effort} default`;
	} else if (!signals.hasCodeBlocks && signals.recentUserChars < 240) {
		category = "low";
		reason = "short routine follow-up";
	}

	const prevIdx = signals.activeCategory ? FUSION_CATEGORIES.indexOf(signals.activeCategory) : -1;
	const nextIdx = FUSION_CATEGORIES.indexOf(category);
	let shift: ComplexityShift = "stay";
	if (prevIdx !== -1 && prevIdx !== nextIdx) {
		shift = nextIdx > prevIdx ? "up" : "down";
	}

	return {
		category,
		pattern: patternForTaskKind(signals.taskKind, signals),
		shift,
		reason: `${reason}; ${signals.taskKind} task`,
	};
}

export type StreamSimpleFn = (
	model: Model<Api>,
	context: Context,
	options?: ModelsSimpleStreamOptions,
) => AssistantMessageEventStream;

export function assistantMessageText(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
}

export type ClassifyFn = (
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: ModelsClassifierOptions,
) => Promise<ClassifierResult>;

export function buildSystemOneClassifierContext(
	signals: SessionSignals,
	messages: readonly Message[],
	config: FusionConfig,
): ClassifierContext {
	const allowedPatterns = allowedPatternsForEffort(signals.effort);
	const recentExcerpt = messages
		.slice(-6)
		.map((msg) => {
			const text = extractMessageText(msg).trim().replace(/\s+/g, " ");
			const snippet = text.length > 420 ? `${text.slice(0, 420)}…` : text;
			return `[${msg.role}] ${snippet}`;
		})
		.join("\n");

	const patternCriteria: Record<string, string> = {
		single:
			"Questions, exploration, reading code, mechanical edits (rename/format/docs): no review needed",
	};
	if (allowedPatterns.includes("cascade")) {
		patternCriteria.cascade =
			"Bug fixes and full feature implementation: draft then judge review catches missed cases; preferred over a tier jump";
	}
	if (allowedPatterns.includes("critique")) {
		patternCriteria.critique =
			"Architecture/API design, risky migrations, security or data-loss changes: parallel independent critiques";
	}

	const questions: ClassifierContext["questions"] = {
		category: {
			type: "choice",
			instructions:
				"Pick the CHEAPEST tier that can reliably do this turn. Most turns are low; medium needs real multi-file reasoning; high is rare. Loop length, tool errors and context fill are not complexity.",
			criteria: {
				low: "Questions, lookups, reading code, running commands, small single-file edits, routine fixes, short follow-ups",
				medium: "Multi-file feature work or debugging needing real reasoning about how parts interact",
				high: "Novel architecture, subtle invariants/concurrency, risky migrations — only when medium would likely fail",
			},
		},
		shift: {
			type: "choice",
			instructions:
				"Compared to activeCategory, did the task complexity genuinely shift? Prefer 'stay' when difficulty is unchanged, 'down' when the turn is routine work a cheaper tier can do.",
			criteria: {
				stay: "Difficulty is consistent with activeCategory; keep current physical model",
				up: "Task genuinely grew harder (a long tool loop or repeated errors alone is not enough); upgrade tier",
				down: "Routine follow-up, small edit or question; a cheaper tier can handle it",
			},
		},
	};

	if (Object.keys(patternCriteria).length > 1) {
		questions.pattern = {
			type: "choice",
			instructions:
				"Choose the pattern from what the task IS, independent of tier: review pays off on fixes and feature implementation, not on questions/exploration or mechanical edits. Prefer a stronger pattern over a higher tier. For a bare 'continue', keep the current pattern.",
			criteria: patternCriteria,
		};
	}

	return {
		state: {
			effort: signals.effort,
			activeCategory: signals.activeCategory ?? "none",
			turnCount: signals.turnCount,
			contextFillPct: Math.round(signals.contextFillRatio * 100),
			contextFillHighWatermarkPct: Math.round(config.contextFillHighWatermark * 100),
			recentToolCalls: signals.recentToolCalls,
			recentToolErrors: signals.recentToolErrors,
			turnToolCalls: signals.turnToolCalls,
			turnToolErrors: signals.turnToolErrors,
			taskKind: signals.taskKind,
			activePattern: signals.activePattern ?? "none",
			tierCalibration: "cheapest capable tier wins; low is the default, medium needs multi-file reasoning, high is rare",
			patternCalibration: "pattern follows task content: trivial/mechanical=single, fix/feature=cascade, design/risky=critique; prefer pattern over tier",
			loopLengthIsNotComplexity: true,
			recentUserChars: signals.recentUserChars,
			hasCodeBlocks: signals.hasCodeBlocks,
			hasMultiFileCue: signals.hasMultiFileCue,
			hasComplexCue: signals.hasComplexCue,
			hasSimpleCue: signals.hasSimpleCue,
			recentConversation: recentExcerpt || "(empty)",
		},
		questions,
	};
}

export function parseSystemOneClassifierResult(
	result: ClassifierResult,
	signals: SessionSignals,
): ClassifierDecision {
	if (result.stopReason !== "stop") {
		throw new Error(result.errorMessage ?? `Classifier stopped with ${result.stopReason}`);
	}

	const catAns = result.answers.category;
	if (!catAns || catAns.type !== "choice" || !(FUSION_CATEGORIES as readonly string[]).includes(catAns.choice)) {
		throw new Error("System 1 classifier returned invalid category answer");
	}
	const category = catAns.choice as FusionCategory;

	const patAns = result.answers.pattern;
	const rawPattern: FusionPattern =
		patAns && patAns.type === "choice" && (FUSION_PATTERNS as readonly string[]).includes(patAns.choice)
			? (patAns.choice as FusionPattern)
			: "single";

	const shiftAns = result.answers.shift;
	const shift: ComplexityShift =
		shiftAns && shiftAns.type === "choice" && VALID_SHIFTS.has(shiftAns.choice as ComplexityShift)
			? (shiftAns.choice as ComplexityShift)
			: "stay";

	const confidencePct = Math.round((catAns.confidence ?? 0) * 100);
	const reason = `system-1 (${result.model}): ${category}/${rawPattern} (${confidencePct}% conf, shift=${shift})`;

	return {
		category,
		pattern: clampPatternForEffort(rawPattern, signals.effort),
		shift,
		reason,
		confidence: typeof catAns.confidence === "number" ? catAns.confidence : undefined,
	};
}

export async function runSystemOneClassifier(params: {
	model: ClassifierModel<ClassifierApi>;
	signals: SessionSignals;
	messages: readonly Message[];
	config: FusionConfig;
	classify: ClassifyFn;
	signal?: AbortSignal;
}): Promise<ClassifierDecision> {
	const { model, signals, messages, config, classify, signal } = params;
	const context = buildSystemOneClassifierContext(signals, messages, config);
	const result = await classify(model, context, { signal });
	return parseSystemOneClassifierResult(result, signals);
}

export async function runDecisionClassifier(params: {
	model: Model<Api>;
	signals: SessionSignals;
	messages: readonly Message[];
	config: FusionConfig;
	streamSimple: StreamSimpleFn;
	signal?: AbortSignal;
}): Promise<ClassifierDecision> {
	const { model, signals, messages, config, streamSimple, signal } = params;
	const prompt = buildClassifierPrompt(signals, messages, config);

	const stream = streamSimple(
		model,
		{
			systemPrompt: prompt.systemPrompt,
			messages: [
				{
					role: "user",
					content: prompt.userPrompt,
					timestamp: Date.now(),
				},
			],
		},
		{
			reasoning: "low",
			maxTokens: 256,
			signal,
		},
	);

	const result = await stream.result();
	if (result.stopReason === "error" || result.stopReason === "aborted") {
		throw new Error(result.errorMessage ?? `Classifier stopped with ${result.stopReason}`);
	}

	return parseClassifierDecision(assistantMessageText(result), signals);
}
