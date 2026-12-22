# ADR: A grant covers only the ticket text the person read

## Status
Accepted

## Area
Ticket loop

## Decided by
An agent in an unattended run, with no review

## Context
A person grants a ticket by applying `auto`, after reading it; where the store opts in, the shape stage does,
after a model reviewed it. The sweep then runs a model that writes code
and opens a pull request from the ticket's title and body. GitHub lets an issue's author change both at any
time, and the label stays. On a public repository that let anyone who opened an issue wait for the grant and
then replace the text a writing run works from.

## Decision
`auto` covers the title and body as they stood when it was last applied. The sweep starts or resumes a
ticket only if nobody has changed either since, except the account that applied the label or the loop's own.
Every change since the grant counts, not only the last, because a person's typo fix on top of another
account's edit does not show they read that edit. An editor GitHub does not name, a history that does not
reach back to the grant, a label whose applier is not shown, and a read that fails all count as changed.
Removing `auto` and applying it again grants the ticket as it is then. A label the shape stage applied
follows the same rule, since the loop's account applied it.

A label the ticket's own author applied counts only when that author is a collaborator by GitHub's
`authorAssociation`, or the loop's account. Everyone else needs triage rights to label a ticket, but an issue
template that names a label adds it for whoever opens the ticket.

The sweep reads the text and its history in one query and gives the run that same text. That is one paged
query a pass, over the tickets labelled `auto`, and none when there are none. The run is also told that the
live ticket may differ, and to take no scope from it or from a comment.

The sweep's run gets the shape proposal from the loop as well, rather than being told to find it in the
comments, where it could not tell who last edited it. It gets one only while the ticket carries `shaped`, the
loop's account wrote and last edited it, and its fingerprint is the granted body's. `shaped` is what accepts a
proposal, and the shape stage never rewrites the proposal of a ticket that carries it.

A fix run on the loop's own pull request is given the granted title and body as its scope, and nothing
else. It used to get the shape proposal instead. Nothing ties a proposal to the grant: it can be made from a
body the person rewrote before granting, and be written or edited afterwards. So the same rule decides
whether it may be. While the ticket is labelled `auto` and its text has changed, the fix waits. A person's
`apply-comment` instruction is carried out without the ticket's text, and so is a fix for a ticket nobody
labelled `auto`.

A ticket that waits for a new grant is a skipped item, as every other wait for a person is, so it cannot
stall a stage. A read that fails holds back the sweep and the review fix of every `ticket/<n>` pull request,
granted or not, because whether the ticket is granted is part of that read. It raises one fault with a fixed
subject, shared by both stages, and the items count as unread: they neither add to a stall nor clear one.

The pass report, the loop's status comment and the console give one reason, from one function: what
changed, who changed it, when, and what to do.

## Alternatives Considered
- **Keep a hash of the text when the loop first sees the label**: Not chosen: a pass can run many minutes
  after the label was applied, and an edit in between would be hashed as granted. It also adds state that a
  lost state directory or a second machine does not have.
- **Work the text as it stood at the grant, from GitHub's edit history**: the outsider's edit would then not
  stop the work. Not chosen: GitHub keeps past bodies only as each edit's "summary of the
  changes", which can be deleted, and a run that ignores a genuine correction by the ticket's author wastes the work.
- **Look only at the last editor**: one field, and no list to page. Not chosen: it misses an outsider's edit
  followed by the granter's, and a title change, which GitHub does not count as an edit.
- **Trust anyone with write access**: Not chosen: it needs a permission read for each editor, and the person
  who granted still did not read what a teammate changed.
- **Give a fix the proposal too when its fingerprint matches the granted text**: Not chosen: the fingerprint
  covers the body and not the title, so it needs another marker and a check of when the comment was written
  and last edited, to add text the granted body should already hold.
- **Lock the issue when it is granted**: Not chosen: a lock stops comments, not the author's edits.

## Consequences

### Positive
- What an issue's author writes after the grant reaches no writing run through the loop.
- The person sees who changed a granted ticket, and decides.

### Negative
- A fix no longer sees detail that only the proposal held. A person who wants it in scope puts it in the
  ticket before granting.
- A sweep of a ticket labelled `auto` but not `shaped` no longer sees a proposal posted on it.
- An honest correction by the author or a teammate after the grant stops the ticket until someone applies
  `auto` again.
- A grant covers an edit made just before the label, on a page the person had not reloaded.
- A run reads the live ticket and its comments through its own tools. Telling it what to work from is an
  instruction to a model, not a control.
- What a link in the ticket leads to can change without the ticket changing.
- An issue edited more than 50 times since the grant, or with more than 100 label and title changes since,
  has to be granted again even if every edit was the person's own.

## Enforced by
`src/loop/grant.test.ts`, which runs one table of histories through the rule, the sweep starting and
resuming, and the console, covers a label the shape stage or an outsider applied, the stall rules, the fix run and the shape proposal it
is not given, the one the sweep's run is given, and checks that the run is given the text that was checked;
`src/loop/github.test.ts` for the query and a failed read. Partly: nothing stops a new stage from handing a
ticket's text to a writing run without asking `grantStanding` in `src/loop/grant.ts`.

## Source
- Session: hardening run over the loop, 2026-12-22
- Related: See also 20261221-only-the-loops-account-speaks-for-the-loop, 20261221-the-loop-shapes-and-grants-tickets-itself
