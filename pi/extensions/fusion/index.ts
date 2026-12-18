import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerFusionCommand } from "./src/commands.ts";
import { fusionDebug } from "./src/debug.ts";
import {
	getDefaultConfigPath,
	loadFusionConfig,
} from "./src/config.ts";
import { dispatchBeforeSettlePattern } from "./src/patterns/index.ts";
import {
	runDecisionClassifier,
	runSystemOneClassifier,
} from "./src/router/classifier.ts";
import { routeFusionRequest } from "./src/router/index.ts";
import {
	createRuntimeState,
	resetSessionRuntimeState,
	startNewTurn,
} from "./src/state.ts";
import { createSubagentBridge } from "./src/subagents/bridge.ts";
import {
	FUSION_MODEL_ID,
	FUSION_PROVIDER,
	type FusionConfig,
	type FusionRouteState,
	type ModelLookup,
} from "./src/types.ts";
import { registerFusionRenderers } from "./src/ui/renderers.ts";
import {
	clearFusionStatus,
	isFusionModelSelected,
	updateFusionStatus,
} from "./src/ui/status.ts";
import { createWorkingController } from "./src/ui/working.ts";

const isSubagentChild = process.env.PI_SUBAGENT_CHILD === "1";

function getExampleConfigPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "fusion.example.json");
}

function getContextFillRatio(ctx: ExtensionContext): number | undefined {
	const usage = ctx.getContextUsage();
	if (!usage || usage.tokens === null || usage.contextWindow <= 0) return undefined;
	return Math.min(1, Math.max(0, usage.tokens / usage.contextWindow));
}

function createModelLookup(ctx: ExtensionContext): ModelLookup {
	return {
		find: (provider, id) => ctx.modelRegistry.find(provider, id),
		hasConfiguredAuth: (model) => ctx.modelRegistry.hasConfiguredAuth(model),
		findClassifier: (provider, id) => ctx.modelRegistry.findOfType("classifier", provider, id),
		hasProviderAuth: (provider) => ctx.modelRegistry.getProviderAuthStatus(provider).configured,
	};
}

export default function (pi: ExtensionAPI) {
	if (isSubagentChild) return;

	const configPath = getDefaultConfigPath();
	const examplePath = getExampleConfigPath();
	const runtime = createRuntimeState();
	const subagentBridge = createSubagentBridge(pi);

	let activeConfig: FusionConfig | undefined;
	let virtualModelRegistered = false;
	let startupWarning: string | undefined;

	function registerVirtualModel(): void {
		pi.registerVirtualModel<FusionRouteState>({
			provider: FUSION_PROVIDER,
			id: FUSION_MODEL_ID,
			name: "Fusion Auto",
			thinkingLevels: ["low", "medium", "high"],
			contextWindow: 200_000,
			maxTokens: 64_000,
			async route(request, ctx) {
				if (!activeConfig || !activeConfig.enabled) {
					throw new Error("Fusion is currently disabled. Enable it in ~/.pi/agent/fusion.json or run /fusion reload.");
				}

				const contextFillRatio = getContextFillRatio(ctx);
				if (contextFillRatio !== undefined) {
					runtime.lastContextFillPct = Math.round(contextFillRatio * 100);
				}

				const working = createWorkingController(ctx);
				try {
					const decision = await routeFusionRequest({
						request: {
							reason: request.reason,
							thinkingLevel: request.thinkingLevel,
							previous: request.previous,
							failed: request.failed,
							state: request.state,
							messages: request.messages,
							contextFillRatio,
							signal: request.signal,
						},
						config: activeConfig,
						runtime,
						lookup: createModelLookup(ctx),
						invokeClassifier: async ({ target, signals, messages, config, signal }) => {
							working.startPhase("Routing complexity", [
								`${target.model.provider}/${target.model.id}`,
							]);
							if (target.kind === "classifier") {
								return runSystemOneClassifier({
									model: target.model,
									signals,
									messages,
									config,
									classify: (m, c, o) => ctx.modelRegistry.classify(m, c, o),
									signal,
								});
							}
							return runDecisionClassifier({
								model: target.model,
								signals,
								messages,
								config,
								streamSimple: (m, c, o) => ctx.modelRegistry.streamSimple(m, c, o),
								signal,
							});
						},
					});

					if (decision.state) {
						runtime.lastRoute = decision.state;
						updateFusionStatus(ctx, decision.state);
					}

					if (decision.routeChanged && decision.routeEntry) {
						pi.appendEntry("fusion-route", decision.routeEntry);
					}

					return {
						model: decision.model,
						thinkingLevel: decision.thinkingLevel,
						state: decision.state,
					};
				} finally {
					working.stop();
				}
			},
		});
		virtualModelRegistered = true;
	}

	function unregisterVirtualModel(): void {
		if (!virtualModelRegistered) return;
		pi.unregisterVirtualModel(FUSION_PROVIDER, FUSION_MODEL_ID);
		virtualModelRegistered = false;
	}

	function applyConfig(ctx?: ExtensionContext): void {
		const loaded = loadFusionConfig(configPath);
		if (!loaded.ok || !loaded.config) {
			activeConfig = undefined;
			unregisterVirtualModel();
			const hint = `See example config at ${examplePath}`;
			const msg = `[fusion] ${loaded.error}. ${hint}`;
			if (ctx) {
				if (ctx.hasUI) ctx.ui.notify(msg, "warning");
				else console.error(msg);
			} else {
				startupWarning = msg;
			}
			return;
		}

		activeConfig = loaded.config;
		startupWarning = undefined;

		if (activeConfig.enabled) {
			registerVirtualModel();
		} else {
			unregisterVirtualModel();
		}
	}

	// Initial load at extension registration time
	applyConfig();

	registerFusionRenderers(pi);

	registerFusionCommand(pi, {
		getConfig: () => activeConfig,
		getConfigPath: () => configPath,
		getRuntime: () => runtime,
		reloadConfig: (ctx) => {
			applyConfig(ctx);
			if (activeConfig?.enabled) {
				subagentBridge.registerAgents();
				updateFusionStatus(ctx, runtime.lastRoute);
				ctx.ui.notify(`[fusion] Reloaded ${configPath} (enabled).`, "info");
			} else if (activeConfig && !activeConfig.enabled) {
				clearFusionStatus(ctx);
				ctx.ui.notify(`[fusion] Reloaded ${configPath} (disabled).`, "info");
			}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		resetSessionRuntimeState(runtime);
		if (startupWarning) {
			if (ctx.hasUI) ctx.ui.notify(startupWarning, "warning");
			else console.error(startupWarning);
			startupWarning = undefined;
		}
		if (activeConfig?.enabled) {
			subagentBridge.registerAgents();
			updateFusionStatus(ctx, runtime.lastRoute);
		} else {
			clearFusionStatus(ctx);
		}
	});

	pi.on("session_before_switch", (_event, ctx) => {
		resetSessionRuntimeState(runtime);
		if (activeConfig?.enabled) {
			updateFusionStatus(ctx, runtime.lastRoute);
		} else {
			clearFusionStatus(ctx);
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		runtime.activeReviewAbort?.abort();
		runtime.activeReviewAbort = undefined;
		runtime.pendingEscalation = undefined;
		runtime.reviewRoundsThisTurn = 0;
		updateFusionStatus(ctx, runtime.lastRoute);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		resetSessionRuntimeState(runtime);
		subagentBridge.disposeAgents();
		clearFusionStatus(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		if (!activeConfig?.enabled) {
			clearFusionStatus(ctx);
			return;
		}
		updateFusionStatus(ctx, runtime.lastRoute);
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		if (!activeConfig?.enabled) return;
		updateFusionStatus(ctx, runtime.lastRoute);
	});

	pi.on("before_agent_start", () => {
		startNewTurn(runtime);
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		fusionDebug("before_settle.enter", {
			enabled: activeConfig?.enabled,
			fusionSelected: isFusionModelSelected(ctx),
			outcome: event.outcome,
			canContinue: event.context.canContinue,
			pattern: runtime.lastRoute?.pattern,
			reviewRounds: runtime.reviewRoundsThisTurn,
		});
		if (!activeConfig?.enabled) return undefined;
		if (!isFusionModelSelected(ctx)) return undefined;
		if (event.outcome !== "completed") return undefined;

		const routeState = runtime.lastRoute;
		if (!routeState || routeState.pattern === "single") return undefined;
		if (runtime.reviewRoundsThisTurn >= activeConfig.maxReviewRoundsPerTurn) return undefined;

		const abortController = new AbortController();
		runtime.activeReviewAbort?.abort();
		runtime.activeReviewAbort = abortController;

		const working = createWorkingController(ctx);
		const phaseLabel =
			routeState.pattern === "cascade" ? "Cascade judge" : "Parallel critique";
		working.startPhase(phaseLabel);

		try {
			const runner = subagentBridge.createRunner(ctx, runtime);
			const result = await dispatchBeforeSettlePattern({
				config: activeConfig,
				runtime,
				routeState,
				lookup: ctx.modelRegistry,
				runner,
				messages: event.context.llmMessages,
				existingEntries: event.entries,
				cwd: ctx.cwd,
				signal: abortController.signal,
				onProgress: (snap) => working.updateSubagent(snap),
			});

			if (!result || abortController.signal.aborted) return undefined;
			fusionDebug("before_settle.result", {
				pattern: routeState.pattern,
				continue: result.continue,
				entryTypes: result.entries.map((e) => e.type),
			});
			return result;
		} finally {
			working.stop();
			if (runtime.activeReviewAbort === abortController) {
				runtime.activeReviewAbort = undefined;
			}
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) {
			runtime.activeReviewAbort?.abort();
			runtime.activeReviewAbort = undefined;
			runtime.pendingEscalation = undefined;
		}
		if (ctx.hasUI) {
			ctx.ui.setWorkingMessage(undefined);
			ctx.ui.setWidget("fusion-work", undefined);
		}
	});
}
