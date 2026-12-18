import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatModelRef } from "../config.ts";
import { CRITIC_SYSTEM_PROMPT, JUDGE_SYSTEM_PROMPT } from "../patterns/prompts.ts";
import { assistantMessageText } from "../router/classifier.ts";
import type { FusionRuntimeState } from "../state.ts";
import type {
	SubagentProgressSnapshot,
	SubagentRunner,
	SubagentTaskRequest,
	SubagentTaskResult,
	SubagentUsage,
} from "../types.ts";

const RUNTIME_AGENT_REGISTER_EVENT = "pi-subagents:runtime-agent-register:v1";
const DELEGATION_REQUEST_EVENT = "prompt-template:subagent:request";
const DELEGATION_STARTED_EVENT = "prompt-template:subagent:started";
const DELEGATION_UPDATE_EVENT = "prompt-template:subagent:update";
const DELEGATION_RESPONSE_EVENT = "prompt-template:subagent:response";
const DELEGATION_CANCEL_EVENT = "prompt-template:subagent:cancel";

interface RuntimeAgentRegistrationRequest {
	version: 1;
	name: string;
	definition: {
		description: string;
		systemPrompt: string;
		tools?: readonly string[];
	};
	result?:
		| { ok: true; registration: { dispose(): void } }
		| { ok: false; error: Error };
}

interface DelegationStartedPayload {
	requestId?: string;
	ownerRunId?: string;
	nodeId?: string;
}

interface DelegationUpdatePayload extends DelegationStartedPayload {
	model?: string;
	recentOutput?: string;
	recentOutputLines?: string[];
	durationMs?: number;
	tokens?: number;
}

interface DelegationResponsePayload extends DelegationStartedPayload {
	status?: string;
	error?: string;
	model?: string;
	result?:
		| { kind: "text"; text: string }
		| { kind: "structured"; value: unknown };
	usage?: SubagentUsage;
}

export interface SubagentBridgeHandle {
	registerAgents(): boolean;
	disposeAgents(): void;
	isSubagentsAvailable(): boolean;
	createRunner(ctx: ExtensionContext, runtime: FusionRuntimeState): SubagentRunner;
}

function registerOneAgent(
	pi: ExtensionAPI,
	name: "fusion-judge" | "fusion-critic",
	description: string,
	systemPrompt: string,
): { dispose(): void } | undefined {
	const req: RuntimeAgentRegistrationRequest = {
		version: 1,
		name,
		definition: {
			description,
			systemPrompt,
			tools: [],
		},
	};
	pi.events.emit(RUNTIME_AGENT_REGISTER_EVENT, req);
	if (req.result && req.result.ok) {
		return req.result.registration;
	}
	return undefined;
}

async function runDirectStreamFallback(
	ctx: ExtensionContext,
	request: SubagentTaskRequest,
	onProgress?: (snapshot: SubagentProgressSnapshot) => void,
): Promise<SubagentTaskResult> {
	const modelRef = formatModelRef(request.model);
	const startedAt = Date.now();
	onProgress?.({
		nodeId: request.nodeId,
		agent: request.agent,
		model: modelRef,
		status: "running",
		startedAt,
		recentOutput: "direct stream fallback…",
	});

	try {
		const stream = ctx.modelRegistry.streamSimple(
			request.model,
			{
				systemPrompt: request.systemPrompt,
				messages: [
					{
						role: "user",
						content: request.task,
						timestamp: startedAt,
					},
				],
			},
			{
				reasoning: request.thinking === "off" ? undefined : request.thinking,
				maxTokens: 1500,
				signal: request.signal,
			},
		);

		const message = await stream.result();
		const durationMs = Date.now() - startedAt;
		const text = assistantMessageText(message);
		const usage: SubagentUsage | undefined = message.usage
			? {
					input: message.usage.input ?? 0,
					output: message.usage.output ?? 0,
					cacheRead: message.usage.cacheRead ?? 0,
					cacheWrite: message.usage.cacheWrite ?? 0,
					cost: message.usage.cost?.total ?? 0,
					turns: 1,
					toolCalls: 0,
					durationMs,
				}
			: undefined;

		if (message.stopReason === "error" || message.stopReason === "aborted") {
			onProgress?.({
				nodeId: request.nodeId,
				agent: request.agent,
				model: modelRef,
				status: "failed",
				startedAt,
				durationMs,
				error: message.errorMessage ?? message.stopReason,
			});
			return {
				ok: false,
				model: modelRef,
				usage,
				error: message.errorMessage ?? `Direct stream ${message.stopReason}`,
				fallbackDirect: true,
			};
		}

		onProgress?.({
			nodeId: request.nodeId,
			agent: request.agent,
			model: modelRef,
			status: "completed",
			startedAt,
			durationMs,
			tokens: usage ? usage.input + usage.output : undefined,
		});

		return {
			ok: true,
			text,
			model: modelRef,
			usage,
			fallbackDirect: true,
		};
	} catch (error) {
		const durationMs = Date.now() - startedAt;
		const msg = error instanceof Error ? error.message : String(error);
		onProgress?.({
			nodeId: request.nodeId,
			agent: request.agent,
			model: modelRef,
			status: "failed",
			startedAt,
			durationMs,
			error: msg,
		});
		return {
			ok: false,
			model: modelRef,
			error: msg,
			fallbackDirect: true,
		};
	}
}

export function createSubagentBridge(pi: ExtensionAPI): SubagentBridgeHandle {
	let disposers: Array<{ dispose(): void }> = [];
	let available = false;

	function disposeAgents(): void {
		for (const reg of disposers) {
			try {
				reg.dispose();
			} catch {
				// Ignore cleanup errors during shutdown/reload
			}
		}
		disposers = [];
		available = false;
	}

	function registerAgents(): boolean {
		disposeAgents();
		const judge = registerOneAgent(
			pi,
			"fusion-judge",
			"Fusion Cascade judge evaluating draft completeness and correctness.",
			JUDGE_SYSTEM_PROMPT,
		);
		const critic = registerOneAgent(
			pi,
			"fusion-critic",
			"Fusion Critique reviewer checking drafts for bugs, edge cases, and better approaches.",
			CRITIC_SYSTEM_PROMPT,
		);

		if (judge) disposers.push(judge);
		if (critic) disposers.push(critic);
		available = Boolean(judge && critic);
		return available;
	}

	function createRunner(ctx: ExtensionContext, runtime: FusionRuntimeState): SubagentRunner {
		const warnFallbackOnce = (reason: string): void => {
			if (runtime.warnedDirectFallback) return;
			runtime.warnedDirectFallback = true;
			const message = `[fusion] pi-subagents unavailable (${reason}); falling back to direct model streaming.`;
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.error(message);
		};

		return {
			async run(request, onProgress): Promise<SubagentTaskResult> {
				if (request.signal?.aborted) {
					return {
						ok: false,
						model: formatModelRef(request.model),
						error: "Aborted",
					};
				}

				// Lazy retry registration if pi-subagents loaded after session_start
				if (!available) {
					registerAgents();
				}

				if (!available) {
					warnFallbackOnce("runtime agent registration unhandled");
					return runDirectStreamFallback(ctx, request, onProgress);
				}

				const requestId = randomUUID();
				const ownerRunId = `fusion-${ctx.sessionManager.getSessionId()}-${Date.now()}`;
				const modelRef = formatModelRef(request.model);
				const startedAt = Date.now();

				onProgress?.({
					nodeId: request.nodeId,
					agent: request.agent,
					model: modelRef,
					status: "starting",
					startedAt,
				});

				const delegationOutcome = await new Promise<
					| { kind: "response"; result: SubagentTaskResult }
					| { kind: "unavailable"; reason: string }
				>((resolve) => {
					let settled = false;
					let started = false;

					const cleanup = (): void => {
						clearTimeout(startTimer);
						unsubStarted();
						unsubUpdate();
						unsubResponse();
						request.signal?.removeEventListener("abort", onAbort);
					};

					const finish = (
						outcome:
							| { kind: "response"; result: SubagentTaskResult }
							| { kind: "unavailable"; reason: string },
					): void => {
						if (settled) return;
						settled = true;
						cleanup();
						resolve(outcome);
					};

					const matches = (payload: DelegationStartedPayload | undefined): boolean =>
						Boolean(
							payload &&
								payload.requestId === requestId &&
								payload.ownerRunId === ownerRunId &&
								payload.nodeId === request.nodeId,
						);

					const unsubStarted = pi.events.on(DELEGATION_STARTED_EVENT, (raw) => {
						const payload = raw as DelegationStartedPayload | undefined;
						if (!matches(payload)) return;
						started = true;
						clearTimeout(startTimer);
						onProgress?.({
							nodeId: request.nodeId,
							agent: request.agent,
							model: modelRef,
							status: "running",
							startedAt,
						});
					});

					const unsubUpdate = pi.events.on(DELEGATION_UPDATE_EVENT, (raw) => {
						const payload = raw as DelegationUpdatePayload | undefined;
						if (!matches(payload)) return;
						started = true;
						clearTimeout(startTimer);
						const snippet =
							payload?.recentOutput?.trim() ||
							payload?.recentOutputLines?.at(-1)?.trim();
						onProgress?.({
							nodeId: request.nodeId,
							agent: request.agent,
							model: payload?.model ?? modelRef,
							status: "running",
							startedAt,
							durationMs: payload?.durationMs ?? Date.now() - startedAt,
							recentOutput: snippet,
							tokens: payload?.tokens,
						});
					});

					const unsubResponse = pi.events.on(DELEGATION_RESPONSE_EVENT, (raw) => {
						const payload = raw as DelegationResponsePayload | undefined;
						if (!payload || payload.requestId !== requestId) return;
						if (payload.ownerRunId && payload.ownerRunId !== ownerRunId) return;
						if (payload.nodeId && payload.nodeId !== request.nodeId) return;

						if (payload.status === "unavailable_context") {
							finish({ kind: "unavailable", reason: payload.error ?? "unavailable_context" });
							return;
						}

						const durationMs = payload.usage?.durationMs ?? Date.now() - startedAt;
						const resolvedModel = payload.model ?? modelRef;

						if (payload.status === "completed") {
							onProgress?.({
								nodeId: request.nodeId,
								agent: request.agent,
								model: resolvedModel,
								status: "completed",
								startedAt,
								durationMs,
								tokens: payload.usage
									? payload.usage.input + payload.usage.output
									: undefined,
							});
							finish({
								kind: "response",
								result: {
									ok: true,
									structured:
										payload.result?.kind === "structured"
											? payload.result.value
											: undefined,
									text:
										payload.result?.kind === "text"
											? payload.result.text
											: undefined,
									model: resolvedModel,
									usage: payload.usage,
								},
							});
							return;
						}

						const errText = payload.error ?? `Subagent ended with status "${payload.status ?? "unknown"}"`;
						onProgress?.({
							nodeId: request.nodeId,
							agent: request.agent,
							model: resolvedModel,
							status: "failed",
							startedAt,
							durationMs,
							error: errText,
						});
						finish({
							kind: "response",
							result: {
								ok: false,
								model: resolvedModel,
								usage: payload.usage,
								error: errText,
							},
						});
					});

					const onAbort = (): void => {
						pi.events.emit(DELEGATION_CANCEL_EVENT, {
							requestId,
							ownerRunId,
							nodeId: request.nodeId,
						});
						finish({
							kind: "response",
							result: {
								ok: false,
								model: modelRef,
								error: "Cancelled",
							},
						});
					};

					request.signal?.addEventListener("abort", onAbort, { once: true });

					const startTimer = setTimeout(() => {
						if (!started && !settled) {
							pi.events.emit(DELEGATION_CANCEL_EVENT, {
								requestId,
								ownerRunId,
								nodeId: request.nodeId,
							});
							finish({
								kind: "unavailable",
								reason: "delegation start timed out",
							});
						}
					}, 2000);

					pi.events.emit(DELEGATION_REQUEST_EVENT, {
						requestId,
						ownerRunId,
						nodeId: request.nodeId,
						agent: request.agent,
						task: request.task,
						context: "fresh",
						cwd: request.cwd,
						model: modelRef,
						thinking: request.thinking,
						timeoutMs: request.timeoutMs ?? 90_000,
						toolBudget: { hard: 2, block: "*" },
						intercomBridge: { mode: "off" },
						result: {
							kind: "structured",
							schema: request.schema,
						},
					});
				});

				if (delegationOutcome.kind === "unavailable") {
					warnFallbackOnce(delegationOutcome.reason);
					return runDirectStreamFallback(ctx, request, onProgress);
				}

				return delegationOutcome.result;
			},
		};
	}

	return {
		registerAgents,
		disposeAgents,
		isSubagentsAvailable: () => available,
		createRunner,
	};
}
