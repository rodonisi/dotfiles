import type { Message } from "@earendil-works/pi-ai";
import { extractJsonObject } from "../router/classifier.ts";
import { extractMessageText } from "../router/signals.ts";
import type { CriticReport, FusionCategory, JudgeVerdict } from "../types.ts";

export const JUDGE_SYSTEM_PROMPT = [
	"You are Fusion's Cascade Judge.",
	"Evaluate the assistant's draft response for correctness, completeness, edge cases, and adherence to the user's request. File edits from this turn may be included; many turns (plans, answers, designs) have none, which is normal.",
	"Do NOT attempt to call tools. Rely solely on the provided prompt, draft, tool summary, and file edits.",
	"Decide whether to accept the draft as-is or escalate to a stronger model tier.",
	"Escalate only when there is a meaningful bug, omission, shallow reasoning, or unresolved error.",
	"Return ONLY valid JSON matching the required schema.",
].join("\n");

export const CRITIC_SYSTEM_PROMPT = [
	"You are Fusion's Independent Code & Solution Critic.",
	"Critically review the assistant's draft response for bugs, missing edge cases, regressions, design flaws, or better approaches. Review file edits too when present. Plans and answers have no edits; judge the draft itself.",
	"Do NOT attempt to call tools. Rely solely on the provided context.",
	"Be concise, concrete, and actionable. If the draft is solid with no meaningful defects, report severity 'sound'.",
	"Return ONLY valid JSON matching the required schema.",
].join("\n");

export const JUDGE_VERDICT_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		verdict: { type: "string", enum: ["accept", "escalate"] },
		targetCategory: { type: "string", enum: ["medium", "high"] },
		reason: { type: "string" },
		guidance: { type: "string" },
	},
	required: ["verdict", "reason", "guidance"],
	additionalProperties: false,
};

export const CRITIC_REPORT_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		severity: { type: "string", enum: ["sound", "minor", "major"] },
		summary: { type: "string" },
		findings: {
			type: "array",
			items: { type: "string" },
		},
	},
	required: ["severity", "summary", "findings"],
	additionalProperties: false,
};

export interface ReviewContext {
	userRequest: string;
	draftResponse: string;
	recentToolSummary: string;
	sessionEdits: string;
}

const MAX_EDIT_SUMMARY_CHARS = 8000;
const MAX_EDIT_SNIPPET_CHARS = 1200;

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}\n... (truncated)` : text;
}

// Summarize edit/write tool calls made by the assistant in the current turn.
function summarizeSessionEdits(messages: readonly Message[], sliceStart: number): string {
	const lines: string[] = [];
	for (let i = sliceStart; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
			const args = (block.arguments ?? {}) as Record<string, unknown>;
			const path = typeof args.path === "string" ? args.path : "(unknown path)";
			if (block.name === "write" && typeof args.content === "string") {
				lines.push(`write ${path}:\n${clip(args.content, MAX_EDIT_SNIPPET_CHARS)}`);
			} else if (block.name === "edit") {
				const edits = Array.isArray(args.edits)
					? (args.edits as Array<{ oldText?: unknown; newText?: unknown }>)
					: [{ oldText: args.oldText, newText: args.newText }];
				for (const e of edits) {
					const oldText = typeof e.oldText === "string" ? e.oldText : "";
					const newText = typeof e.newText === "string" ? e.newText : "";
					lines.push(
						`edit ${path}:\n- ${clip(oldText, MAX_EDIT_SNIPPET_CHARS)}\n+ ${clip(newText, MAX_EDIT_SNIPPET_CHARS)}`,
					);
				}
			}
		}
	}
	if (lines.length === 0) return "(no file edits this turn)";
	return clip(lines.join("\n\n"), MAX_EDIT_SUMMARY_CHARS);
}

export function buildReviewContext(messages: readonly Message[]): ReviewContext {
	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			lastUserIdx = i;
			break;
		}
	}

	const userRequest =
		lastUserIdx >= 0
			? extractMessageText(messages[lastUserIdx]!).trim().slice(0, 6000)
			: "(no user request found)";

	let draftResponse = "";
	const toolLines: string[] = [];

	const sliceStart = lastUserIdx >= 0 ? lastUserIdx + 1 : Math.max(0, messages.length - 10);
	for (let i = sliceStart; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;
		if (msg.role === "assistant") {
			const text = extractMessageText(msg).trim();
			if (text) draftResponse = text;
		} else if (msg.role === "toolResult") {
			const status = msg.isError ? "ERROR" : "ok";
			const snippet = extractMessageText(msg).trim().replace(/\s+/g, " ").slice(0, 200);
			toolLines.push(`- ${msg.toolName} [${status}]: ${snippet}`);
		}
	}

	return {
		userRequest,
		draftResponse: draftResponse.slice(0, 10_000) || "(empty assistant draft)",
		recentToolSummary: toolLines.slice(-10).join("\n") || "(no tool calls this turn)",
		sessionEdits: summarizeSessionEdits(messages, sliceStart),
	};
}

export function buildJudgeTask(context: ReviewContext, activeCategory: FusionCategory): string {
	return [
		`Active model category: ${activeCategory}`,
		"",
		"## User Request",
		context.userRequest,
		"",
		"## Recent Tool Outcomes",
		context.recentToolSummary,
		"",
		"## File Edits This Turn",
		context.sessionEdits,
		"",
		"## Assistant Draft Response",
		context.draftResponse,
		"",
		"Evaluate this draft. Return JSON with:",
		'- verdict: "accept" or "escalate"',
		'- targetCategory: "medium" or "high" (when escalating)',
		"- reason: concise justification",
		"- guidance: specific actionable instructions for the escalated model (or brief note if accepting)",
	].join("\n");
}

export function buildCriticTask(
	context: ReviewContext,
	criticIndex: number,
	totalCritics: number,
): string {
	const focus =
		criticIndex === 0
			? "Focus on correctness, bugs, regressions, and edge cases."
			: "Focus on completeness, architecture, assumptions, and simpler/safer alternatives.";

	return [
		`Critic perspective ${criticIndex + 1} of ${totalCritics}. ${focus}`,
		"",
		"## User Request",
		context.userRequest,
		"",
		"## Recent Tool Outcomes",
		context.recentToolSummary,
		"",
		"## File Edits This Turn",
		context.sessionEdits,
		"",
		"## Assistant Draft Response",
		context.draftResponse,
		"",
		"Return JSON with:",
		'- severity: "sound" | "minor" | "major"',
		"- summary: 1-2 sentence overall assessment",
		"- findings: array of specific, actionable findings (empty array when sound)",
	].join("\n");
}

export function parseJudgeVerdict(raw: unknown): JudgeVerdict {
	const obj = typeof raw === "string" ? extractJsonObject(raw) : (raw as Record<string, unknown>);
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
		throw new Error("Judge verdict must be a JSON object");
	}
	const verdict = obj.verdict === "escalate" ? "escalate" : "accept";
	let targetCategory: "medium" | "high" | undefined;
	if (obj.targetCategory === "medium" || obj.targetCategory === "high") {
		targetCategory = obj.targetCategory;
	}
	const reason =
		typeof obj.reason === "string" && obj.reason.trim().length > 0
			? obj.reason.trim()
			: verdict === "accept"
				? "Draft meets requirements"
				: "Draft requires stronger model review";
	const guidance =
		typeof obj.guidance === "string" ? obj.guidance.trim() : "";

	return { verdict, targetCategory, reason, guidance };
}

export function parseCriticReport(raw: unknown, model: string): CriticReport {
	const obj = typeof raw === "string" ? extractJsonObject(raw) : (raw as Record<string, unknown>);
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
		throw new Error("Critic report must be a JSON object");
	}
	let severity: "sound" | "minor" | "major" = "sound";
	if (obj.severity === "minor" || obj.severity === "major" || obj.severity === "sound") {
		severity = obj.severity;
	}
	const summary =
		typeof obj.summary === "string" && obj.summary.trim().length > 0
			? obj.summary.trim()
			: "No issues reported.";
	const findings = Array.isArray(obj.findings)
		? obj.findings
				.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				.map((item) => item.trim())
		: [];

	if (findings.length === 0 && severity !== "sound") {
		severity = "sound";
	}

	return { model, severity, summary, findings };
}
