# ADR: The console answers from what it holds, and decides only on a read begun after the request

## Status
Accepted

## Area
Operator console

## Decided by
An agent in an unattended run, with no review

## Context
Under [the console's founding record](20260918-local-console-and-proposing-improve.md) the console
read the ticket store from GitHub on every refresh, and a page was answered only when that read
had ended. With hundreds of records and a store of a few hundred items, on a mounted drive, every
view and click took long enough to be unusable. GitHub stays the store, and an operator's act must
never rest on an old picture of it.

## Decision
The console answers a view from what it last read and starts the next read behind the answer. Until
a read of this process succeeds it shows the saved snapshot, says so, derives no verdict from it and
offers no decision. The screen says how old the read is.

A read asks GitHub for the open issues and pull requests in full. A closed item the records name is
read again only when its `updatedAt` moved since the last good snapshot.

A decision about an item (an action or a frozen case) is made only on a read begun after the
request, and an action carries the token of what the operator was looking at, so a difference
refuses it. The console still keeps nothing on disk but the last snapshot.

## Alternatives Considered
- **Read everything on every request, only faster**: the store read alone is many GitHub queries,
  so a page still waited on the network.
- **Act on the held picture and rely on the live checks before writing**: those checks cover the
  item itself, not everything the decision token covers.
- **A second store on disk, or a service that keeps one**: another copy to drift from GitHub.

## Consequences

### Positive
- A page is painted from what is held, however long GitHub takes to answer.
- Closed items, which the records keep naming, are not asked for in full again and again.

### Negative
- What is on the screen can be older than GitHub until the read behind it ends.
- A change to a closed item that does not move its `updatedAt` is not seen until the field
  selection changes or the snapshot is removed.
- An act waits for a whole read.

## Enforced by
partly — `src/console/reader.test.ts` "waits for a read before acting on a token from saved data,
and refuses a changed item" and "shows the saved board while the store is still being read, first
without the records, and derives nothing from it"; `src/console/closed.test.ts` "are read in full
only when new or changed since the last good snapshot"; `ui-tests/console-acting.spec.ts` "an inbox
action carries the token of the row that was clicked, and a row that changed is refused and read
again"; `ui-tests/console-saved.spec.ts` holds that a saved board offers no decision. Stays
judgment: that a new kind of decision goes through a fresh read.

## Source
- Session: an unattended run on 2026-12-22, asked to make the console open at once.
- Related: narrows 20260918-local-console-and-proposing-improve (its "on every refresh")
