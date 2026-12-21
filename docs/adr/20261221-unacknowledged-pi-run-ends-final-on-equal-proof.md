# ADR: A stopped Pi run whose prompt was never acknowledged ends final, on the same stop proof as a completed run

## Status
Accepted

## Area
Run evidence

## Decided by
The user

## Context
When a local Pi run did not acknowledge its prompt, the coordinator stopped Pi, proved the stop, and still
recorded the run as `remote-uncertain`. It withheld the marker that says the stop was proven, so that a log
in which Pi had also emitted `agent_settled` could not later be reconciled as `completed`. The price was
that nothing cleared such a run by itself: it held its subscription reservation and blocked a second
attempt until an operator ran `agentsys resolve-pi`. One broken Pi left 13 runs this way.

The reason given to operators was that escaped descendants may still be running. A process Pi starts in a
session of its own leaves the process group, so the group's absence says nothing about it. That is true of
a completed run too: its proof is the same process group absent, the same two pipes drained and the same
evidence retained, and it does not look for escaped processes either.

## Decision
The owner ruled on 2026-11-13: **final on equal proof**. Where the stop proof equals the one a completed run
rests on (process group absent, both pipes drained, evidence retained), an unacknowledged Pi run ends
`checks-failed`, no confirmed success, with delivery unverified. It releases its reservation and a second
attempt is admitted with no operator command. It is never `completed`, whatever else the log says. Where the
stop cannot be confirmed, the evidence cannot be written, or the log predates this decision, the run stays
`remote-uncertain` and names `resolve-pi`.

The run is recorded with a stop marker of its own, `agentsys_unacknowledged_process_stopped`, which
reconciliation reads before it looks for a settlement.

## Alternatives Considered
- **Keep it uncertain until an operator attests**: the behaviour until now. Not chosen; it asks more of an
  unacknowledged run than of a completed one, and one breakage turned into an operator task per run.
- **Write the completed run's stop marker**: no second marker to maintain. Not chosen; a log holding that
  marker and `agent_settled` reconciles as `completed`, which an unacknowledged run must never be.
- **Prove that no descendant escaped, on both paths**: would close the remaining risk. Not weighed with the
  owner; it is a change to what completion means, not to this decision.

## Consequences

### Positive
- A Pi that breaks after it starts costs an attempt, not an operator command per run.
- Recovery after a coordinator crash reaches the same answer as the run itself.

### Negative
- A second attempt may start while a process that escaped the first one's group still runs. A completed
  run has always carried the same risk.

## Enforced by
`src/adapters/pi-start.test.ts` ("the stop proof of an unacknowledged run equals the success path's") holds
the equal proof and that an unconfirmed stop stays uncertain; `src/adapters/pi.test.ts` ("ends a malformed
acknowledgement", "ends an absent prompt acknowledgement", "keeps an unacknowledged run uncertain when its
stop marker cannot be retained", "keeps an event log from before the unacknowledged marker uncertain") holds
the final state and its limits; `src/commands.test.ts` ("ends an unacknowledged Pi run final") holds the
released reservation and the second attempt.

## Source
- Session: the figure-out session of 2026-11-13 for the failure-handling work, owner ruling "Final on equal proof".
- Related: 20261015-unconfirmed-run-settings-are-unknown
