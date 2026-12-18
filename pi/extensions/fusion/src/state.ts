import type {
	FusionCategory,
	FusionPattern,
	FusionRouteState,
} from "./types.ts";
import { FUSION_CATEGORIES } from "./types.ts";

export interface PendingEscalation {
	targetCategory: FusionCategory;
	reason: string;
	fromModel?: string;
}

/**
 * Mid-turn loop check cadence: re-run the classifier every N tool calls in a turn.
 * A long loop never escalates on its own; only a high-confidence classifier verdict does.
 */
export const LOOP_CHECK_EVERY = 12;
/** Clean user turns (no recent tool errors) before a sticky floor clears. */
export const FLOOR_CLEAN_TURNS = 1;

export interface EscalationFloor {
	category: FusionCategory;
	cleanUserTurns: number;
}

export interface FusionRuntimeState {
	patternOverride?: FusionPattern;
	categoryOverride?: FusionCategory;
	pendingEscalation?: PendingEscalation;
	escalationFloor?: EscalationFloor;
	loopCheckpoint: number;
	errorRecheckDoneThisTurn: boolean;
	reviewRoundsThisTurn: number;
	lastRoute?: FusionRouteState;
	lastContextFillPct?: number;
	activeReviewAbort?: AbortController;
	warnedDirectFallback: boolean;
}

export function createRuntimeState(): FusionRuntimeState {
	return {
		reviewRoundsThisTurn: 0,
		loopCheckpoint: LOOP_CHECK_EVERY,
		errorRecheckDoneThisTurn: false,
		warnedDirectFallback: false,
	};
}

export function resetSessionRuntimeState(state: FusionRuntimeState): void {
	state.activeReviewAbort?.abort();
	state.activeReviewAbort = undefined;
	state.pendingEscalation = undefined;
	state.escalationFloor = undefined;
	state.reviewRoundsThisTurn = 0;
	state.lastRoute = undefined;
	state.lastContextFillPct = undefined;
}

export function startNewTurn(state: FusionRuntimeState): void {
	state.reviewRoundsThisTurn = 0;
	state.loopCheckpoint = LOOP_CHECK_EVERY;
	state.errorRecheckDoneThisTurn = false;
}

/** Raise the sticky floor to at least `category`; resets the clean-turn counter. */
export function raiseFloor(state: FusionRuntimeState, category: FusionCategory): void {
	const current = state.escalationFloor?.category;
	const rank = (c: FusionCategory | undefined) => (c ? FUSION_CATEGORIES.indexOf(c) : -1);
	const next = rank(category) > rank(current) ? category : current ?? category;
	state.escalationFloor = { category: next, cleanUserTurns: 0 };
}

export function queueEscalation(
	state: FusionRuntimeState,
	escalation: PendingEscalation,
): void {
	state.pendingEscalation = escalation;
}

export function consumeEscalation(
	state: FusionRuntimeState,
): PendingEscalation | undefined {
	const pending = state.pendingEscalation;
	state.pendingEscalation = undefined;
	return pending;
}
