import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { shortModelName } from "../config.ts";
import {
	FUSION_MODEL_ID,
	FUSION_PROVIDER,
	type FusionRouteState,
} from "../types.ts";

export const FUSION_STATUS_KEY = "fusion";

export function isFusionModelSelected(ctx: ExtensionContext): boolean {
	return ctx.model?.provider === FUSION_PROVIDER && ctx.model?.id === FUSION_MODEL_ID;
}

export function formatFusionStatus(route: FusionRouteState | undefined): string {
	if (!route) {
		return "fusion:auto";
	}
	const modelLabel = shortModelName(route.activeModel);
	return `fusion:${route.effort} · ${route.category}/${route.pattern} · ${modelLabel}`;
}

export function updateFusionStatus(
	ctx: ExtensionContext,
	route: FusionRouteState | undefined,
): void {
	if (!ctx.hasUI) return;
	if (!isFusionModelSelected(ctx)) {
		ctx.ui.setStatus(FUSION_STATUS_KEY, undefined);
		return;
	}
	ctx.ui.setStatus(FUSION_STATUS_KEY, formatFusionStatus(route));
}

export function clearFusionStatus(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(FUSION_STATUS_KEY, undefined);
}
