import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, AssistantMessage, ClassifierResult, Message, Model } from "@earendil-works/pi-ai";
import { parseFusionConfig } from "../src/config.ts";
import {
	buildClassifierPrompt,
	heuristicClassify,
	parseClassifierDecision,
	parseSystemOneClassifierResult,
	patternForTaskKind,
} from "../src/router/classifier.ts";
import { routeFusionRequest } from "../src/router/index.ts";
import { extractSessionSignals, shouldRunClassifier } from "../src/router/signals.ts";
import { createRuntimeState, queueEscalation, raiseFloor } from "../src/state.ts";
import type { FusionPattern, FusionRouteState, ModelLookup } from "../src/types.ts";

function fakeModel(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	} as Model<Api>;
}

function makeLookup(): {
	models: Record<string, Model<Api>>;
	lookup: ModelLookup;
} {
	const models = {
		low: fakeModel("github-copilot", "gpt-4.1-mini"),
		medium: fakeModel("github-copilot", "claude-sonnet-4.5"),
		medium2: fakeModel("github-copilot", "gpt-5.1-codex"),
		high: fakeModel("github-copilot", "claude-opus-4.5"),
		high2: fakeModel("github-copilot", "gemini-2.5-pro"),
		decision: fakeModel("github-copilot", "gpt-4.1"),
	};
	const byKey = new Map<string, Model<Api>>(
		Object.values(models).map((m) => [`${m.provider}/${m.id}`, m]),
	);
	return {
		models,
		lookup: {
			find(provider, id) {
				return byKey.get(`${provider}/${id}`);
			},
			hasConfiguredAuth() {
				return true;
			},
		},
	};
}

const TEST_CONFIG = parseFusionConfig({
	enabled: true,
	provider: "github-copilot",
	decisionModels: ["gpt-4.1"],
	categories: {
		low: ["gpt-4.1-mini"],
		medium: ["claude-sonnet-4.5", "gpt-5.1-codex"],
		high: ["claude-opus-4.5", "gemini-2.5-pro"],
	},
});

function userMsg(text: string): Message {
	return { role: "user", content: text, timestamp: Date.now() };
}

function toolResultMsg(isError: boolean): Message {
	return {
		role: "toolResult",
		toolCallId: "t1",
		toolName: "bash",
		content: [{ type: "text", text: isError ? "Command failed" : "ok" }],
		isError,
		timestamp: Date.now(),
	};
}

describe("Fusion router", () => {
	it("parses fenced classifier JSON and clamps pattern on standard effort", () => {
		const signals = extractSessionSignals({
			messages: [userMsg("refactor auth")],
			effort: "standard",
		});
		const parsed = parseClassifierDecision(
			'```json\n{"category":"high","pattern":"critique","shift":"up","confidence":0.91,"reason":"complex refactor"}\n```',
			signals,
		);
		assert.equal(parsed.category, "high");
		assert.equal(parsed.pattern, "single");
		assert.equal(parsed.shift, "up");
		assert.equal(parsed.confidence, 0.91);
	});

	it("leaves confidence unset when the chat classifier omits it, so upgrades stay blocked", () => {
		const signals = extractSessionSignals({
			messages: [userMsg("refactor auth")],
			effort: "standard",
		});
		const parsed = parseClassifierDecision(
			'{"category":"high","pattern":"single","shift":"up","reason":"guess"}',
			signals,
		);
		assert.equal(parsed.confidence, undefined);
	});

	it("parses System 1 classifier answers and clamps pattern on standard effort", () => {
		const signals = extractSessionSignals({
			messages: [userMsg("refactor auth across modules")],
			effort: "high",
		});
		const result = {
			api: "openai-decisions",
			provider: "github-copilot",
			model: "gpt-6-luna-decisions",
			stopReason: "stop",
			timestamp: Date.now(),
			answers: {
				category: {
					type: "choice",
					choice: "high",
					probabilities: { low: 0.05, medium: 0.15, high: 0.8 },
					confidence: 0.8,
				},
				pattern: {
					type: "choice",
					choice: "critique",
					probabilities: { single: 0.1, cascade: 0.2, critique: 0.7 },
					confidence: 0.7,
				},
				shift: {
					type: "choice",
					choice: "up",
					probabilities: { stay: 0.1, up: 0.85, down: 0.05 },
					confidence: 0.85,
				},
			},
		} as unknown as ClassifierResult;

		const decision = parseSystemOneClassifierResult(result, signals);
		assert.equal(decision.category, "high");
		assert.equal(decision.pattern, "critique");
		assert.equal(decision.shift, "up");
		assert.match(decision.reason, /system-1/);
	});

	it("stays cache-sticky on continuations and consumes pending Cascade escalations", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const state: FusionRouteState = {
			category: "medium",
			pattern: "cascade",
			effort: "high",
			activeModel: "github-copilot/claude-sonnet-4.5",
			thinkingLevel: "medium",
			reason: "initial",
			turnSequence: 1,
		};

		// Ordinary continuation stays sticky
		const sticky = await routeFusionRequest({
			request: {
				reason: "continuation",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state,
				messages: [userMsg("implement feature")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
		});
		assert.equal(sticky.model.id, "claude-sonnet-4.5");
		assert.equal(sticky.routeChanged, false);

		// Queued escalation switches to high tier on next continuation
		queueEscalation(runtime, {
			targetCategory: "high",
			reason: "missed edge case",
			fromModel: "github-copilot/claude-sonnet-4.5",
		});

		const escalated = await routeFusionRequest({
			request: {
				reason: "continuation",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state,
				messages: [userMsg("implement feature")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
		});
		assert.equal(escalated.model.id, "claude-opus-4.5");
		assert.equal(escalated.routeChanged, true);
		assert.equal(escalated.routeEntry?.escalated, true);
		assert.equal(escalated.state?.category, "high");
		assert.equal(runtime.pendingEscalation, undefined);
	});

	it("applies hysteresis when classifier reports shift=stay", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const prevState: FusionRouteState = {
			category: "medium",
			pattern: "single",
			effort: "high",
			activeModel: "github-copilot/claude-sonnet-4.5",
			thinkingLevel: "medium",
			reason: "initial",
			turnSequence: 1,
		};

		// Trigger classifier via 2 tool errors, but classifier says shift="stay"
		const decision = await routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: prevState,
				messages: [userMsg("try again"), toolResultMsg(true), toolResultMsg(true)],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "single",
				shift: "stay",
				reason: "minor blip, keep current model",
			}),
		});

		assert.equal(decision.usedClassifier, true);
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(decision.routeChanged, false);
	});

	it("triggers classification when context fill crosses high watermark", () => {
		const prevState: FusionRouteState = {
			category: "low",
			pattern: "single",
			effort: "high",
			activeModel: "github-copilot/gpt-4.1-mini",
			thinkingLevel: "low",
			reason: "simple",
			turnSequence: 2,
		};
		const signals = extractSessionSignals({
			messages: [userMsg("continue")],
			state: prevState,
			effort: "high",
			contextFillRatio: 0.62,
		});
		const trigger = shouldRunClassifier(signals, prevState, TEST_CONFIG);
		assert.equal(trigger.shouldClassify, true);
		assert.match(trigger.reason, /context fill/);
	});

	it("retries on same model for transient error, falls back on quota/context overflow", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const state: FusionRouteState = {
			category: "medium",
			pattern: "single",
			effort: "high",
			activeModel: "github-copilot/claude-sonnet-4.5",
			thinkingLevel: "medium",
			reason: "initial",
			turnSequence: 1,
		};

		const transientFailed = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "ECONNRESET temporary network hiccup",
		} as unknown as AssistantMessage;

		const transientRetry = await routeFusionRequest({
			request: {
				reason: "retry",
				thinkingLevel: "medium",
				failed: { model: models.medium, thinkingLevel: "medium", message: transientFailed },
				state,
				messages: [userMsg("hello")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
		});
		assert.equal(transientRetry.model.id, "claude-sonnet-4.5");
		assert.equal(transientRetry.routeChanged, false);

		const quotaFailed = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "429 quota exceeded for model",
		} as unknown as AssistantMessage;

		const quotaRetry = await routeFusionRequest({
			request: {
				reason: "retry",
				thinkingLevel: "medium",
				failed: { model: models.medium, thinkingLevel: "medium", message: quotaFailed },
				state,
				messages: [userMsg("hello")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
		});
		assert.equal(quotaRetry.model.id, "gpt-5.1-codex");
		assert.equal(quotaRetry.routeChanged, true);
	});

	it("routes direct requests to low tier without mutating state", async () => {
		const { lookup } = makeLookup();
		const runtime = createRuntimeState();

		const direct = await routeFusionRequest({
			request: {
				reason: "direct",
				thinkingLevel: "high",
				messages: [userMsg("summarize")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
		});
		assert.equal(direct.model.id, "gpt-4.1-mini");
		assert.equal(direct.state, undefined);
	});
});

describe("Fusion escalation floor and loop checks", () => {
	const highState: FusionRouteState = {
		category: "high",
		pattern: "single",
		effort: "high",
		activeModel: "github-copilot/claude-opus-4.5",
		thinkingLevel: "medium",
		reason: "initial",
		turnSequence: 1,
	};

	// Default pattern is critique, so a verdict that keeps critique isolates tier behaviour.
	const loopRequest = (
		models: Record<string, Model<Api>>,
		calls: number,
		errors = 0,
		pattern: FusionPattern = "critique",
	) => ({
		reason: "continuation" as const,
		thinkingLevel: "medium" as const,
		previous: { model: models.medium!, thinkingLevel: "medium" as const },
		state: {
			...highState,
			category: "medium" as const,
			pattern,
			activeModel: "github-copilot/claude-sonnet-4.5",
		},
		messages: [
			userMsg("refactor the router"),
			...Array.from({ length: calls }, (_, i) => toolResultMsg(i < errors)),
		] as Message[],
	});

	it("never escalates on loop length alone, even without a classifier", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: loopRequest(models, 40),
			config: TEST_CONFIG,
			runtime,
			lookup,
		});
		assert.equal(decision.routeChanged, false);
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(decision.usedClassifier, false);
		assert.equal(runtime.escalationFloor, undefined);
	});

	it("holds the tier when the mid-turn classifier is not confident enough", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		let calls = 0;
		const decision = await routeFusionRequest({
			request: loopRequest(models, 12, 3),
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => {
				calls++;
				return {
					category: "high",
					pattern: "critique",
					shift: "up",
					reason: "probably harder",
					confidence: 0.7,
				};
			},
		});
		assert.equal(calls, 1);
		assert.equal(decision.usedClassifier, true);
		assert.equal(decision.routeChanged, false);
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(runtime.escalationFloor, undefined);
	});

	it("escalates mid-turn only on a high-confidence classifier verdict", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: loopRequest(models, 12),
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "single",
				shift: "up",
				reason: "subtle cross-module invariant",
				confidence: 0.92,
			}),
		});
		assert.equal(decision.usedClassifier, true);
		assert.equal(decision.routeChanged, true);
		assert.equal(decision.model.id, "claude-opus-4.5");
		assert.equal(decision.state?.category, "high");
		assert.match(decision.state?.reason ?? "", /loop recheck \(92% conf/);
		assert.match(decision.state?.reason ?? "", /tier medium->high/);
		assert.equal(runtime.escalationFloor?.category, "high");
	});

	it("holds the tier when the classifier says stay despite a long loop", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: loopRequest(models, 30),
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "critique",
				shift: "stay",
				reason: "same task, just many steps",
				confidence: 0.95,
			}),
		});
		assert.equal(decision.routeChanged, false);
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(runtime.escalationFloor, undefined);
	});

	it("re-checks on cadence instead of every tool result, and survives classifier failure", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		let calls = 0;
		const invokeClassifier = async () => {
			calls++;
			throw new Error("classifier offline");
		};
		const first = await routeFusionRequest({
			request: loopRequest(models, 12),
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier,
		});
		assert.equal(first.model.id, "claude-sonnet-4.5");
		assert.equal(first.routeChanged, false);
		assert.equal(calls, 1);
		assert.equal(runtime.loopCheckpoint, 24);

		await routeFusionRequest({
			request: loopRequest(models, 18),
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier,
		});
		assert.equal(calls, 1);

		await routeFusionRequest({
			request: loopRequest(models, 24),
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier,
		});
		assert.equal(calls, 2);
	});

	it("requires high confidence for user-turn upgrades too", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const mediumState: FusionRouteState = {
			...highState,
			category: "medium",
			pattern: "critique",
			activeModel: "github-copilot/claude-sonnet-4.5",
		};
		const route = (confidence?: number) =>
			routeFusionRequest({
				request: {
					reason: "user",
					thinkingLevel: "medium",
					previous: { model: models.medium, thinkingLevel: "medium" },
					state: mediumState,
					messages: [userMsg("now redesign the whole protocol"), toolResultMsg(true), toolResultMsg(true)],
				},
				config: TEST_CONFIG,
				runtime,
				lookup,
				invokeClassifier: async () => ({
					category: "high",
					pattern: "critique",
					shift: "up",
					reason: "protocol redesign",
					confidence,
				}),
			});

		const unreported = await route(undefined);
		assert.equal(unreported.model.id, "claude-sonnet-4.5");
		assert.equal(unreported.routeChanged, false);

		const confident = await route(0.9);
		assert.equal(confident.model.id, "claude-opus-4.5");
		assert.equal(confident.state?.category, "high");
	});

	it("holds a downgrade at the floor, then clears it after one clean user turn", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		raiseFloor(runtime, "high");
		const lowDecision = async () => ({
			category: "low" as const,
			pattern: "single" as const,
			shift: "down" as const,
			reason: "simple question",
		});
		const route = (text: string) =>
			routeFusionRequest({
				request: {
					reason: "user",
					thinkingLevel: "medium",
					previous: { model: models.high, thinkingLevel: "medium" },
					state: highState,
					messages: [userMsg(text)],
				},
				config: TEST_CONFIG,
				runtime,
				lookup,
				invokeClassifier: lowDecision,
			});

		const held = await route("what is 2+2");
		assert.equal(held.state?.category, "high");
		assert.equal(held.model.id, "claude-opus-4.5");
		assert.equal(runtime.escalationFloor, undefined);

		const released = await route("and 3+3");
		assert.equal(released.state?.category, "low");
		assert.equal(released.model.id, "gpt-4.1-mini");
	});

	it("downgrades one tier on a confident downward shift even with a full context", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "medium",
				previous: { model: models.high, thinkingLevel: "medium" },
				state: highState,
				messages: [userMsg("bump the timeout to 30s")],
				contextFillRatio: 0.8,
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "medium",
				pattern: "single",
				shift: "down",
				reason: "routine one-line change",
				confidence: 0.75,
			}),
		});
		assert.equal(decision.state?.category, "medium");
		assert.equal(decision.model.id, "claude-sonnet-4.5");
	});

	it("holds the previous tier when the classifier confidence is below the gate", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const mediumState: FusionRouteState = {
			...highState,
			category: "medium",
			activeModel: "github-copilot/claude-sonnet-4.5",
		};
		const decision = await routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: mediumState,
				messages: [userMsg("completely different task")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "single",
				shift: "up",
				reason: "guess",
				confidence: 0.25,
			}),
		});
		// Unchanged state is returned as-is, so the tier staying medium proves the gate held.
		assert.equal(decision.state?.category, "medium");
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(decision.routeChanged, false);
	});
});

describe("Fusion cheap-tier bias", () => {
	const signalsFor = (text: string, extra?: { effort?: "standard" | "high" | "max"; state?: FusionRouteState }) =>
		extractSessionSignals({
			messages: [userMsg(text)],
			effort: extra?.effort ?? "high",
			state: extra?.state,
		});

	it("no longer treats bare scope words or a single file path as multi-file work", () => {
		assert.equal(signalsFor("update the files with the new timeout").hasMultiFileCue, false);
		assert.equal(signalsFor("fix the bug in src/router/index.ts").hasMultiFileCue, false);
		assert.equal(signalsFor("patch src/router/index.ts and src/state.ts").hasMultiFileCue, true);
		assert.equal(signalsFor("rename this across all modules").hasMultiFileCue, true);
	});

	it("no longer treats ordinary refactor/security words as hard problems", () => {
		assert.equal(signalsFor("refactor the router a bit").hasComplexCue, false);
		assert.equal(signalsFor("add a security header").hasComplexCue, false);
		assert.equal(signalsFor("refactor the router across the whole codebase").hasComplexCue, true);
		assert.equal(signalsFor("hunt down the race condition").hasComplexCue, true);
	});

	it("treats short follow-ups as simple turns", () => {
		assert.equal(signalsFor("make it 30s").hasSimpleCue, true);
		assert.equal(signalsFor("continue").hasSimpleCue, true);
		assert.equal(signalsFor("run the tests").hasSimpleCue, true);
	});

	it("heuristic fallback ignores tool errors and context fill", () => {
		const signals = extractSessionSignals({
			messages: [userMsg("bump the timeout"), toolResultMsg(true), toolResultMsg(true), toolResultMsg(true)],
			effort: "high",
			contextFillRatio: 0.9,
		});
		const decision = heuristicClassify(signals);
		assert.equal(decision.category, "low");
	});

	it("heuristic fallback keeps a pasted snippet out of medium", () => {
		const decision = heuristicClassify(signalsFor("format this:\n```ts\nconst a = 1;\n```"));
		assert.equal(decision.category, "low");
	});

	it("heuristic fallback still escalates genuinely broad hard work", () => {
		const decision = heuristicClassify(
			signalsFor("redesign the protocol across all modules to fix the race condition"),
		);
		assert.equal(decision.category, "high");
	});

	it("heuristic fallback drops a routine follow-up back to low", () => {
		const mediumState: FusionRouteState = {
			category: "medium",
			pattern: "single",
			effort: "high",
			activeModel: "github-copilot/claude-sonnet-4.5",
			thinkingLevel: "medium",
			reason: "initial",
			turnSequence: 1,
		};
		const decision = heuristicClassify(signalsFor("thanks, now rename it", { state: mediumState }));
		assert.equal(decision.category, "low");
		assert.equal(decision.shift, "down");
	});

	it("tells the classifier that low is the default and high is rare", () => {
		const prompt = buildClassifierPrompt(signalsFor("refactor the router"), [userMsg("refactor the router")], TEST_CONFIG);
		assert.match(prompt.systemPrompt, /CHEAPEST tier/);
		assert.match(prompt.systemPrompt, /high is rare/);
	});
});

describe("Fusion content-driven patterns", () => {
	const signalsFor = (text: string, effort: "standard" | "high" | "max" = "high") =>
		extractSessionSignals({ messages: [userMsg(text)], effort });

	it("detects the kind of work in the turn", () => {
		assert.equal(signalsFor("what does this function do?").taskKind, "trivial");
		assert.equal(signalsFor("explore how routing works here").taskKind, "trivial");
		assert.equal(signalsFor("rename the variable to userIndex").taskKind, "mechanical");
		assert.equal(signalsFor("fix the failing test in the router").taskKind, "fix");
		assert.equal(signalsFor("implement retry support for the classifier").taskKind, "feature");
		assert.equal(signalsFor("redesign the api contract for routing").taskKind, "design");
		assert.equal(signalsFor("continue").taskKind, "followup");
	});

	it("maps task kind to a pattern, clamped by effort", () => {
		assert.equal(patternForTaskKind("trivial", signalsFor("what is this")), "single");
		assert.equal(patternForTaskKind("mechanical", signalsFor("rename it")), "single");
		assert.equal(patternForTaskKind("fix", signalsFor("fix the bug")), "cascade");
		assert.equal(patternForTaskKind("feature", signalsFor("implement retries")), "cascade");
		assert.equal(patternForTaskKind("design", signalsFor("redesign the api contract")), "critique");
		// standard effort allows single only
		assert.equal(patternForTaskKind("feature", signalsFor("implement retries", "standard")), "single");
		assert.equal(patternForTaskKind("design", signalsFor("redesign it", "standard")), "single");
	});

	it("heuristic fallback picks the pattern from task content, not tier", () => {
		const feature = heuristicClassify(signalsFor("implement retry support across all modules"));
		assert.equal(feature.pattern, "cascade");
		const question = heuristicClassify(signalsFor("what does the router do?", "max"));
		assert.equal(question.pattern, "single");
	});

	const mediumSingle: FusionRouteState = {
		category: "medium",
		pattern: "single",
		effort: "high",
		activeModel: "github-copilot/claude-sonnet-4.5",
		thinkingLevel: "medium",
		reason: "initial",
		turnSequence: 1,
	};

	const userRoute = (
		models: Record<string, Model<Api>>,
		lookup: ModelLookup,
		runtime: ReturnType<typeof createRuntimeState>,
		state: FusionRouteState,
		text: string,
		verdict: { category: "low" | "medium" | "high"; pattern: FusionPattern; shift: "stay" | "up" | "down"; confidence?: number },
	) =>
		routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state,
				messages: [userMsg(text)],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({ ...verdict, reason: "verdict" }),
		});

	it("changes the pattern without touching the tier", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await userRoute(models, lookup, runtime, mediumSingle, "implement retry support", {
			category: "medium",
			pattern: "cascade",
			shift: "stay",
			confidence: 0.9,
		});
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(decision.state?.category, "medium");
		assert.equal(decision.state?.pattern, "cascade");
		assert.match(decision.state?.reason ?? "", /pattern single->cascade \(feature\)/);
		assert.equal(runtime.escalationFloor, undefined);
	});

	it("changes the tier without forcing a pattern climb", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await userRoute(models, lookup, runtime, mediumSingle, "hunt down the race condition", {
			category: "high",
			pattern: "single",
			shift: "up",
			confidence: 0.9,
		});
		assert.equal(decision.model.id, "claude-opus-4.5");
		assert.equal(decision.state?.category, "high");
		assert.equal(decision.state?.pattern, "single");
		assert.equal(runtime.escalationFloor?.category, "high");
	});

	it("applies both verdicts together when both change", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await userRoute(
			models,
			lookup,
			runtime,
			{ ...mediumSingle, pattern: "cascade" },
			"redesign the api contract for routing",
			{ category: "high", pattern: "critique", shift: "up", confidence: 0.9 },
		);
		assert.equal(decision.state?.category, "high");
		assert.equal(decision.state?.pattern, "critique");
		assert.equal(decision.model.id, "claude-opus-4.5");
	});

	it("mid-turn: pattern change on the same model while the tier holds", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: {
				reason: "continuation",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: mediumSingle,
				messages: [
					userMsg("implement retry support"),
					...Array.from({ length: 12 }, () => toolResultMsg(false)),
				],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "cascade",
				shift: "up",
				reason: "needs a second pass",
				confidence: 0.65,
			}),
		});
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(decision.state?.pattern, "cascade");
		assert.equal(decision.state?.category, "medium");
		assert.equal(decision.routeEntry?.escalated, undefined);
		assert.equal(runtime.escalationFloor, undefined);
	});

	it("mid-turn: low-confidence verdict changes neither pattern nor tier", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: {
				reason: "continuation",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: mediumSingle,
				messages: [
					userMsg("implement retry support"),
					...Array.from({ length: 12 }, () => toolResultMsg(false)),
				],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "critique",
				shift: "up",
				reason: "guessing",
				confidence: 0.4,
			}),
		});
		assert.equal(decision.routeChanged, false);
		assert.equal(decision.model.id, "claude-sonnet-4.5");
		assert.equal(runtime.escalationFloor, undefined);
	});

	it("keeps review off trivial questions even at max effort", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "high",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: { ...mediumSingle, pattern: "cascade" },
				messages: [userMsg("what does the router do?")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "medium",
				pattern: "single",
				shift: "stay",
				reason: "just a question",
				confidence: 0.9,
			}),
		});
		assert.equal(decision.state?.pattern, "single");
	});

	it("bare continuations inherit the working pattern", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		const decision = await routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: { ...mediumSingle, pattern: "cascade" },
				messages: [userMsg("continue")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "medium",
				pattern: "single",
				shift: "stay",
				reason: "same work",
				confidence: 0.9,
			}),
		});
		assert.equal(decision.state?.pattern, "cascade");
	});

	it("pinned pattern override wins over the classifier pattern", async () => {
		const { models, lookup } = makeLookup();
		const runtime = createRuntimeState();
		runtime.patternOverride = "single";
		const decision = await routeFusionRequest({
			request: {
				reason: "user",
				thinkingLevel: "medium",
				previous: { model: models.medium, thinkingLevel: "medium" },
				state: mediumSingle,
				messages: [userMsg("implement retry support for the classifier")],
			},
			config: TEST_CONFIG,
			runtime,
			lookup,
			invokeClassifier: async () => ({
				category: "high",
				pattern: "cascade",
				shift: "up",
				reason: "hard feature",
				confidence: 0.9,
			}),
		});
		assert.equal(decision.state?.pattern, "single");
		assert.equal(decision.state?.category, "high");
	});
});
