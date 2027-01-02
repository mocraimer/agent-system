# Local control UI

The control UI is a local operator console over the coordinator and the loop it
runs. It is not a hosted dashboard and it does not expose a public HTTP service.

## Start it

```sh
agentsys ui
# without installing the package, from the system repository root:
npm run build && node dist/cli/main.js ui
```

It opens every repository a loop is armed for. `--repo ~/src/larkspur` adds one
that is not armed: the flag takes a target repository's checkout whose `origin` is
the GitHub repository, and may be repeated. Repositories are trusted startup
configuration: a request selects a project by its id and never names a repository
or a path. With no project at all the map says how to start one; More still has
the coordinator's own controls.
`--store-file <file.json>` reads a fixture store from a file in place of GitHub's
issues and pull requests, for tests and design reviews. Give one for each
`--repo`, in the same order. An armed repository that is not named is then listed
and not read. Git is not replaced: it still fetches from a named checkout's
`origin`, and a policy proposal pushes there.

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

The page opens on the map. The header holds the four views (**Map**, **Time**,
**Improve**, **More**), the count of what waits for you with the oldest wait, and a
light/dark switch. When a store was not just read, the count says of when it is
instead. The count opens the pile holding the oldest item. Old addresses (`#inbox`,
`#board`, `#activity`, `#steer`, `#inspect`, `#advanced`) lead to the matching new
place.

The page decides nothing about what a mark means: it draws what the server says
(`src/console/live.ts`). It polls `GET /api/live` every 2 seconds while visible
and every 15 when hidden, and four times a second for up to ten seconds after a start, until
the first reads have ended. A poll never replaces what you are looking at. When
the server cannot be reached, or has not answered a poll within ten seconds, the
page says so, stops calling anything current, disables decisions and recovers by
itself. An action is never cut off.

What became of an action is said in a notice wherever you have gone since, with
the item, run or stage it was about; a decision's names its project too. Only the
last success is shown, and it goes by itself; a failure stays, with the reason,
until you dismiss it. A notice floats at the left of a wide screen, and takes a row
of its own above an open panel on a narrower one. A button that has just appeared acts only
after a moment, and the second click of a double click never acts, so that a
click aimed at what stood there before does nothing.

The page says an action was refused only when the server said so before acting.
When no answer comes, the answer cannot be read, or a write breaks off under way
(the server answers 502 `outcome-unknown`), it says **Not known whether this
happened**, and a decision or a stop is offered again only after **Read again**.
Where an action writes twice and the second write fails, the reason says what the
first one did, so it is not done twice.

A re-dispatch the server accepts is only asked for. The page says so, follows it
until its end is known, with the run panel open or closed, and then says what
became of it: dispatched, or why not (refused, waiting for approval or allowance,
and so on), which stays until dismissed. Until then **Re-dispatch** is not offered
for that run again; pressed after a reload or in another tab, it joins the request
already open and starts nothing more. A dispatch lasts as long as its run. A
poll that fails is asked again; after a restart of the console what became of it
is not known.

### Map

![The map: one line per project across the stages, with flags, runs and usage windows](console-screens/map.png)

One line per project across the nine stages, in pass order. The circle where the
line meets a stage is its station. Past the stop-line buffer the line is dashed:
that part is yours.

- A **flag** is what waits for you at a stage: the ask, how many, the oldest
  wait. On one line, a longer wait stands higher; only a flag that has to duck under
  the oldest one sits lower. Press it to decide. A pile that asks for more than one
  thing says **Decide**.
- A **capsule** is a run that is going on. Runs going on side by side have one each,
  stacked under their stage. A tint fills it as the usual time passes, and it turns
  solid once the run is over that time. Press it to open the run.
- A dashed mark such as **6 end unknown** holds runs nobody knows the end of, or
  two or more lost ones. Press it to list them with their age. A run is *lost* when
  its dispatcher went away while it was going, and its end is *unknown* when
  nothing proves how it ended. **Recover unsettled work** under More tries to
  settle both; what it cannot settle is yours to inspect, as
  [After an interruption](OPERATING.md#after-an-interruption) says.
- Hollow circles are queued items, a barrier is blocked, a red hatch is a stall,
  a pale thin line has no loop armed for it.
- The line's head has the project's name (which opens the project), its last
  passes, what the loop and the store read are doing, fault notices and runs no
  stage claims.
- A short tick of the line's colour above and below a capsule ties it to the
  station it stands on.
- Press a station to see its queue and blocked items, and to **Pause** or
  **Resume** the stage. Pausing is asked once more, here and wherever else it is
  offered.
- Why a store or a loop cannot be read, and why a line is stalled, is on the
  line's words: hover them or reach them with Tab.

At the side is each subscription window with its limit, once a reading of one is
recorded, and below the lines the last three hours of runs; **+9** there counts runs
for which there was no room. **What the marks mean** draws every mark. On a narrow
screen each line runs top to bottom.

### Decide

![A decision beside the map: the pile, the question, the evidence and the buttons](console-screens/decide.png)

A flag opens its pile beside the map: the items by age, then the question, where the
item is on its line, the evidence, and the current proposal, assessment or review.
The buttons stay in one place; on a short screen they follow the evidence, so it is
passed before they are reached. J and K move through the pile, the arrows do so in
its list and scroll elsewhere, and Esc closes; no single letter acts. The buttons
arm 0.7 s after the evidence is drawn, and while an action runs its button says so.
After an action the next item opens with the focus on its title, and a held Enter
acts once. What you decide can wait for you again at the next stage: an approved
ticket asks there whether the loop may build it. **Full record** opens everything
recorded about the item. An item that stops waiting while it is open stays, says so,
and offers no action.

An answer typed and not sent is kept, per item, for as long as the page is open:
across Esc, other items and other views. Once it can no longer be sent it can
still be read and copied, here and on the item's record.

A link in a ticket or a review whose words do not name where it goes has the host
beside it. Comments are left out, except inside code, where they are words.

Every action reads the item again, sends that read's decision token through the
authenticated command boundary, and shows a refusal beside the evidence, on its
item only. A missing proposal or assessment cannot be accepted; the safe close
alternative remains available. Decisions are disabled, with the reason in words,
while the project's store is `saved`, `none` or `failed`.

Each action calls one function of the console command layer
(`src/console/commands.ts`), which checks the configured operator first and refuses
an action the item does not offer:

| Button | What it does |
|---|---|
| Approve | Adds the `shaped` label to the ticket. |
| Let it build | Adds the `auto` label to the ticket. Off until the ticket has a current assessment. |
| Close as not planned | Closes the ticket as not planned (offered beside the two above). |
| Close | Closes a claimed ticket whose pull request merged. |
| Free claim | Unassigns the people assigned to the ticket, handing it back to the loop. |
| Read fault | Comments that you read it and closes the loop's fault issue. |
| Answer | Posts your answer on an escalated ticket and removes `escalated`. |
| Merge | Runs the loop's merge stage for that pull request, with the stage's own conditions: stop-line at `dev` or above, an independent review at the head that is clean or has findings explicitly accepted and pinned there by the operator, and `check-pr` ready. A fresh head requires fresh review and acceptance; the merge still needs its grant. |
| Look | A link to GitHub, for work the console cannot do — a clean pull request below its stop-line is merged by a person. |

GitHub writes go through `gh` on this machine under the operator's login, never
from the browser. An action the coordinator refuses shows the refusal text as the
coordinator worded it. Each action can carry an explicit verdict with a reason on
one of the item's scorecards; it is recorded after the action succeeds, through the
same command as `agentsys feedback`.

### Run

![A run: elapsed time against past runs, its steps and settings](console-screens/run.png)

A capsule, a run in the band or a bar in Time opens the run: elapsed time against
past runs of the same stage and model, activity, the last steps, the settings that
ran and its files. **Stop** (asked once more) or **Re-dispatch** it, or **Freeze as
case**. Each is there when it can be: Stop while the run is going, Re-dispatch after
it, steps and files when the runtime gave any. A runtime that reports nothing until
it ends is said to. A run that can no longer be read, because the console does not
answer, the run records are damaged or its own read failed, is shown as last read,
with no time counted and nothing offered.

### Project

![A project: its items as cards at their stations](console-screens/project.png)

A project's name opens its line large: every item as a card at its station,
oldest first, and the items off the line folded below by reason. Each station has
Pause and Resume and the tier it runs on; the bars under the line show how far
each type of work may go. Where the loop works only on its own account's items,
everyone else's are off the line, with that reason: they can be read, and the
console neither asks about them nor acts on them. Stop-lines, tiers and loop limits can be proposed.
Proposing commits the one table row on a branch of its own and opens a pull
request against the base branch, or updates the one already open. The loop reads
only merged policy, so the value shows *live* and *proposed* until a person merges
it.

### Time

![Time: runs, passes and usage windows on one axis](console-screens/time.png)

One axis over the last 3 hours, 12 hours, 3 days or 2 weeks: per project, runs as
bars (one lane per stage when the project is opened) with the loop's passes under
them, and below them the subscription windows with limits and resets. A bar's
colour and shape say how the run ended. Runs too many to draw one by one become
columns, and a column opens the hours around it. Amber is only a run that waits
for you, lost or with an unknown end; one that ended unconfirmed or was stopped
is not. Filter by project, stage, model or only trouble, which keeps the amber
ones. A hatched stretch has no record, which is not the same as idle.

### Improve

![Improve: run times per setting, coloured by verdict](console-screens/improve.png)

Per project and stage, one row per setting (model, effort, prompt), its latest
sixty runs placed by duration on a log scale. A run is a mark; where the marks
would not fit, the column is a bar with one slice per run. Colour and shape say
the verdict: filled is one you gave, hollow is derived from GitHub (narrower
where a slice is too low to be hollow), a dashed outline is a run whose end is
not confirmed. The counts are never added together and there are no rates.
Settings with fewer than five runs are too few to compare and share a short list.
**Pause improve** and **Resume improve** stand in each project's header.
A proposed change opens its decision. Below, how far each type of work may go and the counts behind it.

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
  paid-call allowance, required checks, versions. Each subscription has its own
  policy form, which shows the current values and changes only the fields you fill
  in. The metered windows and the weekly ramp are set with `agentsys policy`, and
  the form leaves them as they are.
- **Records**: find any item, loop runs, coordinator runs and their evidence
  files (listed under the run), scorecard feedback.

Each opens with a summary; raw answers are behind **Show raw**. A section says
how old it is and is read again as things move (limits only when you ask, since
reading them asks the providers). A read that fails is said above what was read
before. An item's record does the same.

### While something is being read, or cannot be

What is still being read is drawn as being read, never as empty. What cannot be
read is said where it would have stood:

- **Whether anything waits**: a line is "all quiet", and the header says nothing
  waits, only when the store has just been read. Otherwise each says "not known
  since" the time of the last good read.
- **Run records**: the project says so, its runs are drawn as last read, with no
  time counted, and nothing is called running.
- **A damaged record file**: a warning mark with a count beside the project's
  name lists the files left out.
- **A board**: the total at the top reads as `31+` and names the project that is
  not counted. A project alone without a board shows no number.
- **The loop's state**: the line is dotted, nothing is said of paused stages, and
  Pause and Resume are not offered. For a moment after a start, while the armed
  loops are read, the line says it is reading the loop.
- **A usage window**: its gauge says the read failed. Where a reading, policy or
  reservation is left out altogether, a notice beside the gauges says so.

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
The files listed are the ones served: `.json`, `.jsonl`, `.log`, `.txt`, `.md`, `.csv`
and `.patch`, which is what a run changed and was kept.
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

The pictures above come from invented work (`ui-tests/screens.spec.ts`). After
`npm run test:ui`, copy them:

```sh
cp test-results/console-screens/{map,decide,run,project,time,improve}.png docs/console-screens/
```

## Session and restart behavior

The bootstrap token is valid once and is kept in server memory. The session expires
when the server's session lifetime ends or the process stops. Stopping the UI does
not cancel a vendor run. After restarting it, reload the UI and use the recovery
control before starting another attempt. Durable run, job, reservation, and evidence
records remain authoritative if the browser or UI process restarts; the last store
snapshot is kept too, so a restarted console shows it with its age while it reads
again, and while GitHub is unreachable.
