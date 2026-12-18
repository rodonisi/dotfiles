import type {
	Api,
	ClassifierApi,
	ClassifierModel,
	Model,
	ModelThinkingLevel,
} from "@earendil-works/pi-ai";

export type FusionCategory = "low" | "medium" | "high";
export type FusionPattern = "single" | "cascade" | "critique";
export type FusionEffort = "standard" | "high" | "max";
export type ComplexityShift = "stay" | "up" | "down";
/**
 * What the turn actually is. Drives the execution pattern: review pays off on fixes and
 * feature work, not on questions, exploration or mechanical edits.
 */
export type FusionTaskKind =
	| "followup"
	| "trivial"
	| "mechanical"
	| "fix"
	| "feature"
	| "design";

export const FUSION_PROVIDER = "fusion";
export const FUSION_MODEL_ID = "auto";
export const FUSION_MODEL_REF = `${FUSION_PROVIDER}/${FUSION_MODEL_ID}`;

export const FUSION_CATEGORIES: readonly FusionCategory[] = ["low", "medium", "high"];
export const FUSION_PATTERNS: readonly FusionPattern[] = ["single", "cascade", "critique"];

export interface FusionConfig {
	enabled: boolean;
	provider: string;
	decisionModels: string[];
	categories: Record<FusionCategory, string[]>;
	critiqueMaxModels: number;
	contextFillHighWatermark: number;
	minClassifierConfidence: number;
	/** Minimum classifier confidence required to move the tier up. */
	minEscalationConfidence: number;
	errorEscalationThreshold: number;
	maxReviewRoundsPerTurn: number;
}

export interface FusionConfigLoadResult {
	ok: boolean;
	config?: FusionConfig;
	missing?: boolean;
	error?: string;
	path: string;
}

export interface FusionRouteState {
	category: FusionCategory;
	pattern: FusionPattern;
	effort: FusionEffort;
	activeModel: string;
	thinkingLevel: ModelThinkingLevel;
	reason: string;
	turnSequence: number;
}

export interface SessionSignals {
	turnCount: number;
	recentUserChars: number;
	recentUserText: string;
	recentToolCalls: number;
	recentToolErrors: number;
	turnToolCalls: number;
	turnToolErrors: number;
	contextFillRatio: number;
	hasCodeBlocks: boolean;
	hasMultiFileCue: boolean;
	hasComplexCue: boolean;
	hasSimpleCue: boolean;
	taskKind: FusionTaskKind;
	activeCategory?: FusionCategory;
	activePattern?: FusionPattern;
	activeModel?: string;
	previousEffort?: FusionEffort;
	effort: FusionEffort;
}

export interface ClassifierDecision {
	category: FusionCategory;
	pattern: FusionPattern;
	reason: string;
	shift: ComplexityShift;
	/** Classifier's self-reported confidence in [0, 1]. Absent when the model does not report one. */
	confidence?: number;
}

export interface JudgeVerdict {
	verdict: "accept" | "escalate";
	targetCategory?: "medium" | "high";
	reason: string;
	guidance: string;
}

export interface SubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
	toolCalls: number;
	durationMs: number;
}

export interface CriticReport {
	model: string;
	severity: "sound" | "minor" | "major";
	summary: string;
	findings: string[];
	usage?: SubagentUsage;
	error?: string;
}

export interface FusionRouteEntryData {
	fromModel?: string;
	toModel: string;
	category: FusionCategory;
	pattern: FusionPattern;
	effort: FusionEffort;
	reason: string;
	contextFillPct?: number;
	escalated?: boolean;
	timestamp: number;
}

export interface FusionJudgeEntryData {
	model: string;
	verdict: "accept" | "escalate";
	fromCategory: FusionCategory;
	targetCategory?: FusionCategory;
	reason: string;
	guidance: string;
	usage?: SubagentUsage;
	fallbackDirect?: boolean;
	timestamp: number;
}

export interface FusionCritiqueEntryData {
	drafterModel?: string;
	models: string[];
	overallSeverity: "sound" | "minor" | "major";
	summary: string;
	reports: CriticReport[];
	totalUsage?: SubagentUsage;
	fallbackDirect?: boolean;
	timestamp: number;
}

export interface ModelRef {
	provider: string;
	id: string;
}

export type ResolvedDecisionTarget =
	| { kind: "classifier"; model: ClassifierModel<ClassifierApi> }
	| { kind: "chat"; model: Model<Api> };

export interface ModelLookup {
	find(provider: string, id: string): Model<Api> | undefined;
	hasConfiguredAuth(model: Model<Api>): boolean;
	findClassifier?(provider: string, id: string): ClassifierModel<ClassifierApi> | undefined;
	hasProviderAuth?(provider: string): boolean;
}

export interface SubagentTaskRequest {
	nodeId: string;
	agent: "fusion-judge" | "fusion-critic";
	task: string;
	systemPrompt: string;
	model: Model<Api>;
	thinking: ModelThinkingLevel;
	schema: Record<string, unknown>;
	cwd: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface SubagentTaskResult {
	ok: boolean;
	structured?: unknown;
	text?: string;
	model: string;
	usage?: SubagentUsage;
	error?: string;
	fallbackDirect?: boolean;
}

export interface SubagentProgressSnapshot {
	nodeId: string;
	agent: "fusion-judge" | "fusion-critic";
	model: string;
	status: "starting" | "running" | "completed" | "failed";
	startedAt: number;
	durationMs?: number;
	recentOutput?: string;
	tokens?: number;
	error?: string;
}

export interface SubagentRunner {
	run(
		request: SubagentTaskRequest,
		onProgress?: (snapshot: SubagentProgressSnapshot) => void,
	): Promise<SubagentTaskResult>;
}
