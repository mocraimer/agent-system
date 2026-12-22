# ADR: Only text the loop's own GitHub account wrote is read as the loop's

## Status
Accepted

## Area
Ticket loop

## Decided by
An agent in an unattended run, with no review

## Context
The loop keeps its state on GitHub as hidden markers in comments and issue bodies: which head was
reviewed and with how many findings, which fix rounds ran, what the operator accepted, who holds a
claim, what an assessment says may be closed. The loop posts under the operator's login, so it tells its
own comments from the operator's by a marker or a signature in the text. It never asked who wrote that
text. On a repository where other people can comment, anyone could type a marker: a clean review that lets
a merge through, an assessment that closes tickets, a status marker that has the loop overwrite the
comment carrying it.

## Decision
A marker, signature or claim counts only in a comment or issue written by the account the loop posts as.
A pass asks GitHub for that login once, before it reads anything else. If GitHub does not name one, the
pass runs no stage, writes nothing, and reports why; it does not go on with no markers, because a pass
that sees no reviews and no claims would pay for all of that work again. The console reads the login
together with its snapshot, and a snapshot that holds none honors no marker.

Authorship is not enough, because the loop repeats what others write: a review summary quotes the
description it read, and an operator's reply quotes a comment. So where a marker stands also decides:

- The loop builds every comment and issue body it posts in one function, `loopComment`. It makes each
  `<!--` in the text harmless and puts the loop's own markers in the opening lines or right above the
  loop's signature. Readers look in those two places only, and never at a quoted line, a code span or a
  code block.
- A comment another account last edited is not the loop's, though GitHub still names the loop as its
  author. GitHub gives the last editor in the same query as the comments, so this costs no extra call.
- A pull request belongs to the loop only when its `ticket/<n>` branch is in the repository itself, where
  only an account with push access can make one. A fork's pull request, or one GitHub did not say about,
  is an outside one everywhere.

Every marker reader takes a type only the authorship check produces, so code that hands one unchecked
text does not compile. The checked text carries the account it was checked against, and a reader refuses
it when its body or author has been replaced since.

Markers still separate the loop's comments from the operator's within that one login. Authorship is a
condition on top, not a replacement.

## Alternatives Considered
- **Sign each marker with a secret key**: it would also catch a forgery typed under the operator's own
  login. Not chosen: whoever holds that login can already label, merge and grant, and a key adds
  something to store, rotate and lose, after which every past marker is unreadable.
- **Keep the ids of comments the loop wrote in its state directory**: the coordinator records some already.
  Not chosen as the rule: a rebuilt state directory, or a second machine, would disown every past marker.
- **Trust any account with write access to the repository**: Not chosen: a teammate's quote of a marker
  would still count, and access is another read that can fail for each comment.
- **Name the login in the store configuration**: Not chosen: it can disagree with the login `gh` really
  posts as, and then the loop would ignore everything it writes.
- **Only make copied text harmless when posting, and read markers anywhere**: Not chosen alone: comments
  already on GitHub, an operator's quote reply, and comments a model run posts itself never pass through
  the function that does it.

## Consequences

### Positive
- What someone else writes in a comment cannot forge a review, claim, acceptance, assessment or fault record.
- The loop never edits or deletes another account's comment because of what it says.

### Negative
- Moving the loop to another GitHub login orphans the markers the old one wrote: open pull requests are
  reviewed again and claims are not seen. Two installations that post under different logins do not see
  each other's claims either, so they can work the same ticket.
- The loop must run under a user account. `gh api user` does not answer for a GitHub App's installation
  token or an Actions token, so under one of those every pass stops at the first step.
- A comment by the loop that a teammate edits, even to fix a typo, stops counting.
- A shape proposal another collaborator posts by hand is not the ticket's proposal; the loop drafts its own.
- A pass does nothing while GitHub cannot say who the loop is, even where a stage would need no marker.
- Text typed under the operator's own login still counts, whoever typed it, when it puts a marker where the
  loop puts its own.
- The loop reads fault issues from a list that names no editor, so a teammate's edit of one still counts.
- What the loop reads as work rather than as its own record is not covered here. What an issue's author
  changes after `auto` was granted is 20261222-a-grant-covers-the-text-the-person-read.

## Enforced by
The type `LoopText` in `src/loop/markers.ts`, which only `loopText` and `loopTexts` make and every marker
reader requires, and `LoopComment`, which only `loopComment` makes and every method that posts a comment or
issue requires; `src/loop/marker-trust.test.ts`, which runs each loop site with the same text by the loop's
account and by another, and covers an edited comment and an account that cannot be resolved;
`src/loop/marker-copies.test.ts`, which quotes every kind of marker in every place text is copied;
`src/loop/forks.test.ts`; and the same pairs for the console in `src/console/facts.test.ts` and
`src/console/act.test.ts`.

`src/loop/marker-guard.test.ts` enforces the rest partly. It fails on code that searches a comment or issue
body by hand, following the body through casts, local variables, destructuring and parameters named `body`.
It does not follow a body passed on under another name or through a data structure. Bodies of pull requests
the loop writes, and comments a model run posts itself with `gh`, do not go through `loopComment`; for
those only the reading rule holds.

## Source
- Session: hardening run over the loop, 2026-12-21
- Related: See also 20260918-local-console-and-proposing-improve, 20261106-pull-request-status-is-one-editable-comment,
  20261222-a-grant-covers-the-text-the-person-read
