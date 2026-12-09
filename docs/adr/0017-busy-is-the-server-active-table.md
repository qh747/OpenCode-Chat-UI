# ADR-0017: Busy is the server's in-process active table

- Status: accepted
- Date: 2026-12-10
- Supersedes: ADR-0009 (busy is a timestamp comparison, busy > idle)

## Context

Reloading the window mid-turn left the panel permanently "working": the stop
button showed and did nothing, the three dots blinked forever, new messages
were queued, and force-send waited for a turn-end event that never arrived.
The server process that owned the turn had survived the reload as an orphan,
so the new server's active table was empty — but the session record still
carried `time.busy > time.idle` from the old process. The panel reads session
meta on ready, on full resync and at its own turn end, so nothing ever
re-read the truth. The same stale comparison kept history rows green forever.

ADR-0009 was written to fix an even more wrong check (`busy && !idle`, which
is false for any session that has ever finished a turn) and correctly stated
that the timestamps are not mutually exclusive flags. Its conclusion — the
comparison is the single source of truth for "is this session running" —
still treated a durable record as proof of liveness.

opencode v2's `sessions.active()` returns the busy periods the server process
itself owns; durable execution events and claims are history and recovery
records, not proof that a process is alive. Restart continuity exists only for
managed services with a lifecycle, and a plain server never sweeps claims left
by an unregistered sibling. A durable timestamp answers "when did a turn run";
it cannot answer "is a turn running here now".

Evidence level: the upstream contract above is taken from opencode v2
`specs/v2/session.md` (as of 2026-12-10) and has **not** been re-measured in
this round — per CODING_STANDARDS.md "历史语义的证据链", treat it as a
documented external claim, not as an observation made by this repository. The
reload failure itself was reproduced locally on 2026-12-09 (spec Further Notes).

## Decision

`isSessionBusy` is the only predicate for "is this session running": the
server's in-process active table comes first, and the durable timestamps are
a fallback used **only** when that endpoint is missing or unavailable. An
empty table is an available fact — nobody is executing — and must not fall
back. When the table is available it is never OR-ed with the timestamps.

`deriveSessionStatus` keeps its existing precedence on top of that predicate:
blocked (yellow, waiting on the user) wins; working (green) only when the
active table reports the session; failed/interrupted still comes from the
replayed outcome when no turn is active; otherwise idle. History rows and the
composer's turn state consume the same helper, so they cannot disagree.

Only authoritative paths recompute busy — full resync, opening a session, a
rewind-point change. The turn-end meta refresh exists for token and cost
readings and must not recompute busy, because the server's settlement window
can leave `time.busy` leading for a moment. While busy, the panel polls meta
every 2s, single-flight and silent on failure, stopping at turn end; this
closes the settlement window. In timestamp-fallback mode the poll only helps
while the durable timestamps are still moving — it cannot unstick a record
whose timestamps never change (see Consequences).

External servers (`opencode.serverUrl`) get the same treatment: the rule is
about the endpoint, not about who spawned the process.

## Alternatives rejected

- **Timestamps plus polling only.** Polling does not close the stuck window: a
  dead process leaves `time.busy > time.idle` behind and nothing writes a newer
  timestamp, so every tick re-reads the same record and re-derives `true`. The
  poll therefore runs forever and the panel stays stuck; it also charges every
  busy session a timer to keep re-confirming a wrong answer. The poll only
  helps while the timestamps are still moving (the live settlement window).
- **OR merge: busy if the table has it or the timestamps say so.** The OR
  preserves exactly the failure: after a reload the table is empty while the
  timestamp still leads, so the panel stays stuck. It also makes a correct
  source unable to override an incorrect one, and callers can no longer tell
  which fact they are acting on.
- **Per-session busy cache in the controller.** A second copy of a fact the
  server owns, drifting the way ADR-0009's global flag drifted; after a reload
  the cache starts cold and needs the same server read to fill, so it adds
  state without adding truth. ADR-0009 rejected this for the same reason.
- **Trust event-stream busy events alone.** The stream is lossy by design (see
  the glossary); it cannot be the resync point, and the turn the window missed
  is precisely the one whose events never arrive.

## Consequences

- Reloading mid-turn recovers on the first authoritative read: stop becomes
  send, the dots stop, the next message sends immediately instead of queueing,
  and a force-send actually drains. The interrupted turn leaves its partial
  reply in the transcript; resending is the user's choice.
- A finished turn's durable timestamps no longer paint a history row green, so
  the "permanently working" class of rows is gone.
- The fallback keeps working against servers that lack the endpoint, but it
  keeps the old failure class. That is a degradation boundary, not a fix: if a
  dead process left `time.busy > time.idle` and no newer `time.idle` is ever
  written, the 2s poll re-reads the same record and re-derives `true` forever.
  It cannot bound that stuck state. Recovery requires a real server-side idle
  write (the session ran again elsewhere and finished) before a new window
  reads it; without that, even reloading stays stuck.
- "Endpoint unavailable" (`null`) and "empty table" must stay distinguishable
  in both consumers. Conflating them reintroduces the original bug; the
  distinction is pinned by the session-status tests and the panel harness.
- Enforcement lives in one helper with two call sites (`deriveSessionStatus`
  and `refreshSessionMeta`), replacing the duplicated comparison ADR-0009 left
  behind.
