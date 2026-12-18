import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import {
	clampPatternForEffort,
	DEFAULT_CONFIG_VALUES,
	loadFusionConfig,
	parseFusionConfig,
	parseModelRef,
	resolveCategoryModel,
	resolveCritiqueModels,
	resolveDecisionModel,
	resolveDecisionTarget,
	thinkingLevelToEffort,
} from "../src/config.ts";
import type { ModelLookup } from "../src/types.ts";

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

function fakeLookup(models: Model<Api>[], unauthedRefs: Set<string> = new Set()): ModelLookup {
	const map = new Map<string, Model<Api>>();
	for (const m of models) {
		map.set(`${m.provider}/${m.id}`, m);
	}
	return {
		find(provider, id) {
			return map.get(`${provider}/${id}`);
		},
		hasConfiguredAuth(model) {
			return !unauthedRefs.has(`${model.provider}/${model.id}`);
		},
	};
}

describe("Fusion config", () => {
	it("parses minimal required config and fills defaults", () => {
		const config = parseFusionConfig({
			enabled: true,
			provider: "github-copilot",
			decisionModels: ["gpt-4.1"],
			categories: {
				low: ["gpt-4.1-mini"],
				medium: ["claude-sonnet-4.5"],
				high: ["claude-opus-4.5"],
			},
		});

		assert.equal(config.enabled, true);
		assert.equal(config.provider, "github-copilot");
		assert.equal(config.critiqueMaxModels, DEFAULT_CONFIG_VALUES.critiqueMaxModels);
		assert.equal(config.contextFillHighWatermark, DEFAULT_CONFIG_VALUES.contextFillHighWatermark);
		assert.equal(config.minClassifierConfidence, DEFAULT_CONFIG_VALUES.minClassifierConfidence);
		assert.equal(config.minEscalationConfidence, DEFAULT_CONFIG_VALUES.minEscalationConfidence);
		assert.ok(config.minEscalationConfidence > config.minClassifierConfidence);
		assert.equal(config.errorEscalationThreshold, DEFAULT_CONFIG_VALUES.errorEscalationThreshold);
		assert.equal(config.maxReviewRoundsPerTurn, DEFAULT_CONFIG_VALUES.maxReviewRoundsPerTurn);
	});

	it("accepts enabled: false cleanly", () => {
		const config = parseFusionConfig({
			enabled: false,
			provider: "anthropic",
			decisionModels: ["claude-haiku-4-5"],
			categories: {
				low: ["claude-haiku-4-5"],
				medium: ["claude-sonnet-4-5"],
				high: ["claude-opus-4-5"],
			},
		});
		assert.equal(config.enabled, false);
	});

	it("returns missing: true without throwing when config file does not exist", () => {
		const dir = mkdtempSync(join(tmpdir(), "fusion-cfg-"));
		try {
			const result = loadFusionConfig(join(dir, "missing.json"));
			assert.equal(result.ok, false);
			assert.equal(result.missing, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns error without throwing on malformed JSON", () => {
		const dir = mkdtempSync(join(tmpdir(), "fusion-cfg-"));
		try {
			const file = join(dir, "bad.json");
			writeFileSync(file, "{not valid json", "utf8");
			const result = loadFusionConfig(file);
			assert.equal(result.ok, false);
			assert.equal(result.missing, false);
			assert.match(result.error ?? "", /Invalid config/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves unqualified and provider-qualified model refs with auth fallbacks", () => {
		assert.deepEqual(parseModelRef("gpt-4.1", "github-copilot"), {
			provider: "github-copilot",
			id: "gpt-4.1",
		});
		assert.deepEqual(parseModelRef("anthropic/claude-opus-4-5", "github-copilot"), {
			provider: "anthropic",
			id: "claude-opus-4-5",
		});

		const config = parseFusionConfig({
			enabled: true,
			provider: "github-copilot",
			decisionModels: ["unauthed-model", "anthropic/claude-sonnet-4-5"],
			categories: {
				low: ["missing-low", "gpt-4.1-mini"],
				medium: ["anthropic/claude-sonnet-4-5"],
				high: ["claude-opus-4.5", "gemini-2.5-pro"],
			},
		});

		const lookup = fakeLookup(
			[
				fakeModel("github-copilot", "unauthed-model"),
				fakeModel("github-copilot", "gpt-4.1-mini"),
				fakeModel("anthropic", "claude-sonnet-4-5"),
				fakeModel("github-copilot", "claude-opus-4.5"),
				fakeModel("github-copilot", "gemini-2.5-pro"),
			],
			new Set(["github-copilot/unauthed-model"]),
		);

		const dec = resolveDecisionModel(config, lookup);
		assert.equal(dec?.provider, "anthropic");
		assert.equal(dec?.id, "claude-sonnet-4-5");

		const low = resolveCategoryModel(config, "low", lookup);
		assert.equal(low?.id, "gpt-4.1-mini");

		// Critique prefers models distinct from drafter
		const critics = resolveCritiqueModels(config, lookup, "github-copilot/claude-opus-4.5");
		assert.equal(critics.length, 2);
		assert.deepEqual(
			critics.map((m) => `${m.provider}/${m.id}`),
			["github-copilot/gemini-2.5-pro", "anthropic/claude-sonnet-4-5"],
		);
	});

	it("prefers System 1 classifier models over chat models in decisionModels and falls back cleanly", () => {
		const config = parseFusionConfig({
			enabled: true,
			provider: "github-copilot",
			decisionModels: ["gpt-6-luna", "gpt-6-luna-decisions", "microsoft-decision-1"],
			categories: {
				low: ["gpt-6-luna"],
				medium: ["claude-sonnet-5.5"],
				high: ["claude-opus-5.5"],
			},
		});

		const chatLuna = fakeModel("github-copilot", "gpt-6-luna");
		const classifierLuna = {
			type: "classifier",
			id: "gpt-6-luna-decisions",
			name: "GPT-6 Luna Decisions",
			api: "openai-decisions",
			provider: "github-copilot",
		} as ClassifierModel<ClassifierApi>;

		const withClassifier: ModelLookup = {
			find: (p, id) => (p === "github-copilot" && id === "gpt-6-luna" ? chatLuna : undefined),
			hasConfiguredAuth: () => true,
			findClassifier: (p, id) =>
				p === "github-copilot" && id === "gpt-6-luna-decisions" ? classifierLuna : undefined,
			hasProviderAuth: () => true,
		};

		const target1 = resolveDecisionTarget(config, withClassifier);
		assert.equal(target1?.kind, "classifier");
		assert.equal(target1?.model.id, "gpt-6-luna-decisions");

		// When no classifier is available, falls back to chat model in decisionModels
		const chatOnly: ModelLookup = {
			find: (p, id) => (p === "github-copilot" && id === "gpt-6-luna" ? chatLuna : undefined),
			hasConfiguredAuth: () => true,
			findClassifier: () => undefined,
			hasProviderAuth: () => true,
		};

		const target2 = resolveDecisionTarget(config, chatOnly);
		assert.equal(target2?.kind, "chat");
		assert.equal(target2?.model.id, "gpt-6-luna");
	});

	it("maps thinking levels to effort and clamps patterns", () => {
		assert.equal(thinkingLevelToEffort("low"), "standard");
		assert.equal(thinkingLevelToEffort("medium"), "high");
		assert.equal(thinkingLevelToEffort("high"), "max");

		assert.equal(clampPatternForEffort("cascade", "standard"), "single");
		assert.equal(clampPatternForEffort("critique", "standard"), "single");
		assert.equal(clampPatternForEffort("cascade", "high"), "cascade");
		assert.equal(clampPatternForEffort("critique", "max"), "critique");
	});
});
