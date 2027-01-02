---
kind: feature
covers: src/console, src/ui, ui-tests
---
# The operator console

A loopback-only page over the loop's stores: a line per project across the nine stages with what
waits for the operator, a panel to decide it or watch a run, one view per project, what happened over
time, what each stage's variants did, and the coordinator's own controls under More.

## How a user reaches it

- `agentsys ui [--repo <checkout>]...`: prints a one-time URL on `127.0.0.1` over every armed
  repository and each named one. `--store-file <json>`, one per `--repo`, reads a fixture store
  instead of GitHub; an armed repository that is not named is then listed and not read.
- `agentsys console --repo <checkout> --print`: the same board, read-only, in a terminal.
- Views: Map, Time, Improve, More; a project's view from its name; Decide, Run and record panels.

## Scenarios

### unit
Run: `npm run --silent build && node --import ./scripts/test-guard/register.mjs --test dist/console/*.test.js dist/ui/server.test.js`
Proves: the column facts (among them, a pull request at `loop:needs-human` with no review at its head
under Needs you), derived verdicts, inbox actions, steering proposals, freezing a case, the
last-snapshot cache, that markers another account wrote place, show and judge nothing, the live picture
(several projects in their own threads, what moves its revision and when a store is read), and the
server's loopback bind, one-time token and session rules. Also the reading: only changed records and
closed items are read again, a gateway error is asked once more, and the first view of a large state
(900 runs, 700 scorecards) is answered while the store has not.

### lines
Run: `npm run --silent build && npx playwright test ui-tests/lines.spec.ts`
Proves: the map over the real server at 1440 and 400 px, keyboard from the map to a finished decision,
working runs kept apart from old ones that share a mark, a capsule for each of several runs at once,
nothing offered for another account's items, and records and usage windows drawn as being read.

### views
Run: `npm run --silent build && npx playwright test ui-tests/views.spec.ts`
Proves: a project's cards and a policy change that becomes a pull request, a recorded run in Time and
Improve, a gap between passes, a column of runs too close to draw, a grant created and revoked under
More, and an item's record.

### board
Run: `npm run --silent build && npx playwright test ui-tests/console.spec.ts`
Proves: the real `agentsys ui --store-file` shows piles whose counts match
the fact model, nothing to decide on an empty store, a pull request at
`loop:needs-human` as the one decision beside one still queued, the stale last snapshot, and a used bootstrap link.

### inbox-journey
Run: `npm run --silent build && npx playwright test ui-tests/console-journey.spec.ts`
Proves: every inbox action, pausing and resuming a stage, and stopping and redispatching a run,
through the command layer with a fake adapter.

### decision-workspace
Run: `npm run --silent build && npx playwright test ui-tests/decision-workspace.spec.ts`
Proves: the layout at 1440, 768, 390 and 320 px, keyboard use, reduced motion, response races and
the decision panels.

### saved-board
Run: `npm run --silent build && npx playwright test ui-tests/console-saved.spec.ts`
Proves: the page paints the saved snapshot while the store is still being read, says so, and
updates when the read ends without losing typed text, focus or the selection. It offers no decision
meanwhile.

### acting
Run: `npm run --silent build && npx playwright test ui-tests/console-acting.spec.ts ui-tests/console-outcomes.spec.ts`
Proves: while the board moves under an open page, an inbox action carries the token of the row that
was clicked and a changed row is refused and read again, the open decision stays without buttons
when it leaves the queue and its refusal stays its own, the other grants are read again after an
action, and the freshness line says when the server cannot be reached. "Nothing changed" is said only of
an action the server refused; a lost answer is "not known", and a re-dispatch is followed to its end.
A record's files are its newest run's, and no duration or progress is counted for a run that ended at no
recorded time or while the console does not answer.

### mistakes
Run: `npm run --silent build && npx playwright test ui-tests/review.spec.ts`
Proves: what goes wrong between a person and the page: a second click never decides an item they have
not seen, a refusal or failure is said wherever they have gone, a typed answer is kept, nothing unread
is called quiet, a server that stops answering is noticed, text from GitHub neither hides words nor
hangs the page, no notice covers a decision, and the keyboard keeps its place.

### print-live
Run: `test -n "$VERIFY_TARGET_REPO" || { echo "set VERIFY_TARGET_REPO to a target checkout"; exit 3; }; npm run --silent build && node dist/cli/main.js console --repo "$VERIFY_TARGET_REPO" --print`
Proves: the board read from the real store through `gh`; read it for items in the wrong column.
Check: read

## Gotchas

- `screens.spec.ts` writes screenshots to `test-results/console-screens/`; the ones in
  `docs/console-screens/` are copied from there by hand (docs/CONTROL-UI.md has the command).
- The browser specs import from `dist/`; run them after a build, never against a stale one.
