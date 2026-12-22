# Local control UI

The control UI is a local operator console over the coordinator and the loop it
runs. It is not a hosted dashboard and it does not expose a public HTTP service.

## Start it

From the system repository root, after building:

```sh
npm run build
node dist/cli/main.js ui --repo ~/src/larkspur
# or, after installing the package: agentsys ui --repo ~/src/larkspur
```

The console shows every repository a loop is armed for, and each one named with
`--repo`, which takes a target repository's checkout whose `origin` is the GitHub
repository and may be repeated. They are trusted startup configuration: a request
selects a project by its id and never names a repository or a path. With no
project at all the map says how to start one; More still has the coordinator's
own controls.
`--store-file <file.json>` reads a fixture store from a file instead of GitHub,
for tests and design reviews; nothing it does reaches GitHub. Give one for each
`--repo`, in the same order.

| Route | Answer |
|---|---|
| `GET /api/live?since=<revision>` | Every project's picture and the usage windows, or `unchanged` |
| `GET /api/history?hours=3\|12\|72\|336` | Past runs, passes and usage over the span |
| `GET /api/improve` | What the improve stage compares, and the trust numbers |
| `GET /api/projects/<id>/runs/<runId>` | One run |
| `/api/projects/<id>/console/…` | That project's console views and actions |

The shapes are in `src/console/live.ts`. The picture is kept in memory: local
files are looked at every two seconds, and a store is read again every 60 seconds
while a page has asked in the last two minutes, and after an action.

The server binds to `127.0.0.1` on a random port and prints a URL containing a
one-time bootstrap token. Open that URL in the same machine's browser. The token
is exchanged for a short-lived local session and removed from the address bar.
Do not share the URL.

The UI reads `AGENTSYS_STATE` when it is set, otherwise `.state` below the current
working directory. Repository paths used for dispatch must be inside the trusted
startup root, which is the current working directory when started by `agentsys ui`.

Set up the operator and runtime sessions in the CLI before starting the UI:

```sh
node dist/cli/main.js init --operator you@example.com
node dist/cli/main.js readiness
node dist/cli/main.js config --show
```

The UI does not expose `init` or configuration writes. It derives the configured
operator from trusted startup state; the browser cannot select an operator or pass
`--as`.

## How the console reads

The server starts reading when it starts. A page or a request is answered at once
from what was last read, while a new read runs behind it; each project's line says
how old its read is, and the page redraws when it ends. A redraw keeps the
selection, focus, scroll position and what has been typed.

- **Right after a start** the board comes from the saved snapshot, first without
  the local runs and scorecards, then with them. It says it is saved and how old
  it is, and derives no verdict from it, until a read of this process succeeds.
- **Acting** does not rely on what the server holds. An action sends the decision token of what was on screen; the server reads again,
  re-derives the token and refuses on any difference. A frozen case has no token:
  it is pinned from a new read. A policy proposal has none either: it is written
  on the base branch as fetched at that moment. Each is refused when what it
  needs cannot be read.
- **While the screen moves** a redraw nobody asked for never swaps the open
  decision: one that stops waiting stays, marked no longer waiting, without
  buttons, until another is picked. A saved board offers no decision. When the
  server cannot be reached the page says "The console is not answering", closes
  decisions, and recovers by itself.
- **A failed read** keeps the last good board, says so with the error and disables
  decisions.
- **Records** are kept in memory and only changed files are read again. A quiet
  check looks at the two record directories and the runs still running.
- **GitHub** is asked for the open issues and pull requests in full, and for the
  closed items the records name in full only when their `updatedAt` moved since
  the last good snapshot. A query that meets a 502, 503, 504 or a dropped
  connection is asked once more; a write never is.
- **A call that does not answer** is stopped, after 60 s for `gh` and 30 s for
  `git`, and counts as a failed read. Later reads wait for no hung call.
- **An assessment** behind an `apply-auto` grant is still checked against GitHub
  live, so that item's evidence arrives after the rest of the screen. Checks made
  together share those reads.

For a program, `/api/projects/<id>/console/view`, `/steer` and `/inspect` carry
`freshness` and take `refresh=wait` (answer from a read begun after the request)
or `refresh=none` (read nothing).
`agentsys console --repo <path> --print` waits for a read before it prints.

## The views

The header holds the views — **Map**, **Time**, **Improve**, **More** — the count
of what waits for you with the oldest wait, and a light/dark switch. The count
opens the pile holding the oldest item. Old addresses (`#inbox`, `#board`,
`#activity`, `#steer`, `#inspect`, `#advanced`) lead to the matching new place.

The page decides nothing about what a mark means: it draws what the server says
(`src/console/live.ts`). It polls `GET /api/live` every 2 seconds while visible
and every 15 when hidden. A poll never replaces what an operator is looking at.
When polling fails, the page says it is not connected, stops calling anything
current, disables decisions and recovers by itself.

### Map

The home. One line per project across the nine stages, in pass order; past the
stop-line buffer the line is dashed. A flag is what waits for you at a stage: the
ask, how many and the oldest wait; higher means longer. A capsule on a station is a
run, filled by how much of the usual time it has used. A run that is going on
always has its capsule; runs whose end nobody knows share one dashed mark with a
count at their station, and so do two or more lost ones, which opens them as a
list. A pale thin line has no loop armed for it. Hollow circles are the
queue, a barrier is blocked, a red hatch on the track is a stall. The line's head
carries the last passes, the loop, the freshness of the store read, fault notices
and runs no stage claims. The rail shows each subscription window with its limit;
the band below shows the last three hours of runs. **What the marks mean** draws
every mark. A station opens its queue, blocked items and Pause or Resume. While the records
or the subscription windows are still being read, they are drawn as being read.
On a narrow screen each line runs top to bottom.

### Decide

A flag opens its pile beside the map: the items by age, then the question, where the
item is on its line, the evidence as marks, and the current proposal, assessment or
review. The action buttons stay in one place. J and K or the arrows move through the
pile, Esc closes; no single letter acts. After an action the next item opens with
the focus on its title, and a held Enter acts once. **Full record** opens
everything recorded about the item. An item that stops waiting while it is open
stays, says so, and offers no action.

Every action reads the item again, sends that read's decision token through the
authenticated command boundary, and shows a refusal beside the evidence, on its
item only. A missing proposal or assessment cannot be accepted; the safe close
alternative remains available. Decisions are disabled, with the reason in words,
while the project's store is `saved`, `none` or `failed`.

Each action calls one function of the console command layer
(`src/console/commands.ts`), which checks the configured operator first and refuses
an action the item does not offer:

| Action | What it does |
|---|---|
| Apply shaped | Adds the `shaped` label to the ticket. |
| Apply auto | Adds the `auto` label to the ticket. |
| Close as not planned | Closes the ticket as not planned (offered beside the two above). |
| Close as completed | Closes a claimed ticket whose pull request merged. |
| Release claim | Unassigns the people assigned to the ticket, handing it back to the loop. |
| Dismiss fault | Comments that you read it and closes the loop's fault issue. |
| Send answer | Posts your answer on an escalated ticket and removes `escalated`. |
| Merge now | Runs the loop's merge stage for that pull request, with the stage's own conditions: stop-line at `dev` or above, an independent review at the head that is clean or has findings explicitly accepted and pinned there by the operator, and `check-pr` ready. A fresh head requires fresh review and acceptance; the merge still needs its grant. |
| Open on GitHub | A link, for work the console cannot do — a clean pull request below its stop-line is merged by a person. |

GitHub writes go through `gh` on this machine under the operator's login, never
from the browser. An action the coordinator refuses shows the refusal text as the
coordinator worded it. Each action can carry an explicit verdict with a reason on
one of the item's scorecards; it is recorded after the action succeeds, through the
same command as `agentsys feedback`.

### Run

A capsule, a band or a bar in Time opens the run: elapsed time against past runs
of the same stage and model, activity, the last steps, the settings that ran, its
files, Stop (asked once more in the panel) or Re-dispatch, and **Freeze as case**.
A runtime that reports nothing until it ends is said to.

### Project

A project's name opens its line large: every item as a card at its station, oldest
first, and the items off the line folded below by reason. At the stations are
Pause and Resume and the tier each stage runs on; on the line, how far each type of
work may go. Stop-lines, tiers and loop limits can be proposed: proposing commits
the one table row on a branch of its own and opens a pull request against the base
branch, or updates the one already open. The loop reads only merged policy, so the
value shows *live* and *proposed* until a person merges it.

### Time

One linear axis over the last 3 hours, 12 hours, 3 days or 2 weeks: per project,
runs as bars (one lane per stage when the project is opened) and the loop's passes
as a strip under them; below all of it, the subscription windows with their limits
and resets. Bar colour and shape say how a run ended. When runs are too many to
draw one by one they become columns, and a column opens the hours around it.
Filters: project, stage, model, only trouble. A hatched stretch between two
passes has no record, which is not the same as idle.

### Improve

Per project and stage, one row per variant (model, effort, prompt), each run a dot
placed by its duration on a log scale. Solid dots are verdicts you gave, hollow
ones derived; the counts are never added together and there are no rates. Dots
that would overlap are counted as +N. Variants with fewer than five runs are too
few to compare and share a short list at the foot of their stage. Proposed changes open their
decision. Below, how far each type of work is allowed and the counts behind it.

### Item record

One item, opened from Decide, a project's card or More → Records, a merged pull
request too: where it stands and why, the current proposal, assessment or review
with its currentness, scorecards with tier and short prompt digest, recorded
attempts (including interrupted and unverified ones), loaded build identity, run
evidence files, and the trust table for its type of work. **Freeze as case** turns
the item into an evaluation case: pick the kind and the expected outcome, state the
expectation in your words and, for a reviewer case, the words a finding must
contain. The console pins the head, the base, the ticket body's hash, the review
marker, and the prompt and tier behind the run, writes the case into a new
`incidents-<n>` suite version, and freezes it.

### More

The coordinator's controls, grouped by what you want to do:

- **Start work**: dispatch an approved task, record a CI failure, recover
  unsettled work; operations and jobs.
- **Permissions**: standing grants (create, narrow, revoke) and approvals.
- **Limits and safety**: runtime readiness, subscription windows and policy, the
  paid-call allowance, required checks, versions.
- **Records**: find any item, loop runs, coordinator runs and their evidence
  files, scorecard feedback.

Each opens with a summary; raw answers are behind **Show raw**.

## What it does not do

The UI does not merge into `main`, force-push, release, deploy production, manage
credentials, run arbitrary commands, or create authority from browser text. Its
only merge is the merge stage's, into `dev`. A policy change is always a pull
request. A disabled button is not a security check; the server and the command
layer re-check every request.

## Status and evidence

The UI uses the coordinator's exact outcome states. It shows elapsed time, not a
completion percentage. `remote-uncertain`, stale usage, held reservations, missing
evidence, and deferred checks remain visible and actionable.

Evidence is served only as bounded text from the selected run's evidence directory.
The client renders event, review, agent, and command text as text rather than HTML.
Unknown usage or cost is never displayed as zero. Evaluation views show raw counts,
not reliability percentages.

## Verification

The UI has isolated HTTP/security tests in the regular Node suite and real browser
journeys:

```sh
npm run typecheck
npm run lint
npm test
npx playwright install chromium   # once per machine
npm run test:ui
```

The browser tests use temporary state and never call a provider or GitHub.
`ui-tests/lines.spec.ts` drives the map against the real server, and
`ui-tests/views.spec.ts` the project, time, improve and More views and an item's
record. The `console*.spec.ts` and `decision-workspace.spec.ts` files drive the
decision and run panels: every decision including a merge, a change under an open
decision, a lost connection, pausing a stage, and stopping and redispatching a run
with fake adapters.

## Session and restart behavior

The bootstrap token is valid once and is kept in server memory. The session expires
when the server's session lifetime ends or the process stops. Stopping the UI does
not cancel a vendor run. After restarting it, reload the UI and use the recovery
control before starting another attempt. Durable run, job, reservation, and evidence
records remain authoritative if the browser or UI process restarts; the last store
snapshot is kept too, so a restarted console shows it with its age while it reads
again, and while GitHub is unreachable.
