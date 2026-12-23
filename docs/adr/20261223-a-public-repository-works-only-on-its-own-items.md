# ADR: On a public repository the loop can be kept to what its own account opened

## Status
Accepted

## Area
Ticket loop

## Decided by
The user

## Context
agent-system is a public repository, and its own loop is about to be armed on it. Anyone can open an issue
or a pull request there and comment on one. The loop asks who wrote a thing in some places only: granting `auto`
checks for collaborators, and a marker counts only from the loop's own account. An outsider's issue is still
shaped and assessed, and an outsider's pull request is still reviewed, so a stranger can spend the owner's
subscriptions and put text of their choice in front of a model that holds a `gh` login.

## Decision
The owner ruled on 2026-12-23 that this repository's loop works only on issues and pull requests opened by the
owner's own account, the only collaborator, and ignores everything else in every stage, with no model run and none
of its text in a prompt. It is a setting of each repository, off unless the store turns it on.

The Loop limits row `work opened by` takes `anyone`, the default, or `loop account`. With `loop account` the pass
reads GitHub through a store that leaves out every item, comment and review by any other account, before the first
stage sees one. An author GitHub does not name is another account, and so is one whose pull request comes from a
fork. The filter covers each read the store offers, and a read added later does not compile until someone says whether it
hands on anybody's words. An unknown value is a policy error.

Two rules cover what a run can read by itself. Each prompt names the one account whose words count and gives commands
that filter the others out; it is added where the pass hands a run over, so no stage or replay trial can miss it. And
the loop puts no `auto` on a ticket another account has commented on, because the run that drafted it could have met
that comment.

## Alternatives Considered
- **A check in each stage.** Rejected: every stage, label and later read would have to remember it, and one that
  forgets fails silently.
- **Accept any collaborator.** The owner named the account. Its login is also what the loop already asks GitHub for
  once a pass, while collaborator status differs from read to read.
- **A `gh` in front of the real one that filters what a run reads.** Rejected for now: the repository is public, so a run can
  read the same text with any web request, and the wrapper would look like a guarantee it is not.

## Consequences

### Positive
- A stranger cannot spend a run or steer a stage through the loop, and a label does not change that.
- A repository without the row behaves exactly as before, prompts included.

### Negative
- A real report from someone else is not worked on until the owner opens an issue for it.
- A pull request another account opened no longer counts as a ticket's merged work, so after the owner merges one, GitHub or
  the owner has to close the ticket it finishes.
- A run that ignores its prompt can still read other people's text on GitHub. Only the repository's own interaction limits,
  a GitHub setting, stop that.
- The open issues and pull requests are read before they are filtered, and a read that hits its limit stops the pass, so
  someone who opens a thousand of either can stop the loop until they are closed.

## Enforced by
`src/loop/own-work.test.ts`, stage by stage, and `src/loop/agent-system-store.test.ts`, which holds that this
repository's store turns the rule on.
