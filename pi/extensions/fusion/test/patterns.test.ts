import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { parseFusionConfig } from "../src/config.ts";
import { runCascadePattern } from "../src/patterns/cascade.ts";
import { runCritiquePattern } from "../src/patterns/critique.ts";
import { dispatchBeforeSettlePattern } from "../src/patterns/index.ts";
import { buildReviewContext } from "../src/patterns/prompts.ts";
import { createRuntimeState } from "../src/state.ts";
import type {
	FusionRouteState,
	ModelLookup,
	SubagentRunner,
	SubagentTaskRequest,
} from "../src/types.ts";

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

const TEST_CONFIG = parseFusionConfig({
	enabled: true,
	provider: "github-copilot",
	decisionModels: ["gpt-4.1"],
	categories: {
		low: ["gpt-4.1-mini"],
		medium: ["claude-sonnet-4.5"],
		high: ["claude-opus-4.5", "gemini-2.5-pro"],
	},
});

function makeLookup(): ModelLookup {
	const models = [
		fakeModel("github-copilot", "gpt-4.1"),
		fakeModel("github-copilot", "gpt-4.1-mini"),
		fakeModel("github-copilot", "claude-sonnet-4.5"),
		fakeModel("github-copilot", "claude-opus-4.5"),
		fakeModel("github-copilot", "gemini-2.5-pro"),
	];
	const byKey = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
	return {
		find(provider, id) {
			return byKey.get(`${provider}/${id}`);
		},
		hasConfiguredAuth() {
			return true;
		},
	};
}

const SAMPLE_MESSAGES: Message[] = [
	{ role: "user", content: "Fix the race condition in worker queue", timestamp: 1 },
	{
		role: "assistant",
		content: [{ type: "text", text: "I added a mutex guard around queue.pop()." }],
		api: "openai-responses",
		provider: "github-copilot",
		model: "claude-sonnet-4.5",
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	},
];

describe("Fusion patterns", () => {
	it("Cascade queues escalation and returns customMessage on escalate verdict", async () => {
		const runtime = createRuntimeState();
		const lookup = makeLookup();
		const runner: SubagentRunner = {
			async run(req) {
				assert.equal(req.agent, "fusion-judge");
				return {
					ok: true,
					model: `${req.model.provider}/${req.model.id}`,
					structured: {
						verdict: "escalate",
						targetCategory: "high",
						reason: "Queue push() is still unsynchronized",
						guidance: "Guard both push() and pop() and add a concurrency test.",
					},
				};
			},
		};

		const res = await runCascadePattern({
			config: TEST_CONFIG,
			runtime,
			lookup,
			runner,
			reviewContext: buildReviewContext(SAMPLE_MESSAGES),
			activeCategory: "medium",
			activeModelRef: "github-copilot/claude-sonnet-4.5",
			cwd: process.cwd(),
		});

		assert.equal(res.action, "escalate");
		assert.equal(res.targetCategory, "high");
		assert.equal(runtime.pendingEscalation?.targetCategory, "high");
		assert.match(res.customMessageContent ?? "", /Guard both push\(\) and pop\(\)/);
	});

	it("Cascade accepts draft without queuing escalation", async () => {
		const runtime = createRuntimeState();
		const lookup = makeLookup();
		const runner: SubagentRunner = {
			async run(req) {
				return {
					ok: true,
					model: `${req.model.provider}/${req.model.id}`,
					structured: {
						verdict: "accept",
						reason: "Looks solid and complete",
						guidance: "",
					},
				};
			},
		};

		const res = await runCascadePattern({
			config: TEST_CONFIG,
			runtime,
			lookup,
			runner,
			reviewContext: buildReviewContext(SAMPLE_MESSAGES),
			activeCategory: "medium",
			cwd: process.cwd(),
		});

		assert.equal(res.action, "accept");
		assert.equal(runtime.pendingEscalation, undefined);
	});

	it("Critique fans out across distinct models and aggregates non-sound findings", async () => {
		const lookup = makeLookup();
		const seenModels: string[] = [];
		const runner: SubagentRunner = {
			async run(req: SubagentTaskRequest) {
				const modelRef = `${req.model.provider}/${req.model.id}`;
				seenModels.push(modelRef);
				if (req.nodeId === "fusion-critic-1") {
					return {
						ok: true,
						model: modelRef,
						structured: {
							severity: "major",
							summary: "Deadlock risk on re-entrant lock",
							findings: ["Release mutex before invoking callback"],
						},
					};
				}
				return {
					ok: true,
					model: modelRef,
					structured: {
						severity: "sound",
						summary: "No additional issues",
						findings: [],
					},
				};
			},
		};

		const res = await runCritiquePattern({
			config: TEST_CONFIG,
			lookup,
			runner,
			reviewContext: buildReviewContext(SAMPLE_MESSAGES),
			drafterModelRef: "github-copilot/claude-sonnet-4.5",
			cwd: process.cwd(),
		});

		assert.equal(seenModels.length, 2);
		assert.notEqual(seenModels[0], seenModels[1]);
		assert.equal(res.action, "revise");
		assert.equal(res.entryData.overallSeverity, "major");
		assert.match(res.customMessageContent ?? "", /Release mutex before invoking callback/);
	});

	it("Critique settles cleanly when all critics report sound", async () => {
		const lookup = makeLookup();
		const runner: SubagentRunner = {
			async run(req) {
				return {
					ok: true,
					model: `${req.model.provider}/${req.model.id}`,
					structured: {
						severity: "sound",
						summary: "Draft is sound",
						findings: [],
					},
				};
			},
		};

		const res = await runCritiquePattern({
			config: TEST_CONFIG,
			lookup,
			runner,
			reviewContext: buildReviewContext(SAMPLE_MESSAGES),
			drafterModelRef: "github-copilot/claude-sonnet-4.5",
			cwd: process.cwd(),
		});

		assert.equal(res.action, "accept");
		assert.equal(res.customMessageContent, undefined);
	});

	it("dispatches patterns with maxReviewRoundsPerTurn guard and skips single", async () => {
		const runtime = createRuntimeState();
		const lookup = makeLookup();
		const runner: SubagentRunner = {
			async run(req) {
				return {
					ok: true,
					model: `${req.model.provider}/${req.model.id}`,
					structured: {
						verdict: "escalate",
						targetCategory: "high",
						reason: "Needs deeper fix",
						guidance: "Check error paths",
					},
				};
			},
		};

		const singleState: FusionRouteState = {
			category: "low",
			pattern: "single",
			effort: "standard",
			activeModel: "github-copilot/gpt-4.1-mini",
			thinkingLevel: "low",
			reason: "simple",
			turnSequence: 1,
		};
		const singleRes = await dispatchBeforeSettlePattern({
			config: TEST_CONFIG,
			runtime,
			routeState: singleState,
			lookup,
			runner,
			messages: SAMPLE_MESSAGES,
			existingEntries: [],
			cwd: process.cwd(),
		});
		assert.equal(singleRes, undefined);

		const cascadeState: FusionRouteState = {
			...singleState,
			category: "medium",
			pattern: "cascade",
			effort: "high",
			activeModel: "github-copilot/claude-sonnet-4.5",
		};
		const round1 = await dispatchBeforeSettlePattern({
			config: TEST_CONFIG,
			runtime,
			routeState: cascadeState,
			lookup,
			runner,
			messages: SAMPLE_MESSAGES,
			existingEntries: [],
			cwd: process.cwd(),
		});
		assert.equal(round1?.continue, true);
		assert.equal(runtime.reviewRoundsThisTurn, 1);

		// Second round in same turn must be skipped
		const round2 = await dispatchBeforeSettlePattern({
			config: TEST_CONFIG,
			runtime,
			routeState: cascadeState,
			lookup,
			runner,
			messages: SAMPLE_MESSAGES,
			existingEntries: [],
			cwd: process.cwd(),
		});
		assert.equal(round2, undefined);
	});
});
