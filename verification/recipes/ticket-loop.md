---
kind: feature
covers: src/loop, examples/ticket-loop, tickets
---
# The ticket loop

Over a target repository's GitHub issues, a pass shapes, assesses, sweeps, reviews, fixes and — up
to each ticket's stop-line — merges into `dev`, closes, opens the release pull request and verifies
a deployed release, all under the target's store configuration.

## How a user reaches it

- `agentsys loop --repo <checkout> --once [--dry-run] [--stage ...]`, `loop arm|disarm|status` (one
  systemd user service per repository), `status --repo`, `evaluation --trust --repo`.
- `scripts/deploy.sh --restart`, which restarts every armed loop that has no model run in flight.
- The target's `tickets/store-config.md` and, optionally, its queue rule modules.
- Labels on pull requests: `apply-comment`, `accept-findings`, `review-again`.

## Scenarios

### unit
Run: `npm run --silent build && node --import ./scripts/test-guard/register.mjs --test dist/loop/*.test.js`
Proves: every stage against a fake store and fake git, the shipped example store configuration
with the built-in queue rules, markers, ranking, operator labels and outside pull requests, the
pull request status comment (one editable comment that says why a pull request is blocked, needs a person
or is ready, and changes only when the situation does) and the review record comment's layout, which fix and merge
still read; a runtime that cannot start raising one fault issue with its error line, taking no dispatch,
stalling no stage, asked once in every pass while its issue is open, and used again on the first pass after its
repair; at every place a pass decides from a marker, a signature or a claim, that the same text by
another account decides nothing, nor does a marker the loop only quotes or one in a comment another
account edited; that a fork's pull request is an outside one whatever its branch is called; that where
the store takes only the loop account's work, no stage runs a model on, writes on or quotes an item another account
opened, whatever labels it carries, and another account's comment on the loop's own item changes nothing, while a
store without that row works as before; that a ticket
whose title or body someone else changed after `auto` was applied is neither started, resumed nor used as
a fix's scope, stalls no stage, and stays in every pass report; that an `auto` the shape stage applied counts,
and one an outsider's new ticket carried does not; that the sweep's run gets the shape proposal only as it stood
when `shaped` was applied, and that a ticket decided while a shape run works on it gets no draft, no review and no label, nor does one whose
`shaped` or `auto` a person took off; that a pass
which cannot learn its own account runs no stage, writes nothing and messages the operator once; arming for each repository through the built CLI with `systemctl` stubbed (a second
repository leaves the first running, a loop an older build armed keeps running until its repository is
armed again, a refused step says what is in place); `scripts/deploy.sh --restart` on a scratch checkout
(every armed loop restarted, one with a model run in flight left alone, rollback by restoring the
backed-up `dist`); a stage's commands starting with a state directory of their own; and this repository's
own `tickets/store-config.md`: main as both base and release branch, every stop-line 4, the merge,
release and verify stages doing nothing, and nothing merged into `main` with every stop-line at 5 and a
merge grant in place; and the shape stage's review and labels where the `shape grants` row opts in
(`shape.test.ts`: each verdict to its labels, questions comment and state line, the review retry, the
reshape after a person removes `loop:needs-human`, no `auto` on a same-family review, and nothing new
with the row missing or `none`); and the review handoff (`review-result.test.ts`, `review-handoff.test.ts`:
a result line read in any layout but only with the run's own token, a head whose attempts are used up
skipped with no dispatch or stall, a lost result recorded from its run only when GitHub shows the review,
and what a person reads at `loop:needs-human` and `loop:ready`).
A refusal with a known end is `waiting` and moves no stall streak: a missing grant, a window whose
reset will let the job in, or a review run still going whose dispatcher is alive; one left by a killed loop, at any stage, needs a person, and the pull request or the loop's status says which run. A pull request that waits for a person stalls
nothing, and one the stage could not read neither moves the streak nor helps close an issue. Any other cause stalls, except a runtime that cannot start: its own issue
covers it, and an item stalls on whatever else holds it. Each cause has one issue, however its numbers
move. Its title names the stage and the cause, with no local path. Its body lists each item with the
reason every option gave. An issue closes only after two passes that could have shown its cause and did not.
Several runs go at once, through the real coordinator onto runtimes held in flight. They stay within the
`concurrent runs` row and each grant's limit, and a pass that cannot read the row runs nothing. A run on a
busy grant waits without a record, an attempt, a worse reviewer or any git work; a grant held by the run of a
killed process is refused, and the refusal names that run; one whose run ended since the pass read the
history has room. A busy grant is a wait and no stall. Budgets and reservations hold under claims made
together, and by two loops sharing a grant. No subject has two runs, or a run planned from what an earlier
one changed. The recorded outcome is the same over 200 and more orders of runs ending. A stop lets runs in
flight finish and starts no other, even one about to claim. Five runs at once go through the real pi and
claude-local adapters onto stand-in binaries.
Work a person withdrew while it waited for its turn gets no claim, comment or run, at any stage, and what GitHub
does not answer about waits for the next pass. A finished review whose result was lost is posted once, with no new run, while other reviews run. Tickets
shaped together are each read again after their own run, and one a person decided gets nothing, however long a
rate limit held its draft.
The shared clone is changed by one git command at a time, also when every run fetches the same base. A result
GitHub turned away for its rate limit is written again, is on disk from before the first wait until GitHub
takes it, and is named in the status comment; a review stays with its run instead. A merge, close, claim or
grant is not written again. A pass reads the run history as often for 20 items as for
2, outside its claims. The sweep takes the tickets per pass its row says.

### dry-run-live
Run: `test -n "$VERIFY_TARGET_REPO" || { echo "set VERIFY_TARGET_REPO to a target checkout"; exit 3; }; npm run --silent build && node dist/cli/main.js loop --repo "$VERIFY_TARGET_REPO" --once --dry-run`
Proves: against the real store, each stage's dispatch, skip or blocked decision and its reason,
with nothing written; read the output for decisions that contradict the store configuration.
Check: read

## Gotchas

- A dry run still reads GitHub through your `gh` login and reads authority from the state directory
  `AGENTSYS_STATE` names; with neither set it reads `.state/` here and reports every stage blocked.
- The loop reads the store configuration from the fetched base branch, never the working tree: an
  uncommitted edit there changes nothing. Use `--policy-ref` to try a branch.
