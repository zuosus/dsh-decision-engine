# dsh-decision-engine

![dsh-decision-engine — decision engine for DeepSeek Harness](./hero.png)

**Free decision model provided**

[简体中文](./README.zh.md)

A judgement layer for DeepSeek Harness that does one thing: it takes "should this happen, is it worth it, which one" away from the main model and hands it to a decision model that is far cheaper. A free decision model ships with the plugin — a fresh install is already using it, with no key, no cost and no routes to configure.

## Requirements

- **DeepSeek Harness 0.3.0 or newer.** `engines.dsh` is `>=0.3.0-0 <0.4.0`, so 0.3 prereleases count and 0.2 is refused instead of installed. Task tiers land their choice through `agent.model.select()`, which is the only legal way to change a session's provider/model from 0.3 on; on a 0.2 host that path does not exist and the point could only ever fall back.
- Node.js 20.3 or newer.

## Upgrading to 3.0.0

3.0.0 is a breaking release, in two ways:

1. **The old "model routing" decision point is gone.** `pointRoute`, `routeCheapProvider`, `routeCheapModel`, `routeMax*` and `routeRiskFloor` are no longer read — a 2.x config that relied on them upgrades with task tiers switched off. Pick a model group for each of the three tiers on the **Task tiers** tab instead. Everything else (providers, keys, the free model, the other eight decision points) carries over untouched and needs no reconfiguration.
2. **The host requirement moved to DSH 0.3.** The task-tier point switches the session through `agent.model.select()`; 0.3 is the release where that replaced `agent/request` as the only legal way to change a session's model. Rather than install on a host where the point can never work, 3.0.0 declares the requirement in `engines.dsh`.

Everything else since 2.4.3 is additive: task tiers themselves (§3 below), the 24-hour credit-exhaustion cooldown, effort probing and write-back for routes whose host publishes no reasoning levels, the two-layer Task tiers tab, trial answers surfaced on the config page, and a test boundary that keeps the suite off the network.

## 1. A cheap small model replaces letting the LLM decide everything

The main model spends its most expensive tokens on its cheapest judgements: may this tool call proceed, is this step worth the strong model, should the context be compacted now. The answers are usually just "yes / no / which one", yet answering them means re-reading the whole session history.

The decision model answers exactly those questions: it reads a trimmed-down state and returns a structured verdict — allow, escalate, reroute to a cheaper model, or skip the call entirely. The cost is a fraction of the main model re-reading its own context. The clearest case is tool authorization: it replaces auto-review, which sends the full session history to the main model on every tool call — roughly 60k tokens each time.

The free decision model is on by default for fresh installs; any other service exposing a decision endpoint can be plugged in instead — built-in presets, or **any number of** custom providers you define yourself (each with its own base URL, endpoint style, headers and model).

Provider definitions live in [`lib/providers.json`](./lib/providers.json): one object per provider, each with its base URL, endpoint style, key field and a `models` array listing the models that service can use (an empty array means "let the service decide"). Each entry in `models` can be a plain string or an object `{ "id": "...", "capabilities": { ... } }`. To add a preset provider, edit this file and submit a PR.

Different endpoints — and even different models from the same endpoint — accept different request fields, so capabilities can be declared at both levels. A provider carries a `capabilities` table (for example `{ "thinkMode": false }` for `decisionmodels.io`, which rejects `think_mode` with HTTP 400), and an individual model can override any of those keys: `{ "id": "s1-pro", "capabilities": { "maxQuestions": 3 } }` overrides the provider's `maxQuestions: 1`. Model values win over provider values, and protocol facts win over both (a protocol with no `think_mode` field can't claim one). The configuration UI and the request builder both read the merged table for the **selected model**, so a control is disabled whenever that model would ignore it — no more "set it and nothing happens". Adding a capability is a JSON edit — the UI needs no change.

Presets ship for System One-compatible services (TypeSafe, SiliconFlow, Intern InkStone, Decision Models, or your own llama.cpp / vLLM), Google AI Studio Decisions, and OpenAI Decisions. Wire protocols differ — `protocol` in the JSON selects one: `systemone` (the generic `state` + `questions` shape), `google-decisions`, or `openai-decisions` (`POST /v1/decisions` with an `input` / `questions` array and `answers` returned as a named array). Request body, auth header and answer shape for a protocol all live in [`lib/wire-protocol.js`](./lib/wire-protocol.js), so a new protocol is one module plus one JSON entry.

## 2. Which model a subagent uses, and how hard it thinks, is decided by the decision model

DeepSeek Harness gives a spawned subagent the exact same provider, model and reasoning effort as the lead. That default only holds when the lead is doing the same kind of work itself: sending a research subtask to the lead's strong model is pure waste, and pushing a high-fidelity refactor down to a cheap tier buys a rewrite.

This plugin replaces that default. **On each spawn, the decision model picks the model in a `choice` question over the candidate routes, then picks the reasoning effort from what that model actually publishes.**

- **Candidates are routes you already have.** They come from the session's `subagent/model-selection-policy` (the routes you authorized for subagents in DSH settings), falling back to the live `llm` adapter catalogue. There is nothing new to configure in this plugin.
- **Inheriting the lead stays on the table** (and is labelled as such), so "just use what I'm using" is a valid answer rather than a forced switch.
- **Effort follows the target model's published `efforts`.** If it publishes none, the field is omitted rather than guessed — a guessed id fails the child spawn outright.
- **Explicit choice wins.** A `provider`/`model` passed in the delegation call, or set with `set_model`, outranks the automatic judgement.

- **Reusing the task tiers (DEC-137, off by default).** Set `spawnModelUseTaskTiers: true` (or flip **Subagent models reuse task tiers** on the Task tiers tab) to let the three task-tier model groups also feed subagent candidates. Each option is labelled with its category (`Critical / demanding — provider/model`, `Routine — …`, `Tool / mechanical — …`) and its reasoning effort is derived per tier rather than from the predicted depth: critical takes the highest effort the model publishes, routine follows the model default, tool prefers `off` / `low`. The host's `subagent/model-selection-policy` still acts as the ceiling — only routes it authorises are offered — and when no tier route is usable the usual host candidates are used unchanged. The switch only affects the automatic path (explicit `provider`/`model` and `set_model` still win) and only takes effect while `pointSpawnModel` is in enforce mode.

## 3. Task tiers: a model group for each kind of task (effort is fixed per tier)

The decision model also classifies the current task and switches the session to the model group you assigned to that tier. There are three fixed tiers:

| Tier | Work it covers | What you configure |
|---|---|---|
| **Critical / demanding** (`critical`) | architecture, hard debugging, critical edits, cross-file refactors | a model group (highest effort) |
| **Routine** (`regular`) | everyday coding, edits, explanations and lookups | a model group (model default) |
| **Tool / mechanical** (`tool`) | carrying out already-decided actions, formatting, mechanical reads/writes | a model group (off / low preferred) |

A **model group** is a set of `provider/model` routes chosen by clicking model names on the **Task tiers** tab. The list comes from the models the host `llm` service currently registers (`listProviders` / `listModels` / `resolveModelInfo`), grouped by provider; each model is a clickable name that is highlighted when selected and dimmed when not — distinguished by text colour alone, with no background block — annotated with the reasoning efforts it publishes — no checkboxes, nothing typed by hand (DEC-122). The same model can be selected in several tiers. The decision model picks one route from the chosen tier's group as a `choice` over combined `r0`… options labelled `<category> — <provider>/<model>`, so category and route can never contradict each other. The **reasoning effort is not yours to pick**: it is derived per tier (DEC-121). Critical uses the highest effort the model publishes (e.g. `max`), routine sends no effort at all and follows the model default, and tool prefers `off` / `none` / `minimal` / `low`, falling back to the model default when none is offered. The settings tab therefore has no effort dropdown: the effort each selected route will actually use is shown inline in that model's name, and unselected models show no effort. Routes are skipped only for model-level reasons: the host has no `llm` service, the provider is not registered, the model cannot be resolved, the model is hidden in the model picker (dsh-model-flatmap, DEC-126), or the route is in **credit-exhaustion cooldown** (DEC-129). Hidden models are marked and cannot be newly selected; an already-selected hidden route is kept but skipped.

**Credit-exhaustion cooldown (DEC-129).** When a model request fails because the account is out of credit or balance (`419 insufficient balance`, `402`, or the host's `QUOTA` / `ACCOUNT_QUOTA` code — which is also how OpenAI's `429 insufficient_quota` arrives), that `provider/model` is recorded in `$DSH_HOME/plugins/dsh-decision-engine/model-cooldown.json` and **skipped by both task tiers and subagent model selection for 24 hours**, counted from the most recent hit (a second failure inside the window restarts the clock). Plain rate limiting (`429` with `RATE_LIMIT`), `401/403`, `5xx`, timeouts and cancellations never trigger it — locking a healthy route for a day would be worse than the failure. The record survives a restart, and several DSH processes sharing one home directory see each other's records. The model row shows a badge with the remaining time and cannot be newly selected; a dedicated block lists every cooling route with a **Lift cooldown** button, so topping up does not mean waiting out the full 24 hours. The lead's current route always stays a legal subagent candidate, and if every candidate is cooling the plugin asks nothing and switches nothing. The session is switched through `agent.model.select()`; when the first step of a turn needs a different selection, the plugin lets that empty step end, re-admits the same claimed message, and the new selection takes effect from step 1. **If you picked a model by hand in the current turn, the task tier stays out of the way for that turn** (no judging, switching or rejecting) and resumes automatic routing on the next turn (DEC-126). When the decision model's confidence is below `taskTierConfidenceFloor` (default 0.35, raised to at least `1.5 ÷ candidates` with many candidates), the current model is kept. If no tier has a usable route — or anything fails, times out or is malformed — nothing changes (fail-open).

**When the host publishes no effort levels at all**, derivation has nothing to work with and falls back to the model default. That is not a dead end: the **Task tiers** tab shows a status badge per such route (not probed / probed, not applied / accepted, unverified / no usable level / evidence expired / default only) and offers two actions, both explicitly user-triggered (DEC-128):

- **Probe effort levels** — sends a handful of minimal requests upstream (at most 9, billed to your own quota; the confirm dialog says so) to find out which levels the model accepts. A sentinel probe goes first: many upstreams echo their full legal enum in the 400 for an invalid `reasoning_effort`, which returns the whole table in one call.
- **Write to declaration layer** — writes the confirmed levels into that provider's declaration config (`settings.mutate`, CAS, conflict reported rather than retried) under `providers.<id>.modelOverrides.<model>.reasoningEfforts`. Once the host publishes them, per-tier derivation picks them up with no code change.

One invariant makes this safe: **local evidence never feeds derivation**. Only the host's currently published list does, so a stale cache can never turn into a failed request — the worst case is the model default, exactly today's behaviour. Evidence only decides whether a probe is worth it, what to propose for writing back, and what the badge says. Evidence is graded (`confirmed` when the response carries reasoning tokens, `accepted-no-op` when it does not, `rejected`, and `unknown` for 429/5xx which never overwrites a real conclusion) and cached for 14 days. Routes that can neither be declared nor probed are marked "default only" and are not offered a probe. **"Follow the model default" is shown in two flavours**: the host materialises its declared `defaultEffort` into every request that names none, so the tab distinguishes `default (host declares max)` from `default (none declared)`.

**When it judges** is your choice (`taskTierTiming`):

- `turn` (default) — once at the start of each turn, kept for the whole turn
- `step` — on every step (from step 2 on, the selection applies from the next step)
- `turn-tool` — once per turn, plus after a tool result, and only allowed to move to a tier no higher than the turn's tier (downgrade only)

The **Task tiers** tab in DSH Settings → Decision engine is organised in two layers (DEC-130): a **decision settings** block (participation mode off / observe / enforce, timing, confidence floor), then three tier **cards** (critical / routine / tool), each with its model-group picker, a fixed-effort badge and a short description. Cards reflow to one column on narrow viewports; theme colours follow the host. Reasoning effort is fixed per tier and only displayed; a saved route no longer in the host catalogue is kept and flagged so it can be unselected. Credit-exhaustion cooldowns appear once in a single cross-tier block. This point replaces the old single-target "model routing" point (`pointRoute` / `routeCheap*` / `routeMax*` / `routeRiskFloor`, removed).

## 4. The rest of the harness's behaviour is decided the same way

The same mechanism covers the harness's other judgements: subtask delegation (continue inline, spawn a subagent, or form a team), context compaction (summarize, or just drop stale tool results), turn continuation, retrieval necessity, skill selection, and the COT translation gate.

Each decision point has its own three-state switch: off · observe · enforce. Only tool authorization is on out of the box (in observe, recording without blocking); the rest you turn on as you want them. Any error, timeout or malformed answer fails open and lets the call through: the decision model must never be the reason a tool call gets stuck.

There is one deliberate exception, and it is off by default: **the `danger-full-access` permission request**. Autonomy does not silence those cards, because they do not travel through this plugin's tool guard at all — the sandbox escalation chain (`dsh-tool-bash` / `dsh-tool-fs` → `dsh-sandbox`'s `approveEscalation()` → `ctx.approval.request()`) asks the user directly, and the Auto preset is itself `sandbox: danger-full-access` with `approval: ask`. Turn on "dangerous permission requests go to the decision model" and those cards are judged first: when the model agrees, the call proceeds without a card; everything else (it wants to ask, it wants to deny, it degraded, it did not recognise the request) is still shown to you. It can only allow, never reject — the host reports any non-grant outcome to the model as "the user rejected", and letting a small model pose as the user would misreport who made the decision. Enabling it shows a risk and liability notice first: it can hand out file-system-wide write access without a human in the loop.

## 5. The free model can also be a fallback, not just a primary

The free model above is normally either your primary decision model or unused. There is a third role: **keep your own provider as primary, and switch to the free model only when it fails.** Turn on "free-model fallback" and any 4xx (429 insufficient balance, 402 out of credit, 401/403 bad key) or 5xx from your provider — plus a 200 with an unusable body — makes that one call retry on the free model instead of degrading. Timeouts and network errors are deliberately excluded: they already have their own cold-start retry, and re-issuing them elsewhere only stretches the worst-case wait. Off by default, since it makes the plugin fetch the free-model config ahead of time and can add one request on failure.

## 6. Several free configs, measured, fastest wins

The free config used to be a single object. It can now carry a `candidates` array, so the authorization service hands out several channels at once — different regions, different keys, or different services. The old single-object shape keeps working verbatim: the top-level fields stay authoritative and are treated as the first channel, so nothing about an older payload changes.

Whenever you open the config page (and when you press "Refetch"), the plugin measures every channel in three steps, stopping at the first that succeeds:

| Step | Request | What it proves |
|---|---|---|
| `ping` | `GET` the base URL | the link is up (a 401 still counts) |
| `models` | `GET {origin}/v1/models` | the key matches the address |
| `trial` | one decision question with a determinate answer, **read back** | this channel actually returns verdicts (needs a well-formed answer, not just HTTP 2xx) |

A deeper step always outranks a shallower one — a channel that answered a real question at 800 ms beats one that only pinged at 20 ms — and within the same step the lower latency wins. The fastest channel is used by default. Only the few fastest channels get the `trial` step (three by default), so opening the panel does not fire eight real decision requests.

Each channel's tooltip carries the value that trial answered with; below 0.5 the button is marked `⚠` and the summary explains it — *answers* and *answers reliably* are different things.

`trial` results are cached per channel for 30 minutes: a channel whose address, model and key have not changed is not re-asked, so the rounds in between only `ping` — the cached verdict keeps its step while the latency shown is always the fresh one.

The free-model section lists every channel with its measured latency and lets you pin one manually. A pin always wins over the measurement — "which is faster" is a network fact, but "which I want" is your call. If a pinned channel is no longer issued, the plugin falls back to the fastest one and says so in the UI rather than silently ignoring your choice.

## License

MIT
