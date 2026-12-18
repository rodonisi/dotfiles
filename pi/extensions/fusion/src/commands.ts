import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { shortModelName } from "./config.ts";
import type { FusionRuntimeState } from "./state.ts";
import {
	FUSION_CATEGORIES,
	FUSION_PATTERNS,
	type FusionCategory,
	type FusionConfig,
	type FusionPattern,
} from "./types.ts";
import { isFusionModelSelected, updateFusionStatus } from "./ui/status.ts";

export interface FusionCommandDeps {
	getConfig: () => FusionConfig | undefined;
	getConfigPath: () => string;
	getRuntime: () => FusionRuntimeState;
	reloadConfig: (ctx: ExtensionCommandContext) => void;
}

function formatStatusReport(
	deps: FusionCommandDeps,
	ctx: ExtensionCommandContext,
): string {
	const config = deps.getConfig();
	const runtime = deps.getRuntime();
	const route = runtime.lastRoute;
	const active = isFusionModelSelected(ctx);
	const usage = ctx.getContextUsage();
	const ctxFill =
		usage && usage.contextWindow > 0 && usage.tokens !== null
			? `${Math.round((usage.tokens / usage.contextWindow) * 100)}%`
			: runtime.lastContextFillPct !== undefined
				? `${runtime.lastContextFillPct}%`
				: "n/a";

	const lines = [
		`Fusion: ${config?.enabled ? "enabled" : "disabled"} (active model: ${active ? "fusion/auto" : ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none"})`,
		`Effort: ${route?.effort ?? ctx.thinkingLevel ?? "low"} · Category: ${route?.category ?? "auto"}${runtime.categoryOverride ? ` (pinned: ${runtime.categoryOverride})` : ""} · Pattern: ${route?.pattern ?? "auto"}${runtime.patternOverride ? ` (pinned: ${runtime.patternOverride})` : ""}`,
		`Physical model: ${route ? shortModelName(route.activeModel) : "not yet routed"} · Context fill: ${ctxFill}`,
		`Config: ${deps.getConfigPath()}`,
	];
	return lines.join("\n");
}

export function registerFusionCommand(pi: ExtensionAPI, deps: FusionCommandDeps): void {
	pi.registerCommand("fusion", {
		description: "Inspect or control Fusion model routing (status | pattern | category | reload)",
		getArgumentCompletions(prefix) {
			const trimmed = prefix.trimStart();
			const parts = trimmed.split(/\s+/);
			if (parts.length <= 1) {
				const subs = ["status", "pattern", "category", "reload"];
				return subs
					.filter((s) => s.startsWith(parts[0] ?? ""))
					.map((value) => ({ value, label: value }));
			}
			const sub = parts[0];
			const arg = parts[1] ?? "";
			if (sub === "pattern") {
				return ["auto", ...FUSION_PATTERNS]
					.filter((v) => v.startsWith(arg))
					.map((v) => ({ value: `pattern ${v}`, label: v }));
			}
			if (sub === "category") {
				return ["auto", ...FUSION_CATEGORIES]
					.filter((v) => v.startsWith(arg))
					.map((v) => ({ value: `category ${v}`, label: v }));
			}
			return null;
		},
		async handler(args, ctx) {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "status").toLowerCase();
			const runtime = deps.getRuntime();

			if (sub === "status") {
				ctx.ui.notify(formatStatusReport(deps, ctx), "info");
				return;
			}

			if (sub === "pattern") {
				const val = (parts[1] ?? "").toLowerCase();
				if (val === "auto") {
					runtime.patternOverride = undefined;
					ctx.ui.notify("Fusion pattern override cleared (auto).", "info");
					return;
				}
				if ((FUSION_PATTERNS as readonly string[]).includes(val)) {
					runtime.patternOverride = val as FusionPattern;
					if (runtime.lastRoute) {
						runtime.lastRoute = { ...runtime.lastRoute, pattern: runtime.patternOverride };
						updateFusionStatus(ctx, runtime.lastRoute);
					}
					ctx.ui.notify(`Fusion pattern pinned to "${val}".`, "info");
					return;
				}
				ctx.ui.notify("Usage: /fusion pattern <auto|single|cascade|critique>", "warning");
				return;
			}

			if (sub === "category") {
				const val = (parts[1] ?? "").toLowerCase();
				if (val === "auto") {
					runtime.categoryOverride = undefined;
					ctx.ui.notify("Fusion category override cleared (auto).", "info");
					return;
				}
				if ((FUSION_CATEGORIES as readonly string[]).includes(val)) {
					runtime.categoryOverride = val as FusionCategory;
					ctx.ui.notify(`Fusion category pinned to "${val}".`, "info");
					return;
				}
				ctx.ui.notify("Usage: /fusion category <auto|low|medium|high>", "warning");
				return;
			}

			if (sub === "reload") {
				deps.reloadConfig(ctx);
				return;
			}

			ctx.ui.notify(
				"Usage: /fusion [status | pattern <auto|single|cascade|critique> | category <auto|low|medium|high> | reload]",
				"warning",
			);
		},
	});
}
