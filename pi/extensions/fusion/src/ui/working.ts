import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { shortModelName } from "../config.ts";
import type { SubagentProgressSnapshot } from "../types.ts";

export const FUSION_WIDGET_KEY = "fusion-work";

const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

function formatElapsed(ms: number): string {
	const secs = Math.max(0, ms / 1000);
	if (secs < 10) return `${secs.toFixed(1)}s`;
	return `${Math.round(secs)}s`;
}

function truncateInline(text: string, maxLen = 72): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, maxLen - 1)}…`;
}

export interface FusionWorkingController {
	startPhase(phaseLabel: string, models?: string[]): void;
	updateSubagent(snapshot: SubagentProgressSnapshot): void;
	stop(): void;
}

export function createWorkingController(ctx: ExtensionContext): FusionWorkingController {
	const tasks = new Map<string, SubagentProgressSnapshot>();
	let phase = "";
	let headerModels: string[] = [];
	let frameIdx = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let active = false;

	const render = (): void => {
		if (!ctx.hasUI || !active) return;

		const spinner = BRAILLE_FRAMES[frameIdx % BRAILLE_FRAMES.length]!;
		frameIdx = (frameIdx + 1) % BRAILLE_FRAMES.length;

		const modelList =
			tasks.size > 0
				? [...tasks.values()].map((t) => shortModelName(t.model))
				: headerModels.map((m) => shortModelName(m));
		const uniqueModels = [...new Set(modelList)].join(", ");
		const workingMsg = uniqueModels
			? `${spinner} Fusion · ${phase} (${uniqueModels})`
			: `${spinner} Fusion · ${phase}`;
		ctx.ui.setWorkingMessage(workingMsg);

		const now = Date.now();
		const lines: string[] = [`◆ FUSION · ${phase.toUpperCase()}`];

		if (tasks.size === 0) {
			lines.push(`  ${spinner} ${uniqueModels || "working…"}`);
		} else {
			for (const snap of tasks.values()) {
				const elapsed = formatElapsed(snap.durationMs ?? now - snap.startedAt);
				const modelName = shortModelName(snap.model);
				let icon: string = spinner;
				if (snap.status === "completed") icon = "✓";
				else if (snap.status === "failed") icon = "✗";

				const tokenPart = snap.tokens ? ` · ${snap.tokens} tok` : "";
				let detail = "";
				if (snap.error) {
					detail = ` — ${truncateInline(snap.error, 56)}`;
				} else if (snap.recentOutput) {
					detail = ` — ${truncateInline(snap.recentOutput, 56)}`;
				}

				lines.push(`  ${icon} ${snap.agent} [${modelName}] ${elapsed}${tokenPart}${detail}`);
			}
		}

		ctx.ui.setWidget(FUSION_WIDGET_KEY, lines);
	};

	const startPhase = (phaseLabel: string, models: string[] = []): void => {
		if (!ctx.hasUI) return;
		phase = phaseLabel;
		headerModels = models;
		tasks.clear();
		active = true;
		render();
		if (!timer) {
			timer = setInterval(render, 120);
		}
	};

	const updateSubagent = (snapshot: SubagentProgressSnapshot): void => {
		if (!ctx.hasUI || !active) return;
		tasks.set(snapshot.nodeId, snapshot);
		render();
	};

	const stop = (): void => {
		active = false;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		tasks.clear();
		if (!ctx.hasUI) return;
		ctx.ui.setWorkingMessage(undefined);
		ctx.ui.setWidget(FUSION_WIDGET_KEY, undefined);
	};

	return {
		startPhase,
		updateSubagent,
		stop,
	};
}
