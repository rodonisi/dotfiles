import {
	formatModelRef,
	resolveCritiqueModels,
	shortModelName,
} from "../config.ts";
import type {
	CriticReport,
	FusionConfig,
	FusionCritiqueEntryData,
	ModelLookup,
	SubagentProgressSnapshot,
	SubagentRunner,
	SubagentUsage,
} from "../types.ts";
import {
	buildCriticTask,
	CRITIC_REPORT_SCHEMA,
	CRITIC_SYSTEM_PROMPT,
	parseCriticReport,
	type ReviewContext,
} from "./prompts.ts";

export interface CritiqueExecutionResult {
	action: "accept" | "revise";
	entryData: FusionCritiqueEntryData;
	customMessageContent?: string;
}

function sumUsage(reports: readonly CriticReport[]): SubagentUsage | undefined {
	let any = false;
	const total: SubagentUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		turns: 0,
		toolCalls: 0,
		durationMs: 0,
	};
	for (const r of reports) {
		if (!r.usage) continue;
		any = true;
		total.input += r.usage.input;
		total.output += r.usage.output;
		total.cacheRead += r.usage.cacheRead;
		total.cacheWrite += r.usage.cacheWrite;
		total.cost += r.usage.cost;
		total.turns += r.usage.turns;
		total.toolCalls += r.usage.toolCalls;
		total.durationMs = Math.max(total.durationMs, r.usage.durationMs);
	}
	return any ? total : undefined;
}

function computeOverallSeverity(reports: readonly CriticReport[]): "sound" | "minor" | "major" {
	let severity: "sound" | "minor" | "major" = "sound";
	for (const report of reports) {
		if (report.severity === "major") return "major";
		if (report.severity === "minor") severity = "minor";
	}
	return severity;
}

export async function runCritiquePattern(params: {
	config: FusionConfig;
	lookup: ModelLookup;
	runner: SubagentRunner;
	reviewContext: ReviewContext;
	drafterModelRef?: string;
	cwd: string;
	signal?: AbortSignal;
	onProgress?: (snapshot: SubagentProgressSnapshot) => void;
}): Promise<CritiqueExecutionResult> {
	const {
		config,
		lookup,
		runner,
		reviewContext,
		drafterModelRef,
		cwd,
		signal,
		onProgress,
	} = params;

	const criticModels = resolveCritiqueModels(config, lookup, drafterModelRef);
	if (criticModels.length === 0) {
		return {
			action: "accept",
			entryData: {
				drafterModel: drafterModelRef,
				models: [],
				overallSeverity: "sound",
				summary: "No authenticated critic models available; accepting draft.",
				reports: [],
				timestamp: Date.now(),
			},
		};
	}

	const modelRefs = criticModels.map((m) => formatModelRef(m));
	let usedDirectFallback = false;

	const settled = await Promise.allSettled(
		criticModels.map(async (model, idx): Promise<CriticReport> => {
			const modelRef = formatModelRef(model);
			const task = buildCriticTask(reviewContext, idx, criticModels.length);
			const res = await runner.run(
				{
					nodeId: `fusion-critic-${idx + 1}`,
					agent: "fusion-critic",
					task,
					systemPrompt: CRITIC_SYSTEM_PROMPT,
					model,
					thinking: "medium",
					schema: CRITIC_REPORT_SCHEMA,
					cwd,
					signal,
					timeoutMs: 90_000,
				},
				onProgress,
			);

			if (res.fallbackDirect) usedDirectFallback = true;

			if (!res.ok) {
				return {
					model: modelRef,
					severity: "sound",
					summary: `Critic failed: ${res.error ?? "unknown error"}`,
					findings: [],
					usage: res.usage,
					error: res.error ?? "unknown error",
				};
			}

			try {
				const parsed = parseCriticReport(res.structured ?? res.text ?? "", modelRef);
				return { ...parsed, usage: res.usage };
			} catch (error) {
				return {
					model: modelRef,
					severity: "sound",
					summary: `Could not parse critic output: ${error instanceof Error ? error.message : String(error)}`,
					findings: [],
					usage: res.usage,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		}),
	);

	const reports: CriticReport[] = settled.map((item, idx) => {
		if (item.status === "fulfilled") return item.value;
		return {
			model: modelRefs[idx] ?? "unknown",
			severity: "sound",
			summary: `Critic rejected: ${item.reason instanceof Error ? item.reason.message : String(item.reason)}`,
			findings: [],
			error: item.reason instanceof Error ? item.reason.message : String(item.reason),
		};
	});

	const actionable = reports.filter((r) => r.severity !== "sound" && r.findings.length > 0);
	const overallSeverity = computeOverallSeverity(reports);
	const totalUsage = sumUsage(reports);

	if (actionable.length === 0) {
		const summary =
			reports.length === 1
				? reports[0]!.summary
				: `${reports.length} critics reviewed the draft and found no actionable issues.`;
		return {
			action: "accept",
			entryData: {
				drafterModel: drafterModelRef,
				models: modelRefs,
				overallSeverity: "sound",
				summary,
				reports,
				totalUsage,
				fallbackDirect: usedDirectFallback,
				timestamp: Date.now(),
			},
		};
	}

	const combinedLines: string[] = [
		`[Fusion Critique — ${actionable.length} of ${reports.length} critic(s) reported ${overallSeverity} findings]`,
		"",
	];

	for (const report of actionable) {
		combinedLines.push(`### ${shortModelName(report.model)} (${report.severity})`);
		combinedLines.push(report.summary);
		for (const finding of report.findings) {
			combinedLines.push(`- ${finding}`);
		}
		combinedLines.push("");
	}

	combinedLines.push(
		"Address the valid findings above, update any affected files if needed, and provide a revised final response.",
	);

	const summary = actionable
		.map((r) => `${shortModelName(r.model)} (${r.severity}): ${r.findings.length} finding(s)`)
		.join(" · ");

	return {
		action: "revise",
		entryData: {
			drafterModel: drafterModelRef,
			models: modelRefs,
			overallSeverity,
			summary,
			reports,
			totalUsage,
			fallbackDirect: usedDirectFallback,
			timestamp: Date.now(),
		},
		customMessageContent: combinedLines.join("\n"),
	};
}
