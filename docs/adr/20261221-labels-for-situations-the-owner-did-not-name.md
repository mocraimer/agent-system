# ADR: Pull request situations the owner did not name take the label of whoever must act

## Status
Accepted

## Area
Ticket loop

## Decided by
An agent in an unattended run, with no review

## Context
The owner ruled that `loop:needs-human` and `loop:ready` replace `loop:stopped` and named the situations
`loop:needs-human` covers (20261221-needs-human-and-ready-replace-stopped). Every pull request the loop
manages carries exactly one status label, so the situations the owner did not name needed one too.

## Decision
A pull request takes the label of whoever has to act next:

- A review of an older description that nothing is going to redo, and a pull request no stage spoke for,
  are `loop:needs-human`.
- Every stop-line skip is `loop:ready`, including one with findings the loop will not fix, because the
  stop-line is where the owner told the loop to end. The status comment says first that findings stand, or
  that the loop never reviewed it.
- Where one independent review tier has used its attempts, or has a run that has not ended, and no other can
  start now, the pull request is `loop:blocked` and both reasons are named. It becomes `loop:needs-human`
  only when every independent tier has used its attempts or waits on a run nobody has confirmed stopped.
- A run counts as ending by itself only while its dispatcher is alive. The time limit is the dispatcher's own
  timer, so a run left by a killed loop is one nobody has confirmed stopped, unless recovery can settle it.
- Where more than one label applies, the first of working, blocked, needs-human, ready, skipped wins.
- A pull request a stage could not read keeps the label and comment it had. The others still move.

## Alternatives Considered
- **`loop:needs-human` for a stop-line with standing findings**: the findings do need a person. Not chosen:
  the owner set that stop-line, so the list of stuck work would fill with work that ended where intended.
- **`loop:needs-human` as soon as one tier is used up**: not chosen; the other tier may start on the next
  pass, and a person asked too early learns to ignore the label.
- **Hold every label when any stage fails**: not chosen; one unreadable pull request then hides what
  happened to all the others.

## Consequences

### Positive
- Each situation has one label, and `loop:needs-human` lists only what the loop cannot move.

### Negative
- `loop:ready` includes work with standing findings. A person who reads only the label can miss that.

## Enforced by
partly — `src/loop/review-handoff.test.ts` ("a person meeting a labelled pull request knows what to do" for
each situation, "is blocked, not dispatched, when one tier is spent", and "freezes only the pull request a
stage could not read"). Which label a new situation takes stays judgment.

## Source
- Session: the session that opened this record's pull request, 2026-12-21, revised after its review on 2026-12-22.
- Related: see also 20261221-needs-human-and-ready-replace-stopped, 20261106-pull-request-status-is-one-editable-comment
