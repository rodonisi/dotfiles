# Fusion — Dynamic Model Routing & Multi-Model Patterns for Pi

Fusion adds a selectable virtual model (`fusion/auto`) to Pi that performs cache-aware, session-level model routing and orchestrates multi-model execution patterns (`Single`, `Cascade`, `Critique`) via `pi-subagents`.

## Quick Start

1. Copy `fusion.example.json` to `~/.pi/agent/fusion.json` and customize your provider and model pools.
2. Run `/reload` in Pi (or restart Pi).
3. Select `fusion/auto` via `/model`.
4. Pick a thinking level to choose Fusion's effort tier:
   - `low` → **Standard** (`single` pattern only, cost/latency balanced)
   - `medium` → **High** (`single`, `cascade`, or `critique`)
   - `high` → **Max** (frontier bias across `single`, `cascade`, or `critique`)

## Configuration (`~/.pi/agent/fusion.json`)

Only `enabled`, `provider`, `decisionModels`, and `categories` are required. Everything else has built-in defaults.

```json
{
  "enabled": true,
  "provider": "github-copilot",
  "decisionModels": ["gpt-4.1", "claude-sonnet-4.5"],
  "categories": {
    "low": ["gpt-4.1-mini", "claude-haiku-4.5"],
    "medium": ["claude-sonnet-4.5", "gpt-5.1-codex"],
    "high": ["claude-opus-4.5", "gemini-2.5-pro"]
  }
}
```

Unqualified model IDs resolve under `provider`; `provider/model-id` entries override it. Each list is tried in order, automatically falling back to the first available + authenticated model in Pi's `modelRegistry`.

### Optional Defaults

| Field | Default | Description |
| --- | --- | --- |
| `critiqueMaxModels` | `2` | Max distinct critic models launched in parallel for `critique` |
| `contextFillHighWatermark` | `0.55` | Context window fill ratio that triggers upward complexity checks |
| `minClassifierConfidence` | `0.6` | Below this, a classifier verdict cannot change the tier at all |
| `minEscalationConfidence` | `0.8` | Minimum classifier confidence required to move the tier **up** |
| `errorEscalationThreshold` | `2` | Recent tool error count that triggers re-classification |
| `maxReviewRoundsPerTurn` | `1` | Maximum Judge/Critique continuation rounds per user turn |

Setting `"enabled": false` keeps startup silent and omits `fusion/auto`.

### Escalation Policy

Loop length never escalates on its own. Every 12 tool calls in a turn (and once per turn on an error burst) Fusion re-runs the decision classifier; the tier moves up **only** when that classifier returns `shift: "up"` with confidence ≥ `minEscalationConfidence`. Same rule for user-turn routing: tool errors, context pressure and `max` effort may trigger a check, but cannot force an upgrade. If the classifier is unavailable, fails, or omits confidence, Fusion stays on the current model. Cascade judge escalations are separate: they come from an explicit judge verdict.

### Tier Bias (cheap by default)

Fusion aims low and makes upgrades hard, downgrades easy:

- **Classifier calibration** — both the System-1 criteria and the chat prompt say: pick the cheapest tier that can reliably do the turn; most turns are `low`, `medium` needs real multi-file reasoning, `high` is rare. Loop length, tool errors, long prompts and context fill are explicitly *not* complexity.
- **Narrow cues** (`src/router/signals.ts`) — `refactor`/`security` alone no longer signal a hard problem (needs scope like "across the whole codebase", or a genuinely hard cue such as `race condition`). Multi-file scope needs a scope phrase or **two distinct file paths**, not the bare word "files". Short follow-ups ("continue", "make it 30s") count as simple turns.
- **Heuristic fallback** (`heuristicClassify`) — used only when no classifier is available. Errors/context fill never raise the tier; a pasted snippet alone is not `medium`; thresholds are 900 chars for `medium` and 3000 chars + hard cue for `high`. `cascade`/`critique` are only chosen at `max` effort.
- **Easy downgrades** — a `shift: "down"` verdict with no recent tool errors drops a tier (confidence ≥ `minClassifierConfidence`, or a simple cue for the heuristic). Context fill no longer vetoes it.
- **Short sticky floor** — an escalation holds for the turn it happened plus one clean turn, then releases (`FLOOR_CLEAN_TURNS = 1`).

### Patterns Follow Task Content

The execution pattern is chosen from **what the turn is**, not from the tier (`classifyTaskKind` in `src/router/signals.ts`, `patternForTaskKind` in `src/router/classifier.ts`):

| Task kind | Example | Pattern |
| --- | --- | --- |
| `trivial` | "what does the router do?", "explore how X works" | `single` — no review needed |
| `mechanical` | "rename the variable", "fix typo", "bump version" | `single` |
| `fix` | "fix the failing test", "debug the crash" | `cascade` — judge catches missed cases |
| `feature` | "implement retry support" | `cascade` (`critique` when broad **and** hard) |
| `design` | "redesign the API contract", migration/security/data-loss | `critique` — parallel independent critiques |
| `followup` | "continue", "go ahead" | inherits the working pattern |

Both classifier paths get these criteria plus the task kind as a signal, so the decision model picks the pattern from content; the table is also the heuristic fallback. Patterns are clamped by effort (`standard` = `single` only).

### Two Independent Decisions

Each classification answers two separate questions — there is no escalation ladder:

| Decision | Driven by | Bar |
| --- | --- | --- |
| **Pattern** (`single`/`cascade`/`critique`) | task content (task kind above) | `minClassifierConfidence`; may change on its own, up or down |
| **Tier** (`low`/`medium`/`high`) | task complexity | upgrades need `shift: "up"` at `minEscalationConfidence`; downgrades need `shift: "down"` with no recent errors |

A pattern change never forces or blocks a tier change, and vice versa. Both are applied on user turns and at the mid-turn loop checkpoint (`loop recheck … tier medium->high, pattern single->cascade`). A pinned `/fusion pattern` or `/fusion category` overrides its half. Cascade judge escalations still queue a tier move for the next continuation.

## Commands

- `/fusion` or `/fusion status` — Show enabled state, effort, category, pattern, active physical model, context fill, and config path.
- `/fusion pattern <auto|single|cascade|critique>` — Override or unpin execution pattern.
- `/fusion category <auto|low|medium|high>` — Pin or unpin complexity category.
- `/fusion reload` — Reload `~/.pi/agent/fusion.json` live without restarting Pi.

## Architecture

```
fusion/
├── index.ts                 # Thin Pi entry point (virtual model, hooks, commands, renderers)
├── fusion.example.json      # Starter config for ~/.pi/agent/fusion.json
├── src/
│   ├── types.ts             # Shared domain types & pure dependency interfaces
│   ├── config.ts            # Config loading, validation, model/provider resolution
│   ├── state.ts             # Session-scoped runtime state (overrides, escalations, rounds)
│   ├── router/
│   │   ├── signals.ts       # Session complexity signal extraction & classification triggers
│   │   ├── classifier.ts    # Decision-model prompt builder, JSON parser & heuristic fallback
│   │   └── index.ts         # Cache-aware sticky router with hysteresis & effort clamping
│   ├── patterns/
│   │   ├── prompts.ts       # Judge & critic prompts, schemas, curated diff/context builder
│   │   ├── cascade.ts       # Cascade judge flow & escalation handoff
│   │   ├── critique.ts      # Parallel critique fanout & findings aggregation
│   │   └── index.ts         # Pattern dispatcher invoked from agent_before_settle
│   ├── subagents/
│   │   └── bridge.ts        # pi-subagents runtime agent registration, delegation & fallback
│   ├── ui/
│   │   ├── status.ts        # Footer status bar updates
│   │   ├── working.ts       # Live braille working message + temporary subagent widget
│   │   └── renderers.ts     # Boxed collapsible TUI renderers (route, judge, critique)
│   └── commands.ts          # /fusion slash command handler
└── test/                    # Unit tests (run with `node --test test/*.test.ts`)
```

## Extending

- **Routing heuristics:** Edit `src/router/signals.ts` (`COMPLEX_CUES`, `shouldRunClassifier`) or `src/router/index.ts` (`applyHysteresis`).
- **Execution patterns:** Add a new pattern module under `src/patterns/`, add its name to `FusionPattern` in `src/types.ts`, and dispatch it in `src/patterns/index.ts`.
- **Subagent safety:** Child subagent processes (`PI_SUBAGENT_CHILD === "1"`) exit immediately in `index.ts` so Fusion never runs recursively.

## Running Tests

```bash
node --test /Users/srodoni/dotfiles/pi/extensions/fusion/test/*.test.ts
```
