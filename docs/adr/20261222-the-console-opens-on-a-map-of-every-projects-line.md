# ADR: The console opens on a map of every project's line, and the server decides what each mark means

## Status
Accepted

## Area
Operator console

## Decided by
An agent in an unattended run, with no review

## Context
The console showed one repository as lists and tables of sentences. The operator found it "too much
like a bunch of text" that "did not visualize things well enough", and asked for a design informed by
about 100 comparable products. An operator with several loops asks the same few things each time:
what runs, what waits for me and for how long, which loop is in trouble, how much of the subscription
is left. Every piece of work moves through the same nine stages in the same order.

## Decision
The page opens on a map: one line per project across the nine stages, solid as far as the loop goes
by itself and dashed after that. What waits for a person stands above its stage as a flag, higher the
longer it has waited; a run is a capsule on the line, filled by its usual time. Subscription windows
stand at the side and the last three hours run below. Amber means "waits for you" and nothing else.
Deciding, a run and an item open beside the map, so the place on the line stays in sight. The other
views are time, improve and one project's own line.

The server sends a picture of facts already placed: at which stage an item stands, what is asked,
whether a run is quiet or lost, what could not be read. The page draws it and derives nothing, so
the map, the terminal print and the loop's notifications cannot disagree.

What is not known is drawn as not known. An unread store, a damaged record or a run nobody confirmed
never appears as zero, idle or failed.

The page stays plain JavaScript modules with no framework and no runtime dependency.

## Alternatives Considered
Four directions were built as prototypes on the same invented data and shown to fresh-context agents,
one screenshot each. All four let a reader answer the usual questions; they came apart with 30
decisions waiting.
- **Everything on one time axis**: the best at what ran side by side and what waited. Each decision is
  a row, so 30 of them push the rest off the screen. It became the time view.
- **A grid of tickets against stages**: the most exact, one row per ticket. With 30 decisions it is a
  long table again. Showing age by position went into the one-project view.
- **A round instrument per loop**: one loop reads well on a dial, but it needs a text list beside it to
  name things, and a fourth project does not fit.
- **Keep the board and restyle it**: its columns are cards of sentences, which is what the operator
  rejected, and each project needs a board of its own.

## Consequences

### Positive
- One screen answers the usual questions for every project without reading titles.
- A second or fifth project adds a line, not a page.

### Negative
- The marks have to be learnt once; the page keeps a key for that.
- A stage added to the loop, or a repository with other stages, changes the picture's layout.
- A new fact needs a field in the server's picture before the page can show it.

## Enforced by
partly — `src/console/picture.test.ts` "places each from a structured fact" and "claims neither that
nothing waits nor that nothing is off the line" hold that the server places the facts and leaves the
unknown out; `ui-tests/lines.spec.ts` "the map draws what the server says, at a desk and on a phone, and
old addresses lead to it" and "what cannot be read of one project is said of it, and the healthy one
beside it looks as before" hold the page to it. Whether the map answers its questions at a glance, and
that amber means nothing else, stays judgment.

## Source
- Session: an unattended run that surveyed 117 products, compared four prototypes and built the page
- Related: 20260918-local-console-and-proposing-improve, 20261222-one-console-shows-several-projects
