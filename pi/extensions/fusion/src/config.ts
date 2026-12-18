import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	FUSION_CATEGORIES,
	type FusionCategory,
	type FusionConfig,
	type FusionConfigLoadResult,
	type FusionEffort,
	type FusionPattern,
	type ModelLookup,
	type ModelRef,
	type ResolvedDecisionTarget,
} from "./types.ts";

export const DEFAULT_CONFIG_VALUES = {
	critiqueMaxModels: 2,
	contextFillHighWatermark: 0.55,
	minClassifierConfidence: 0.6,
	minEscalationConfidence: 0.8,
	errorEscalationThreshold: 2,
	maxReviewRoundsPerTurn: 1,
} as const;

export function getDefaultConfigPath(): string {
	const srcDir = dirname(fileURLToPath(import.meta.url));
	const extensionDir = dirname(srcDir);
	const extensionsDir = dirname(extensionDir);
	const agentDir = dirname(extensionsDir);
	return join(agentDir, "fusion.json");
}

function asNonEmptyStringArray(value: unknown, fieldName: string): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`"${fieldName}" must be a non-empty array of model IDs`);
	}
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) {
			throw new Error(`"${fieldName}" entries must be non-empty strings`);
		}
		out.push(item.trim());
	}
	return out;
}

function asPositiveInt(value: unknown, fallback: number, fieldName: string, min = 1, max = 10): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`"${fieldName}" must be an integer between ${min} and ${max}`);
	}
	return value;
}

function asRatio(value: unknown, fallback: number, fieldName: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1) {
		throw new Error(`"${fieldName}" must be a number strictly between 0 and 1`);
	}
	return value;
}

export function parseFusionConfig(raw: unknown): FusionConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Config root must be a JSON object");
	}
	const obj = raw as Record<string, unknown>;

	if (typeof obj.enabled !== "boolean") {
		throw new Error(`"enabled" must be a boolean`);
	}
	if (typeof obj.provider !== "string" || obj.provider.trim().length === 0) {
		throw new Error(`"provider" must be a non-empty string`);
	}

	const decisionModels = asNonEmptyStringArray(obj.decisionModels, "decisionModels");

	if (!obj.categories || typeof obj.categories !== "object" || Array.isArray(obj.categories)) {
		throw new Error(`"categories" must be an object with "low", "medium", and "high" arrays`);
	}
	const rawCategories = obj.categories as Record<string, unknown>;
	const categories: Record<FusionCategory, string[]> = {
		low: asNonEmptyStringArray(rawCategories.low, "categories.low"),
		medium: asNonEmptyStringArray(rawCategories.medium, "categories.medium"),
		high: asNonEmptyStringArray(rawCategories.high, "categories.high"),
	};

	return {
		enabled: obj.enabled,
		provider: obj.provider.trim(),
		decisionModels,
		categories,
		critiqueMaxModels: asPositiveInt(
			obj.critiqueMaxModels,
			DEFAULT_CONFIG_VALUES.critiqueMaxModels,
			"critiqueMaxModels",
			1,
			5,
		),
		contextFillHighWatermark: asRatio(
			obj.contextFillHighWatermark,
			DEFAULT_CONFIG_VALUES.contextFillHighWatermark,
			"contextFillHighWatermark",
		),
		minClassifierConfidence: asRatio(
			obj.minClassifierConfidence,
			DEFAULT_CONFIG_VALUES.minClassifierConfidence,
			"minClassifierConfidence",
		),
		minEscalationConfidence: asRatio(
			obj.minEscalationConfidence,
			DEFAULT_CONFIG_VALUES.minEscalationConfidence,
			"minEscalationConfidence",
		),
		errorEscalationThreshold: asPositiveInt(
			obj.errorEscalationThreshold,
			DEFAULT_CONFIG_VALUES.errorEscalationThreshold,
			"errorEscalationThreshold",
			1,
			20,
		),
		maxReviewRoundsPerTurn: asPositiveInt(
			obj.maxReviewRoundsPerTurn,
			DEFAULT_CONFIG_VALUES.maxReviewRoundsPerTurn,
			"maxReviewRoundsPerTurn",
			1,
			5,
		),
	};
}

export function loadFusionConfig(configPath = getDefaultConfigPath()): FusionConfigLoadResult {
	let text: string;
	try {
		text = readFileSync(configPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") {
			return {
				ok: false,
				missing: true,
				error: `Config not found at ${configPath}`,
				path: configPath,
			};
		}
		return {
			ok: false,
			missing: false,
			error: `Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
			path: configPath,
		};
	}

	try {
		const parsed = JSON.parse(text);
		const config = parseFusionConfig(parsed);
		return { ok: true, config, path: configPath };
	} catch (error) {
		return {
			ok: false,
			missing: false,
			error: `Invalid config in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
			path: configPath,
		};
	}
}

export function parseModelRef(ref: string, defaultProvider: string): ModelRef {
	const trimmed = ref.trim();
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex > 0 && slashIndex < trimmed.length - 1) {
		return {
			provider: trimmed.slice(0, slashIndex),
			id: trimmed.slice(slashIndex + 1),
		};
	}
	return { provider: defaultProvider, id: trimmed };
}

export function formatModelRef(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function shortModelName(modelRef: string): string {
	const slashIndex = modelRef.indexOf("/");
	return slashIndex > 0 ? modelRef.slice(slashIndex + 1) : modelRef;
}

export function resolveFirstAvailable(
	refs: readonly string[],
	defaultProvider: string,
	lookup: ModelLookup,
	excludeRefs?: ReadonlySet<string>,
): Model<Api> | undefined {
	for (const raw of refs) {
		const { provider, id } = parseModelRef(raw, defaultProvider);
		const fullRef = `${provider}/${id}`;
		if (excludeRefs?.has(fullRef)) continue;
		const model = lookup.find(provider, id);
		if (model && lookup.hasConfiguredAuth(model)) {
			return model;
		}
	}
	return undefined;
}

export function resolveCategoryModel(
	config: FusionConfig,
	category: FusionCategory,
	lookup: ModelLookup,
	excludeRefs?: ReadonlySet<string>,
): Model<Api> | undefined {
	const fallbackOrder: Record<FusionCategory, readonly FusionCategory[]> = {
		low: ["low", "medium", "high"],
		medium: ["medium", "high", "low"],
		high: ["high", "medium", "low"],
	};

	for (const tier of fallbackOrder[category]) {
		const match = resolveFirstAvailable(config.categories[tier], config.provider, lookup, excludeRefs);
		if (match) return match;
	}

	if (excludeRefs && excludeRefs.size > 0) {
		for (const tier of fallbackOrder[category]) {
			const match = resolveFirstAvailable(config.categories[tier], config.provider, lookup);
			if (match) return match;
		}
	}

	return resolveFirstAvailable(config.decisionModels, config.provider, lookup);
}

export function resolveDecisionTarget(
	config: FusionConfig,
	lookup: ModelLookup,
): ResolvedDecisionTarget | undefined {
	// Pass 1: prefer System 1 classifier (decision) models
	for (const raw of config.decisionModels) {
		const { provider, id } = parseModelRef(raw, config.provider);
		const classifier = lookup.findClassifier?.(provider, id);
		if (classifier) {
			const authed = lookup.hasProviderAuth ? lookup.hasProviderAuth(provider) : true;
			if (authed) {
				return { kind: "classifier", model: classifier };
			}
		}
	}

	// Pass 2: fall back to chat models listed in decisionModels
	for (const raw of config.decisionModels) {
		const { provider, id } = parseModelRef(raw, config.provider);
		const chatModel = lookup.find(provider, id);
		if (chatModel && lookup.hasConfiguredAuth(chatModel)) {
			return { kind: "chat", model: chatModel };
		}
	}

	return undefined;
}

export function resolveDecisionModel(
	config: FusionConfig,
	lookup: ModelLookup,
	excludeRefs?: ReadonlySet<string>,
): Model<Api> | undefined {
	return (
		resolveFirstAvailable(config.decisionModels, config.provider, lookup, excludeRefs) ??
		resolveFirstAvailable(config.decisionModels, config.provider, lookup) ??
		resolveCategoryModel(config, "high", lookup, excludeRefs) ??
		resolveCategoryModel(config, "medium", lookup, excludeRefs)
	);
}

export function resolveCritiqueModels(
	config: FusionConfig,
	lookup: ModelLookup,
	drafterRef?: string,
): Model<Api>[] {
	const poolRefs = [...config.categories.high, ...config.categories.medium, ...config.decisionModels];
	const distinct: Model<Api>[] = [];
	const seen = new Set<string>();
	let drafterFallback: Model<Api> | undefined;

	for (const raw of poolRefs) {
		const { provider, id } = parseModelRef(raw, config.provider);
		const fullRef = `${provider}/${id}`;
		if (seen.has(fullRef)) continue;
		const model = lookup.find(provider, id);
		if (!model || !lookup.hasConfiguredAuth(model)) continue;

		if (drafterRef && fullRef === drafterRef) {
			if (!drafterFallback) drafterFallback = model;
			continue;
		}

		seen.add(fullRef);
		distinct.push(model);
		if (distinct.length >= config.critiqueMaxModels) break;
	}

	if (distinct.length < config.critiqueMaxModels && drafterFallback) {
		distinct.push(drafterFallback);
	}

	return distinct;
}

export function thinkingLevelToEffort(level: ModelThinkingLevel | undefined): FusionEffort {
	switch (level) {
		case "high":
		case "xhigh":
		case "max":
			return "max";
		case "medium":
			return "high";
		default:
			return "standard";
	}
}

export function allowedPatternsForEffort(effort: FusionEffort): readonly FusionPattern[] {
	if (effort === "standard") return ["single"];
	return ["single", "cascade", "critique"];
}

export function clampPatternForEffort(pattern: FusionPattern, effort: FusionEffort): FusionPattern {
	const allowed = allowedPatternsForEffort(effort);
	return allowed.includes(pattern) ? pattern : "single";
}

export function nextHigherCategory(category: FusionCategory): FusionCategory {
	const idx = FUSION_CATEGORIES.indexOf(category);
	return FUSION_CATEGORIES[Math.min(idx + 1, FUSION_CATEGORIES.length - 1)]!;
}

export function physicalThinkingLevel(
	category: FusionCategory,
	effort: FusionEffort,
): ModelThinkingLevel {
	if (effort === "standard") {
		return category === "high" ? "medium" : "low";
	}
	if (effort === "high") {
		if (category === "low") return "low";
		if (category === "medium") return "medium";
		return "high";
	}
	// max effort
	if (category === "low") return "medium";
	return "high";
}
