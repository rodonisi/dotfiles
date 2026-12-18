import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface ModelSelection {
	provider: string;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
}

const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const agentDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const statePath = join(agentDir, "last-model.json");
// Subagent children load ambient extensions too. They must neither inherit the
// interactive model memory nor overwrite it with their own configured model.
const isSubagentChild = process.env.PI_SUBAGENT_CHILD === "1";

let pendingWrite: Promise<void> = Promise.resolve();
let lastKnown: ModelSelection | undefined;
let restoring = false;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function warn(ctx: ExtensionContext, message: string): void {
	const text = `[remember-model] ${message}`;
	if (ctx.hasUI) ctx.ui.notify(text, "warning");
	else console.error(text);
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function parseSelection(value: unknown): { selection: ModelSelection; ignoredThinkingLevel?: string } {
	if (!value || typeof value !== "object") {
		throw new Error("expected an object with provider and modelId strings");
	}
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.provider !== "string" || candidate.provider.length === 0) {
		throw new Error("expected non-empty provider and modelId strings");
	}
	if (typeof candidate.modelId !== "string" || candidate.modelId.length === 0) {
		throw new Error("expected non-empty provider and modelId strings");
	}

	const selection: ModelSelection = {
		provider: candidate.provider,
		modelId: candidate.modelId,
	};
	if (candidate.thinkingLevel === undefined) return { selection };
	if (!isThinkingLevel(candidate.thinkingLevel)) {
		return { selection, ignoredThinkingLevel: String(candidate.thinkingLevel) };
	}
	selection.thinkingLevel = candidate.thinkingLevel;
	return { selection };
}

function sameSelection(a: ModelSelection, b: ModelSelection): boolean {
	return (
		a.provider === b.provider &&
		a.modelId === b.modelId &&
		a.thinkingLevel === b.thinkingLevel
	);
}

function selectionFromContext(pi: ExtensionAPI, ctx: ExtensionContext): ModelSelection | undefined {
	if (!ctx.model) return undefined;
	const selection: ModelSelection = {
		provider: ctx.model.provider,
		modelId: ctx.model.id,
	};
	const level = ctx.thinkingLevel ?? pi.getThinkingLevel();
	if (level) selection.thinkingLevel = level;
	return selection;
}

async function writeSelection(selection: ModelSelection): Promise<void> {
	const temporaryPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporaryPath, `${JSON.stringify(selection, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		await rename(temporaryPath, statePath);
	} finally {
		await unlink(temporaryPath).catch(() => undefined);
	}
}

function saveSelection(selection: ModelSelection, ctx: ExtensionContext): Promise<void> {
	if (lastKnown && sameSelection(lastKnown, selection)) return pendingWrite;

	lastKnown = selection;
	pendingWrite = pendingWrite
		.then(() => writeSelection(selection))
		.catch((error) => {
			lastKnown = undefined;
			warn(ctx, `Could not save ${selection.provider}/${selection.modelId}: ${errorMessage(error)}`);
		});
	return pendingWrite;
}

function hasExplicitModelFlag(args: string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (
			arg === "--model" ||
			arg.startsWith("--model=") ||
			arg === "--models" ||
			arg.startsWith("--models=") ||
			arg === "--provider" ||
			arg.startsWith("--provider=")
		) {
			return true;
		}
	}
	return false;
}

function hasExplicitThinkingFlag(args: string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === "--thinking" || arg.startsWith("--thinking=")) return true;
	}
	return false;
}

/** A session with no conversation entries is new: pi seeds `model_change` and
 * `thinking_level_change` before `session_start`, so entry count cannot tell. */
function isFreshSession(ctx: ExtensionContext): boolean {
	return !ctx.sessionManager.getBranch().some((entry) => entry.type === "message");
}

export default function (pi: ExtensionAPI) {
	if (isSubagentChild) return;

	pi.on("model_select", async (event, ctx) => {
		if (restoring) return;
		if (event.source !== "set" && event.source !== "cycle") return;
		const selection: ModelSelection = {
			provider: event.model.provider,
			modelId: event.model.id,
		};
		const level = ctx.thinkingLevel ?? pi.getThinkingLevel();
		if (level) selection.thinkingLevel = level;
		await saveSelection(selection, ctx);
	});

	pi.on("thinking_level_select", async (event, ctx) => {
		if (restoring) return;
		const selection = selectionFromContext(pi, ctx);
		if (!selection) return;
		selection.thinkingLevel = event.level;
		await saveSelection(selection, ctx);
	});

	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "new" && event.reason !== "startup") return;

		if (hasExplicitModelFlag(process.argv) || ctx.scopedModels.length > 0) {
			const explicit = selectionFromContext(pi, ctx);
			if (explicit) await saveSelection(explicit, ctx);
			return;
		}

		if (!isFreshSession(ctx)) return;

		let remembered: ModelSelection | undefined;
		let ignoredThinkingLevel: string | undefined;
		try {
			let text: string;
			try {
				text = await readFile(statePath, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			const parsed = parseSelection(JSON.parse(text));
			remembered = parsed.selection;
			ignoredThinkingLevel = parsed.ignoredThinkingLevel;
		} catch (error) {
			warn(ctx, `Ignoring ${statePath}: ${errorMessage(error)}`);
			return;
		}
		if (!remembered) return;
		if (ignoredThinkingLevel !== undefined) {
			warn(ctx, `Ignoring unknown thinking level "${ignoredThinkingLevel}" in ${statePath}`);
		}

		const current = selectionFromContext(pi, ctx);
		if (current && sameSelection(current, remembered)) {
			lastKnown = remembered;
			return;
		}

		const model = ctx.modelRegistry.find(remembered.provider, remembered.modelId);
		if (!model) {
			warn(
				ctx,
				`Remembered model ${remembered.provider}/${remembered.modelId} is unavailable; using automatic selection.`,
			);
			return;
		}

		restoring = true;
		try {
			const selected = await pi.setModel(model);
			if (!selected) {
				warn(
					ctx,
					`Remembered model ${remembered.provider}/${remembered.modelId} has no configured authentication; using automatic selection.`,
				);
				return;
			}
			if (remembered.thinkingLevel && !hasExplicitThinkingFlag(process.argv)) {
				pi.setThinkingLevel(remembered.thinkingLevel);
			}
		} catch (error) {
			warn(ctx, `Could not restore ${remembered.provider}/${remembered.modelId}: ${errorMessage(error)}`);
			return;
		} finally {
			restoring = false;
		}

		// Persist the level the runtime actually applied (it clamps per model).
		const restored = selectionFromContext(pi, ctx);
		if (restored) {
			lastKnown = undefined;
			await saveSelection(restored, ctx);
		}
	});
}
