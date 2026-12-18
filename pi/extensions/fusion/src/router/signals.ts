import type { Message } from "@earendil-works/pi-ai";
import type {
	FusionConfig,
	FusionEffort,
	FusionRouteState,
	FusionTaskKind,
	SessionSignals,
} from "../types.ts";

/**
 * Hard-problem cues. Deliberately narrow: bare words like "refactor" or "security"
 * show up in ordinary requests and used to drag routine turns into the high tier.
 */
const COMPLEX_CUES = [
	/\b(race condition|deadlock|memory leak|data corruption|root cause|consistency model|type system|compiler|protocol design|vulnerability|performance regression|cross-cutting|distributed (?:system|consensus|lock))\b/i,
	/\b(architect|architecture|redesign)\b/i,
	/\b(refactor|rewrite|migrate|migration)\b[^.]{0,60}\b(across|whole|entire|all|multiple|several|system-wide|end-to-end|codebase|monorepo)\b/i,
];

/** Multi-file scope needs an explicit scope phrase or two distinct file paths. */
const MULTI_FILE_PHRASES =
	/\b(across|multiple|several|all|whole|entire|many)\s+(?:the\s+)?(files|modules|packages|services|endpoints|components|directories|subsystems)\b|\b(several files|all files|whole codebase|end-to-end|system-wide)\b/i;

const FILE_PATH_PATTERN = /[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|cpp|c|h|json|yaml|yml|md)\b/gi;

const SIMPLE_CUES = [
	/^\s*(what is|what does|how do i|explain|summarize|format|rename|fix typo|commit|git status|ls|show me|list|run|build|test|lint|check|install|bump|revert|push|where is|which|why does)\b/i,
	/^\s*(ok|okay|yes|no|thanks|continue|go ahead|next|do it|lgtm)\b[\s.!]*$/i,
];

/** Short acks/follow-ups ("make it 30s", "continue") are cheap turns, not new projects. */
const SHORT_FOLLOWUP_CHARS = 60;

/** Bare continuations keep working on the same task, so they inherit its pattern. */
const FOLLOWUP_CUES =
	/^\s*(ok|okay|yes|yeah|yep|no|thanks|thank you|continue|keep going|go ahead|proceed|next|next step|do it|lgtm|sounds good|please do)\b[\s.!]*$/i;

const QUESTION_CUES =
	/^\s*(what|why|how|where|which|when|who|explain|summarize|show|list|describe|walk me|find|look at|read|explore|inspect|does|is|are|can you explain)\b/i;

const MECHANICAL_CUES =
	/\b(rename|reformat|format|typo|indent|lint|bump|reorder|sort imports|add comment|update docs|docstring|prettier|whitespace|move file)\b/i;

const FIX_CUES =
	/\b(bug|broken|fails?|failing|failure|crash|error|regression|debug|edge case|flaky|incorrect|wrong|not working|stack trace|exception)\b/i;

const FEATURE_CUES =
	/\b(implement|add|build|create|introduce|support|wire up|integrate|extend|new (?:feature|endpoint|command|tool|field|option))\b/i;

const DESIGN_CUES =
	/\b(architecture|architect|redesign|design (?:doc|review|decision)|trade-?offs?|api (?:design|shape|contract)|schema (?:change|migration)|migration plan|security model|data loss|backwards? compat\w*|protocol)\b/i;

/**
 * Classify what the turn is, so the pattern follows the work rather than the tier:
 * questions/exploration and mechanical edits need no review, fixes and feature
 * implementation benefit from a judge, design/risky changes benefit from critique.
 */
export function classifyTaskKind(params: {
	text: string;
	chars: number;
	hasCodeBlocks: boolean;
	hasSimpleCue: boolean;
}): FusionTaskKind {
	const { text, chars, hasCodeBlocks, hasSimpleCue } = params;
	if (FOLLOWUP_CUES.test(text)) return "followup";
	if (QUESTION_CUES.test(text)) return "trivial";
	if (DESIGN_CUES.test(text)) return "design";
	if (MECHANICAL_CUES.test(text)) return "mechanical";
	if (FIX_CUES.test(text)) return "fix";
	if (FEATURE_CUES.test(text) || hasCodeBlocks || chars > 350) return "feature";
	return hasSimpleCue ? "trivial" : "mechanical";
}

function countDistinctFilePaths(text: string): number {
	const matches = text.match(FILE_PATH_PATTERN);
	if (!matches) return 0;
	return new Set(matches.map((m) => m.toLowerCase())).size;
}

export function extractMessageText(message: Message): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

export function estimateContextFillRatio(
	messages: readonly Message[],
	explicitRatio?: number,
	contextWindow = 200_000,
): number {
	if (typeof explicitRatio === "number" && Number.isFinite(explicitRatio) && explicitRatio >= 0) {
		return Math.min(1, explicitRatio);
	}
	if (contextWindow <= 0) return 0;
	let totalChars = 0;
	for (const msg of messages) {
		totalChars += extractMessageText(msg).length;
	}
	const estimatedTokens = totalChars / 4;
	return Math.min(1, estimatedTokens / contextWindow);
}

/** Tool results since the last user message: the current turn's loop size. */
export function countTurnToolResults(messages: readonly Message[]): { calls: number; errors: number } {
	let lastUserIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			lastUserIndex = i;
			break;
		}
	}
	let calls = 0;
	let errors = 0;
	for (let i = lastUserIndex + 1; i < messages.length; i++) {
		const msg = messages[i];
		if (msg && msg.role === "toolResult") {
			calls++;
			if (msg.isError) errors++;
		}
	}
	return { calls, errors };
}

export function extractSessionSignals(params: {
	messages: readonly Message[];
	state?: FusionRouteState;
	effort: FusionEffort;
	contextFillRatio?: number;
	contextWindow?: number;
}): SessionSignals {
	const { messages, state, effort, contextFillRatio, contextWindow } = params;

	let turnCount = 0;
	let lastUserIndex = -1;
	for (let i = 0; i < messages.length; i++) {
		if (messages[i]?.role === "user") {
			turnCount++;
			lastUserIndex = i;
		}
	}

	const recentUserText = lastUserIndex >= 0 ? extractMessageText(messages[lastUserIndex]!) : "";
	const recentUserChars = recentUserText.length;

	// Count recent tool calls and errors in the last ~16 messages (roughly recent 2-3 turns)
	const windowStart = Math.max(0, messages.length - 16);
	let recentToolCalls = 0;
	let recentToolErrors = 0;
	for (let i = windowStart; i < messages.length; i++) {
		const msg = messages[i];
		if (msg && msg.role === "toolResult") {
			recentToolCalls++;
			if (msg.isError) recentToolErrors++;
		}
	}

	const { calls: turnToolCalls, errors: turnToolErrors } = countTurnToolResults(messages);

	const fillRatio = estimateContextFillRatio(messages, contextFillRatio, contextWindow);
	const hasCodeBlocks = recentUserText.includes("```");
	const hasComplexCue = COMPLEX_CUES.some((re) => re.test(recentUserText));
	const hasMultiFileCue =
		MULTI_FILE_PHRASES.test(recentUserText) || countDistinctFilePaths(recentUserText) >= 2;
	const hasSimpleCue =
		recentUserChars < 240 &&
		!hasComplexCue &&
		(SIMPLE_CUES.some((re) => re.test(recentUserText)) || recentUserChars < SHORT_FOLLOWUP_CHARS);

	const taskKind = classifyTaskKind({
		text: recentUserText,
		chars: recentUserChars,
		hasCodeBlocks,
		hasSimpleCue,
	});

	return {
		turnCount,
		recentUserChars,
		recentUserText,
		recentToolCalls,
		recentToolErrors,
		turnToolCalls,
		turnToolErrors,
		contextFillRatio: fillRatio,
		hasCodeBlocks,
		hasMultiFileCue,
		hasComplexCue,
		hasSimpleCue,
		taskKind,
		activeCategory: state?.category,
		activePattern: state?.pattern,
		activeModel: state?.activeModel,
		previousEffort: state?.effort,
		effort,
	};
}

export interface ClassificationTrigger {
	shouldClassify: boolean;
	reason: string;
}

export function shouldRunClassifier(
	signals: SessionSignals,
	state: FusionRouteState | undefined,
	config: FusionConfig,
): ClassificationTrigger {
	// Every user turn is classified. Cue keywords are no longer triggers;
	// hysteresis in the router keeps the category sticky across turns.
	if (!state) return { shouldClassify: true, reason: "initial session turn" };
	if (state.effort !== signals.effort) {
		return { shouldClassify: true, reason: `effort changed (${state.effort} -> ${signals.effort})` };
	}
	if (signals.contextFillRatio >= config.contextFillHighWatermark) {
		return {
			shouldClassify: true,
			reason: `context fill crossed ${Math.round(config.contextFillHighWatermark * 100)}%`,
		};
	}
	if (signals.recentToolErrors >= config.errorEscalationThreshold) {
		return { shouldClassify: true, reason: `recent tool errors (${signals.recentToolErrors})` };
	}
	return { shouldClassify: true, reason: "per-turn classification" };
}
