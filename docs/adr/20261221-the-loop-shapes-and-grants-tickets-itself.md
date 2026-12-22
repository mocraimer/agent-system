# ADR: The shape stage reviews its proposal and labels the ticket itself, where the store opts in

## Status
Accepted

## Area
Ticket loop

## Decided by
The user

## Context
The shape stage drafted a proposal and stopped: a person read it and applied `shaped`, then `auto`, before
the loop would work a ticket. On SmartCaptions, seven open tickets waited with neither label, and a
granted ticket with no `effort:` label was never swept, because the sweep filtered on effort. On
agent-system's own repository the same wait held, and ADR 20261117 recorded `shaped` and `auto` as two
of the owner's three gates there.

## Decision
The owner, Mordechai Craimer, ruled on 2026-12-21 that the loop shapes tickets and labels them itself,
and then that agent-system's own loop does so too, with one label for "a person must answer":
`loop:needs-human`.

- A store configuration opts in with the Loop limits row `shape grants`: `none` (the default: the loop
  posts a proposal and a person labels it), `shaped`, or `auto`. Opting in needs `shape-review` rows in
  Stage tiers, and `auto` also needs a `## What the loop grants by itself` section stating the rule the
  loop grants by; without either the configuration is a policy error.
- The shaper runs `figure-out` then `define` on every target. Where the store opts in, a model of the
  other family reviews the posted proposal on its `shape-review` rows, under the existing `loop-shape`
  grant.
- A clean review adds `shaped`, and `auto` too when the row is `auto`, the review finds the work simple
  enough under that section, the review was independent, and only the repository's owner, members or
  collaborators opened and commented on the issue: ticket text and comments steer the draft the review
  judges, so a ticket anyone else wrote on is shaped but waits for a person's `auto`. Any blocker or question is posted, then
  `loop:needs-human` is added; a person answering and removing it gets a full reshape. Two reviews with no
  usable verdict also go to a person.
- The loop never removes `shaped`, `auto` or `loop:needs-human` from a ticket.
- The proposal is written for the last time before the labels go on, so `shaped` accepts what is there
  (20261222-a-grant-covers-the-text-the-person-read). A pass that stopped in between is one whose ticket never
  had either label, by GitHub's history, and the review runs once more.
- A label a person took off is never put back while the body is the same
  (20261222-a-grant-covers-the-text-the-person-read).
- Where the store opts in, the sweep takes a granted ticket whether or not it carries an effort label;
  at `none` the effort filter still applies.
- SmartCaptions and agent-system both set `shape grants | auto`. Merging stays the owner's, and the
  stop-lines are unchanged.

## Alternatives Considered
- **Self-shaping on SmartCaptions only**: keep agent-system on its three person gates. The owner chose to
  opt agent-system in too.
- **A separate `human-input` label**: the original ruling's name. The owner chose one label,
  `loop:needs-human`. This change applies it to tickets; a separate change is to use it on pull requests
  that need a person.
- **A loop-wide switch instead of a per-store row**: a future target would start granting with no rule of
  its own. Not chosen; each store opts in and states its rule.
- **Granting `auto` on a same-family review**: not chosen; a review by the drafting family is not an
  independent check of the rule.
- **Keeping the sweep's effort filter and requiring an effort label for self-granted tickets**: not chosen;
  removing the filter is the simplest way for granted tickets to reach the sweep.

## Consequences

### Positive
- A ticket moves from filed to an open pull request with no person's act unless the review asks one.
- The rule the loop grants by sits in each repository's own store configuration, where a one-word row
  edit (`shaped`) keeps the review but stops self-granting.

### Negative
- Each shaped ticket costs two dispatches, the draft and its review, against shared subscription room.
- A wrong "simple enough" call reaches a pull request unattended; the owner's merge is the remaining gate.

## Enforced by
partly — `src/loop/shape.test.ts` (each verdict to its labels, comments and state line; no review or label
with the row missing or `none`; no `auto` on a same-family review; no `auto` when an outsider opened or commented on the ticket; the policy
errors for a bad row, for `auto` with no rule, and for an opt-in with no `shape-review` rows), `src/loop/loop.test.ts` ("may apply the shape labels, but never takes shaped or auto
back"), and `src/loop/agent-system-store.test.ts` (agent-system opts in; nothing merges into `main`); whether
a ticket is simple enough stays the reviewer's judgment against the written rule.

## Source
- The owner's ruling of 2026-12-21, implemented in the pull request on branch `chore/loop-self-shapes`
  that added this record.
- Related: amends 20261117-agent-system-runs-its-own-ticket-flow (its `shaped` and `auto` gates); see also 20261015-loop-policy-read-from-target-base, 20261014-default-queue-rules-built-in
