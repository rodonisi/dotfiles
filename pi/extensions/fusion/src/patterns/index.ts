import type { Message } from "@earendil-works/pi-ai";
import type { SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { FusionRuntimeState } from "../state.ts";
import type {
	FusionConfig,
	FusionRouteState,
	ModelLookup,
	SubagentProgressSnapshot,
	SubagentRunner,
} from "../types.ts";
import { runCascadePattern } from "./cascade.ts";
import { runCritiquePattern } from "./critique.ts";
import { fusionDebug } from "../debug.ts";
import { buildReviewContext } from "./prompts.ts";

export interface PatternDispatchResult {
	entries: SessionBoundaryDraft[];
	continue: boolean;
}

export async function dispatchBeforeSettlePattern(params: {
	config: FusionConfig;
	runtime: FusionRuntimeState;
	routeState: FusionRouteState | undefined;
	lookup: ModelLookup;
	runner: SubagentRunner;
	messages: readonly Message[];
	existingEntries: readonly SessionBoundaryDraft[];
	cwd: string;
	signal?: AbortSignal;
	onProgress?: (snapshot: SubagentProgressSnapshot) => void;
}): Promise<PatternDispatchResult | undefined> {
	const {
		config,
		runtime,
		routeState,
		lookup,
		runner,
		messages,
		existingEntries,
		cwd,
		signal,
		onProgress,
	} = params;

	if (!routeState) return undefined;
	if (routeState.pattern === "single") return undefined;
	if (runtime.reviewRoundsThisTurn >= config.maxReviewRoundsPerTurn) {
		fusionDebug("dispatch.skip", { reason: "review rounds exhausted", rounds: runtime.reviewRoundsThisTurn });
		return undefined;
	}

	if (signal?.aborted) {
		fusionDebug("dispatch.skip", { reason: "aborted after diff" });
		return undefined;
	}

	const reviewContext = buildReviewContext(messages);

	if (routeState.pattern === "cascade") {
		runtime.reviewRoundsThisTurn += 1;
		const cascade = await runCascadePattern({
			config,
			runtime,
			lookup,
			runner,
			reviewContext,
			activeCategory: routeState.category,
			activeModelRef: routeState.activeModel,
			cwd,
			signal,
			onProgress,
		});

		if (signal?.aborted) return undefined;

		if (cascade.action === "escalate" && cascade.customMessageContent) {
			return {
				entries: [
					...existingEntries,
					{
						type: "custom_message",
						customType: "fusion-judge",
						content: cascade.customMessageContent,
						display: true,
						details: cascade.entryData,
					},
				],
				continue: true,
			};
		}

		return {
			entries: [
				...existingEntries,
				{
					type: "custom",
					customType: "fusion-judge",
					data: cascade.entryData,
				},
			],
			continue: false,
		};
	}

	if (routeState.pattern === "critique") {
		runtime.reviewRoundsThisTurn += 1;
		const critique = await runCritiquePattern({
			config,
			lookup,
			runner,
			reviewContext,
			drafterModelRef: routeState.activeModel,
			cwd,
			signal,
			onProgress,
		});

		if (signal?.aborted) return undefined;

		if (critique.action === "revise" && critique.customMessageContent) {
			return {
				entries: [
					...existingEntries,
					{
						type: "custom_message",
						customType: "fusion-critique",
						content: critique.customMessageContent,
						display: true,
						details: critique.entryData,
					},
				],
				continue: true,
			};
		}

		return {
			entries: [
				...existingEntries,
				{
					type: "custom",
					customType: "fusion-critique",
					data: critique.entryData,
				},
			],
			continue: false,
		};
	}

	return undefined;
}
