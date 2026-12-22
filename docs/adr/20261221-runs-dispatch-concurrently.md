# ADR: One pass runs several models at once, bounded by a store row and the grants, and records in plan order

## Status
Accepted

## Area
Ticket loop

## Decided by
The user decided that a loop runs several models at once, aimed at 5 to 10, set by a *Loop limits* row that
defaults to one. An agent in an unattended run, with no review, decided the rest: how runs wait, which
subjects are held, and when results are recorded.

## Context
A pass ran one model at a time, and a run can take up to an hour, so a pass with ten reviews to do held every
later stage for the whole of them. The stages have an order that means something: a review comes before
the fix it calls for, and a fix before the merge. Runs share the authority grants, the subscription
windows, one clone of the target repository and GitHub. A refusal because a grant was busy looked like any
other refusal, so a review could step down to the author's own model family because of it.

## Decision
The store configuration's `concurrent runs` row sets how many model runs one loop has in flight. Absent, it is
1, and the pass takes its runs in the same order as before.

- **Planning stays in stage order.** Planned runs take free slots in plan order. The next stage is planned
  once a slot is free and no planned run waits for one, so a stage reads what the runs that ended before it did.
- **A busy grant makes its runs wait.** A run whose grant is at its own concurrency limit gives its slot back.
  It writes no run record, spends no attempt and never moves a review down its ladder. It tries again when an
  item of the pass is done with that grant; when none holds the grant, the next pass plans it again. That is a
  wait with a known end, so it is never a stall.
  An item holds its grant's slot, for the pass's own planning, from the moment it picks an option, so one that
  must wait does so before it writes or fetches anything, such as a ticket's claim comment. It gives the slot
  up when its run completes or when a review moves on to a reviewer under another grant.
  An item a model already ran for never starts over. A replay trial waits where it stands; anything else waits
  for the next pass.
- **Busy means a live process will free it.** A grant whose slots are all held by runs with no dispatcher
  known to be live, because their process died, their outcome is unknown or another host started them, is
  refused, and the refusal names the runs. Nothing in a pass will free it, so a review may move to its next
  reviewer. A run's record is read again after its dispatcher was seen gone, because a run that ended in between
  also has none.
- **A subject has one run.** A pull request or ticket is held from the moment a run for it is planned until
  that run ends, and a pull request on `ticket/<n>` holds ticket `<n>` too. A later stage skips a subject held
  at any point while that stage was being planned, since the run may have changed what the stage had read.
- **A planned item is read again when its turn comes.** It may have waited an hour, in which a person can
  withdraw it. Once it holds its slot, and before it claims, posts or starts anything, its stage reads the
  ticket or pull request again. Any change to a ticket's state, labels, assignees or text leaves it to the next
  pass, which plans it as it then is; so does a pull request that closed, moved, became a draft, got `HUMAN` or
  whose stop-line came down. An answer GitHub did not give is not a yes. An assessment
  asks this of its tracking ticket alone. The shape stage labels some of the tickets it covers in the same pass,
  so asking it of them would stop the assessment in every such pass; its fingerprint shows it stale instead.
- **Recording waits for the last run.** Results, faults, labels, status comments and the pass's
  classification are written after every run has ended, in plan order, so they never depend on which run ended
  first. What a stage itself posts, such as a review, is posted as its run ends.
- **Claims are not planned from a copy.** Planning reads the run history once per pass. A claim reads it afresh
  inside the dispatch lock, so budgets, attempts and reservations hold across runs and across loops. The copy
  alone never refuses work: the runs it holds as unfinished are read again first.
- **One change to the shared clone at a time.** Fetches, pushes and worktree changes go through one queue per
  clone. Each run has its own worktree.
- **After a stop no model run starts.** The last check is inside the claim, before it writes anything. Runs in
  flight finish and are recorded.
- **Only what stays true is written late.** What a run produced is tried again while GitHub limits the loop. A
  write that acts on what was just read, such as a merge, a claim or a grant, is not: its conditions may have
  changed. A ticket's proposal is in between, so the ticket is read again before each try. The text is on disk
  before the first wait. A later pass names what was left there and does not post it: what it was about may have
  moved, and the stage's own record of having written it is gone with that pass. A review is the exception: the
  next pass posts it from its run's own reply.
- **An unreadable bound stops the stages.** A pass that cannot read its limits rows recovers earlier runs, runs
  no stage and names the row. Falling back to a default would run work under a limit nobody set.

## Alternatives Considered
- **Run each stage's items together and wait between stages**: simpler, but one long review holds every other
  stage, which is the delay this removes.
- **Several loops on one repository**: needs a lock per item across processes, and two passes would plan the
  same work.
- **Treat a busy grant as blocked, as before**: the review ladder would step down to a same-family review
  whenever two reviews met, and the pull request would be labelled blocked for a wait of minutes.
- **Record each result as its run ends**: labels and fault issues would then depend on timing, and a status
  could contradict a stage planned later in the same pass.

## Consequences

### Positive
- A long run no longer holds the work of other grants.
- With the row absent, or back at 1, runs go one after another. `docs/OPERATING.md` lists what differs from before
  even then.

### Negative
- The labels and status comments of a pass wait for its longest run.
- A stage planned while runs are in flight does not see their results until the next pass, so a review and
  its fix happen in one pass only when the review ended before the fix stage was planned.
- Runs in flight reserve subscription room, so an admission refusal, which does move a review down its
  ladder, comes sooner than it would one run at a time.
- A model's own git commands inside its worktree are outside the queue. The loop tries again when one holds a
  git lock file.

## Enforced by
Tests that cite this record: `src/loop/act-queue.test.ts` (start order, waiting, held subjects, stop),
`src/loop/concurrency.test.ts` (whole passes through the real coordinator: the row and the grants as bounds, no
record, attempt or step-down for a wait, budgets under claims made together, the order taken at one run at a
time, and one recorded outcome over at least 200 orders of runs ending), `src/loop/pass-history.test.ts`
(claims read afresh, and history reads that do not grow with the pass), `src/loop/git.test.ts` (one change
to the clone at a time) and `src/loop/real-adapters.test.ts` (separate evidence and worktrees).

## Source
- Session: the concurrency work on the ticket loop, 2026-12-21
- Related: See also 20261221-sweep-works-several-tickets-a-pass, 20261015-loop-policy-read-from-target-base
