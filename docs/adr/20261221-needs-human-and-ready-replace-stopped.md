# ADR: A pull request the loop will not advance says whether it needs a person or waits for a merge

## Status
Accepted

## Area
Ticket loop

## Decided by
The user

## Context
`loop:stopped` meant "the loop will not advance this further without a person". It covered two unlike
cases: a pull request that is stuck, and one that finished at its stop-line and only waits to be merged.
A person looking at the list could not tell which ones to open first. A review whose attempts were used
up carried no such label at all: the loop planned it again on every pass and raised a stall fault.

## Decision
The owner ruled on 2026-12-21 that two labels replace `loop:stopped`, which is retired:

- `loop:needs-human`: the loop cannot advance the pull request without a person's decision or repair.
  The owner named review attempts used up, no progress, the round cap, the review limit of a pull request
  the loop did not open, and an uncertain run waiting for `agentsys resolve-pi`.
- `loop:ready`: the pull request is at its stop-line and waits for a person's merge.

`loop:needs-human` is one label for tickets and pull requests, with one definition. On a ticket the shape
stage applies it and a person removes it. On a pull request the loop's status sync sets and clears it.
Every label write names which of the two it acts on. The store asks GitHub what the number is and refuses a
write that names the wrong one, so the sync cannot add the label to a ticket or take it off one.

The loop takes `loop:stopped` off every pull request it manages. The situations the owner did not name are
decided in 20261221-labels-for-situations-the-owner-did-not-name.

## Alternatives Considered
- **Keep `loop:stopped` and explain in the status comment**: the status quo. The comment is read after the
  pull request is opened, so the list still says nothing about which one to open.
- **`loop:needs-human` for stuck pull requests, and `loop:stopped` for the rest**: not chosen; the owner
  asked for the merge queue to have its own name, and then for `loop:stopped` to be retired.
- **A separate `human-input` label for tickets**: not chosen; the owner asked for one label.

## Consequences

### Positive
- A list filtered by `loop:ready` is the owner's merge queue, and one filtered by `loop:needs-human` is
  what is stuck.

### Negative
- `loop:ready` says the loop is done, not that the change is good. The status comment says first when the
  loop never reviewed the pull request or when findings stand.
- A build from before this record neither sets nor clears the two labels. Rolling back leaves them for a
  person to remove.

## Enforced by
partly — `src/loop/review-handoff.test.ts` ("loop:needs-human and loop:ready replace loop:stopped": both
definitions, the removal of `loop:stopped`, a ticket's label kept through whole passes; and
"a person meeting a labelled pull request knows what to do": each situation to its one label and its
comment, through whole passes), and `src/loop/github.test.ts` for the question to GitHub.

## Source
- Session: the owner's rulings of 2026-12-21, implemented in the session that opened this record's pull request.
- Related: amends 20261106-pull-request-status-is-one-editable-comment (its label names); see also 20261221-the-loop-shapes-and-grants-tickets-itself, 20261221-labels-for-situations-the-owner-did-not-name
