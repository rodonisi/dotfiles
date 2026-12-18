import {
	formatModelRef,
	nextHigherCategory,
	resolveDecisionModel,
	shortModelName,
} from "../config.ts";
import { queueEscalation, type FusionRuntimeState } from "../state.ts";
import {
	FUSION_CATEGORIES,
	type FusionCategory,
	type FusionConfig,
	type FusionJudgeEntryData,
	type JudgeVerdict,
	type ModelLookup,
	type SubagentProgressSnapshot,
	type SubagentRunner,
} from "../types.ts";
import {
	buildJudgeTask,
	JUDGE_SYSTEM_PROMPT,
	JUDGE_VERDICT_SCHEMA,
	parseJudgeVerdict,
	type ReviewContext,
} from "./prompts.ts";

export interface CascadeExecutionResult {
	action: "accept" | "escalate";
	targetCategory?: FusionCategory;
	entryData: FusionJudgeEntryData;
	customMessageContent?: string;
}

function resolveEscalationCategory(
	activeCategory: FusionCategory,
	requested?: "medium" | "high",
): FusionCategory {
	const nextTier = nextHigherCategory(activeCategory);
	if (!requested) return nextTier;
	const nextIdx = FUSION_CATEGORIES.indexOf(nextTier);
	const reqIdx = FUSION_CATEGORIES.indexOf(requested);
	return FUSION_CATEGORIES[Math.max(nextIdx, reqIdx)]!;
}

export async function runCascadePattern(params: {
	config: FusionConfig;
	runtime: FusionRuntimeState;
	lookup: ModelLookup;
	runner: SubagentRunner;
	reviewContext: ReviewContext;
	activeCategory: FusionCategory;
	activeModelRef?: string;
	cwd: string;
	signal?: AbortSignal;
	onProgress?: (snapshot: SubagentProgressSnapshot) => void;
}): Promise<CascadeExecutionResult> {
	const {
		config,
		runtime,
		lookup,
		runner,
		reviewContext,
		activeCategory,
		activeModelRef,
		cwd,
		signal,
		onProgress,
	} = params;

	const judgeModel = resolveDecisionModel(config, lookup);
	if (!judgeModel) {
		const fallbackEntry: FusionJudgeEntryData = {
			model: "none",
			verdict: "accept",
			fromCategory: activeCategory,
			reason: "No authenticated decision model available for Cascade judging; accepting draft.",
			guidance: "",
			timestamp: Date.now(),
		};
		return { action: "accept", entryData: fallbackEntry };
	}

	const judgeModelRef = formatModelRef(judgeModel);
	const task = buildJudgeTask(reviewContext, activeCategory);

	const result = await runner.run(
		{
			nodeId: "fusion-judge",
			agent: "fusion-judge",
			task,
			systemPrompt: JUDGE_SYSTEM_PROMPT,
			model: judgeModel,
			thinking: "medium",
			schema: JUDGE_VERDICT_SCHEMA,
			cwd,
			signal,
			timeoutMs: 90_000,
		},
		onProgress,
	);

	let verdict: JudgeVerdict;
	if (result.ok) {
		try {
			verdict = parseJudgeVerdict(result.structured ?? result.text ?? "");
		} catch (error) {
			verdict = {
				verdict: "accept",
				reason: `Could not parse judge verdict (${error instanceof Error ? error.message : String(error)}); accepting draft.`,
				guidance: "",
			};
		}
	} else {
		verdict = {
			verdict: "accept",
			reason: `Judge did not complete (${result.error ?? "unknown error"}); accepting draft.`,
			guidance: "",
		};
	}

	// If already at highest tier and judge still says escalate, still allow one revision on high
	if (verdict.verdict === "escalate") {
		const targetCategory = resolveEscalationCategory(activeCategory, verdict.targetCategory);
		queueEscalation(runtime, {
			targetCategory,
			reason: verdict.reason,
			fromModel: activeModelRef,
		});

		const entryData: FusionJudgeEntryData = {
			model: judgeModelRef,
			verdict: "escalate",
			fromCategory: activeCategory,
			targetCategory,
			reason: verdict.reason,
			guidance: verdict.guidance,
			usage: result.usage,
			fallbackDirect: result.fallbackDirect,
			timestamp: Date.now(),
		};

		const guidanceLines = [
			`[Fusion Cascade Escalation — judged by ${shortModelName(judgeModelRef)}]`,
			`Reason: ${verdict.reason}`,
		];
		if (verdict.guidance) {
			guidanceLines.push("", "Guidance for revision:", verdict.guidance);
		}
		guidanceLines.push(
			"",
			"Build on or fix the current workspace state and provide a complete, verified final response.",
		);

		return {
			action: "escalate",
			targetCategory,
			entryData,
			customMessageContent: guidanceLines.join("\n"),
		};
	}

	const entryData: FusionJudgeEntryData = {
		model: judgeModelRef,
		verdict: "accept",
		fromCategory: activeCategory,
		reason: verdict.reason,
		guidance: verdict.guidance,
		usage: result.usage,
		fallbackDirect: result.fallbackDirect,
		timestamp: Date.now(),
	};

	return {
		action: "accept",
		entryData,
	};
}
