import {
	getMarkdownTheme,
	type ExtensionAPI,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { shortModelName } from "../config.ts";
import type {
	FusionCritiqueEntryData,
	FusionJudgeEntryData,
	FusionRouteEntryData,
	SubagentUsage,
} from "../types.ts";

function formatUsageLine(
	models: string | string[],
	usage?: SubagentUsage,
	fallbackDirect?: boolean,
): string {
	const modelPart = Array.isArray(models)
		? models.map((m) => shortModelName(m)).join(", ")
		: shortModelName(models);
	const parts: string[] = [modelPart];

	if (usage) {
		const totalTok = usage.input + usage.output;
		if (totalTok > 0) parts.push(`${totalTok.toLocaleString()} tok`);
		if (usage.cost > 0) parts.push(`$${usage.cost.toFixed(4)}`);
		if (usage.durationMs > 0) parts.push(`${(usage.durationMs / 1000).toFixed(1)}s`);
	}
	if (fallbackDirect) {
		parts.push("direct fallback");
	}
	return parts.join(" · ");
}

function renderJudgeBox(
	data: FusionJudgeEntryData,
	expanded: boolean,
	theme: Theme,
	padX = 1,
): Box {
	const box = new Box(padX, 1, (text) => theme.bg("customMessageBg", text));
	const isEscalate = data.verdict === "escalate";
	const headerColor = isEscalate ? "warning" : "accent";
	const verdictTag = isEscalate
		? `ESCALATE → ${data.targetCategory ?? "high"}`
		: "ACCEPT";

	box.addChild(
		new Text(
			`${theme.fg(headerColor, "◆ FUSION · JUDGE")} ${theme.fg("muted", "·")} ${theme.fg(headerColor, verdictTag)}`,
			0,
			0,
		),
	);
	box.addChild(
		new Text(
			theme.fg("dim", formatUsageLine(data.model, data.usage, data.fallbackDirect)),
			0,
			0,
		),
	);

	const bodyLines = [`**Reason:** ${data.reason}`];
	if (data.guidance) {
		bodyLines.push("", "**Guidance:**", data.guidance);
	}

	if (expanded) {
		box.addChild(new Markdown(bodyLines.join("\n"), 0, 1, getMarkdownTheme()));
	} else {
		const summaryText = `${data.reason} ${theme.fg("dim", "(Ctrl+O to expand)")}`;
		box.addChild(new Text(summaryText, 0, 0));
	}

	return box;
}

function renderCritiqueBox(
	data: FusionCritiqueEntryData,
	expanded: boolean,
	theme: Theme,
	padX = 1,
): Box {
	const box = new Box(padX, 1, (text) => theme.bg("customMessageBg", text));
	const isSound = data.overallSeverity === "sound";
	const headerColor = isSound ? "accent" : "warning";
	const severityTag = data.overallSeverity.toUpperCase();

	box.addChild(
		new Text(
			`${theme.fg(headerColor, "◆ FUSION · CRITIQUE")} ${theme.fg("muted", "·")} ${theme.fg(headerColor, severityTag)}`,
			0,
			0,
		),
	);
	box.addChild(
		new Text(
			theme.fg("dim", formatUsageLine(data.models, data.totalUsage, data.fallbackDirect)),
			0,
			0,
		),
	);

	if (expanded) {
		const mdLines: string[] = [];
		for (const report of data.reports) {
			mdLines.push(`### ${shortModelName(report.model)} (${report.severity})`);
			mdLines.push(report.summary);
			for (const finding of report.findings) {
				mdLines.push(`- ${finding}`);
			}
			mdLines.push("");
		}
		const content = mdLines.join("\n").trim() || data.summary;
		box.addChild(new Markdown(content, 0, 1, getMarkdownTheme()));
	} else {
		const summaryText = `${data.summary} ${theme.fg("dim", "(Ctrl+O to expand)")}`;
		box.addChild(new Text(summaryText, 0, 0));
	}

	return box;
}

export function registerFusionRenderers(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<FusionRouteEntryData>(
		"fusion-route",
		(entry, { expanded }, theme) => {
			const data = entry.data;
			if (!data) return undefined;

			const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
			const toShort = shortModelName(data.toModel);
			const modelTransition = data.fromModel && data.fromModel !== data.toModel
				? `${shortModelName(data.fromModel)} → ${toShort}`
				: toShort;
			const tagColor = data.escalated ? "warning" : "accent";
			const label = data.escalated ? "◆ FUSION · ESCALATE" : "◆ FUSION · ROUTE";

			const metaParts = [`${data.effort}`, `${data.category}/${data.pattern}`];
			if (typeof data.contextFillPct === "number") {
				metaParts.push(`ctx ${data.contextFillPct}%`);
			}

			box.addChild(
				new Text(
					`${theme.fg(tagColor, label)} ${theme.fg("muted", "·")} ${modelTransition} ${theme.fg("dim", `(${metaParts.join(" · ")})`)}`,
					0,
					0,
				),
			);

			if (expanded) {
				box.addChild(new Text(theme.fg("dim", `reason: ${data.reason}`), 0, 0));
			} else if (data.reason) {
				box.addChild(
					new Text(
						theme.fg("dim", `${data.reason} (Ctrl+O to expand)`),
						0,
						0,
					),
				);
			}

			return box;
		},
	);

	pi.registerEntryRenderer<FusionJudgeEntryData>(
		"fusion-judge",
		(entry, { expanded }, theme) => {
			if (!entry.data) return undefined;
			return renderJudgeBox(entry.data, expanded, theme, 1);
		},
	);

	pi.registerMessageRenderer<FusionJudgeEntryData>(
		"fusion-judge",
		(message, { expanded, outputPad }, theme) => {
			if (!message.details) return undefined;
			return renderJudgeBox(message.details, expanded, theme, outputPad || 1);
		},
	);

	pi.registerEntryRenderer<FusionCritiqueEntryData>(
		"fusion-critique",
		(entry, { expanded }, theme) => {
			if (!entry.data) return undefined;
			return renderCritiqueBox(entry.data, expanded, theme, 1);
		},
	);

	pi.registerMessageRenderer<FusionCritiqueEntryData>(
		"fusion-critique",
		(message, { expanded, outputPad }, theme) => {
			if (!message.details) return undefined;
			return renderCritiqueBox(message.details, expanded, theme, outputPad || 1);
		},
	);
}
