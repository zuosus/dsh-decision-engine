# dsh-decision-engine

![dsh-decision-engine — decision engine for DeepSeek Harness](./hero.png)

**Free decision model provided**

[简体中文](./README.zh.md)

A judgement layer for DeepSeek Harness: it takes "should this happen, is it worth it, which one" out of the main model and gives it to a much cheaper decision model. A free decision model ships by default — no key, no cost, no routes to configure.

## Requirements

- **DeepSeek Harness 0.3.0 or newer** (`engines.dsh`: `>=0.3.0-0 <0.4.0`). Task tiers switch the session through `agent.model.select()`, which only exists from 0.3 on.
- Node.js 20.3 or newer.

## Upgrading to 3.0.0

3.0.0 has two breaking changes:

1. **The old "model routing" point is gone.** `pointRoute`, `routeCheapProvider`, `routeCheapModel`, `routeMax*` and `routeRiskFloor` are no longer read. Pick a model group for each of the three tiers on the **Task tiers** tab. Everything else carries over unchanged.
2. **The host requirement is now DSH 0.3**, because task tiers depend on `agent.model.select()`. 0.2 hosts are refused at install time via `engines.dsh`.

## 1. A cheap decision model replaces LLM self-judgement

The main model spends its most expensive tokens on cheap judgements: may this tool call proceed, is this step worth the strong model, should context be compacted now. The decision model reads a trimmed state and returns a structured verdict — allow, escalate, reroute to a cheaper model, or skip — at a fraction of the cost. Tool authorization is the clearest case: it replaces auto-review, which resends the whole session history to the main model on every tool call (~60k tokens each time).

The free model is on by default for fresh installs. Any service exposing a decision endpoint can be used instead: built-in presets or any number of custom providers (base URL, endpoint style, headers, model). Presets live in [`lib/providers.json`](./lib/providers.json); each provider's `capabilities` (and per-model overrides) decide which request fields apply, and wire protocols (`systemone`, `google-decisions`, `openai-decisions`) live in [`lib/wire-protocol.js`](./lib/wire-protocol.js). Adding a capability is a JSON edit; adding a protocol is one module plus one JSON entry.

## 2. Subagent model and reasoning effort are decided by the decision model

DSH normally gives a subagent the lead's provider, model and reasoning effort. That wastes a strong model on research subtasks, or a cheap model on a demanding refactor. This plugin replaces the default: **on each spawn, the decision model picks the route in a `choice` question over the candidate routes, then picks the reasoning effort from what that model actually publishes.**

- **Candidates are routes you already have** — from `subagent/model-selection-policy`, falling back to the host `llm` catalogue. Nothing new to configure.
- **Inheriting the lead stays on the table** and is labelled as such.
- **Effort follows the model's published `efforts`**; if it publishes none, the field is omitted rather than guessed.
- **Explicit choice wins** — a `provider`/`model` in the delegation call, or `set_model`.
- **Reusing task tiers (off by default).** With `spawnModelUseTaskTiers: true`, the three tier model groups also feed subagent candidates, labelled by category, with effort derived per tier (highest / model default / off or low). The host policy remains the ceiling, and explicit choices still win.

## 3. Task tiers: one model group per kind of task

The decision model classifies the current task and switches the session to that tier's model group. Three fixed tiers:

| Tier | Work it covers | Effort |
|---|---|---|
| **Critical / demanding** (`critical`) | architecture, hard debugging, critical edits, cross-file refactors | highest the model publishes |
| **Routine** (`regular`) | everyday coding, edits, explanations, lookups | model default |
| **Tool / mechanical** (`tool`) | already-decided actions, formatting, mechanical reads/writes | off / low preferred |

On the **Task tiers** tab, the three model groups sit under one segmented control — **Critical**, **Routine**, **Tool** — and switching a segment shows only that tier's page. Within the active page, choose model names from the host `llm` catalogue. A selected model shows its effort and status as short tags; unselected models show no tags, even if selected in another tier. Effort is not configurable per route: it is derived per tier, and there is no effort dropdown.

Routes are skipped for model-level reasons — no `llm` service, unregistered provider, unresolvable model, hidden in the model picker, or **credit-exhaustion cooldown**: a route that fails with out-of-credit / balance errors (`419`, `402`, `QUOTA`) is skipped by task tiers and subagent selection for 24 hours, with a **Lift cooldown** button on the page. Plain rate limits, auth errors, 5xx, timeouts and cancellations never trigger it. If you picked a model by hand this turn, task tiers stay out of the way for that turn. Below `taskTierConfidenceFloor` (default 0.35) the current model is kept; any failure, timeout or malformed answer changes nothing (fail-open).

**When it judges** (`taskTierTiming`): `turn` (once per turn, default) · `step` (every step) · `turn-tool` (once per turn plus after a tool result, downgrade only).

**When the host publishes no effort levels**, the tab shows a short status tag (`unknown`, `pending`, `unverified`, `unavailable`, `stale`, `default-only`) and offers two user-triggered actions: **Probe effort levels** (up to 9 minimal upstream requests, billed to your quota) and **Write to declaration layer** (writes confirmed levels into `providers.<id>.modelOverrides.<model>.reasoningEfforts`). Local evidence never feeds derivation — only the host's published list does; the worst case is always the model default. Evidence is cached for 14 days. Hover a tag for its full explanation.

## 4. Other harness judgements

The same mechanism covers delegation, context compaction, turn continuation, retrieval, skill selection and the COT translation gate. Each point has a three-state switch: off · observe · enforce. Only tool authorization is on out of the box (observe). Any error fails open.

One exception, off by default: **`danger-full-access` permission requests** are passed to the decision model first; it can only allow, never reject, and the full risk notice is shown before enabling.

## 5. The free model as a fallback

Keep your own provider as primary and switch to the free model only when one call fails: any 4xx / 5xx, or a 200 with an unusable body, retries that single call on the free model. Timeouts and network errors are excluded. Off by default.

## License

MIT
