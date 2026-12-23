# ADR: The sweep works several tickets in a pass, three unless the store says otherwise

## Status
Accepted

## Area
Ticket loop

## Decided by
The user

## Context
The sweep picked one ticket per pass, whatever was granted and ready. With runs able to overlap, one ticket a
pass would leave slots empty while granted tickets wait.

## Decision
The store configuration's `sweep runs per pass` row sets how many tickets the sweep stage works in one pass.
When the row is absent the number is 3. The order is unchanged: interrupted claims first, then the oldest ready
tickets. Each ticket has its own claim, worktree and branch. The runs overlap as far as `concurrent runs` and the
sweep grants allow; with one run at a time they follow one another in the same pass.

## Alternatives Considered
- **Keep one when the row is absent**: a store that says nothing would see no change, but the user wants the
  sweep to work several tickets without having to ask for it.
- **Take every ready ticket**: one pass could spend a day's sweep budget, and a pass would last as long as the
  whole backlog when runs do not overlap.

## Consequences

### Positive
- Granted tickets move without waiting a pass each.

### Negative
- A store configuration without the row changes on upgrade: up to three claims and pull requests a pass
  instead of one, and a longer pass where `concurrent runs` is 1. The row set to 1 restores the old behavior.

## Enforced by
Tests that cite this record: `src/loop/concurrency.test.ts`, "how many tickets the sweep works" (the row absent, 1 and
5, the order, and a worktree each).

## Source
- Session: the concurrency work on the ticket loop, 2026-12-21
- Related: See also 20261221-runs-dispatch-concurrently
