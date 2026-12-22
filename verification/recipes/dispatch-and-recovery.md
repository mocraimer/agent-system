---
kind: feature
covers: src/adapters, src/core/worker-env.ts, src/commands.ts, src/core/run.ts, src/core/intake.ts, src/core/ci-intake.ts, src/core/store.ts, src/cli/main.ts, src/cli/args.ts
---
# Dispatch, runs and recovery

A task runs on one of four runtimes (local Pi, local Claude Code, Codex cloud, Claude Code web)
after authority and admission; its run is recorded, an interrupted one is reconciled rather than
assumed dead, and a CI failure event becomes one durable job however often it is delivered.

## How a user reaches it

- `agentsys dispatch`, `status`, `jobs`, `recover`, `reconcile`, `resolve-pi`, `intake`,
  `readiness`, `config`.
- The control UI's Advanced → Work view; the MCP `dispatch`, `status`, `jobs` and `readiness` tools.
- Every loop stage, which dispatches through the same path.

## Scenarios

### adapters
Run: `npm run --silent build && node --import ./scripts/test-guard/register.mjs --test dist/adapters/*.test.js`
Proves: each runtime's adapter against fake binaries and recorded fixtures — Claude's `/usage`
window lines from two recorded reports, and session, all-models and per-model lines generated with
zero, one or two segments before `resets` and with or without a reset or a zone; a `Current …` line
without a readable percentage or reset kept on the reading, cleaned and bounded — settings accepted
or refused, observed settings left unknown where the vendor confirms nothing; that every Pi start names
the metered provider; that a Pi which exits at startup, never answers or answers without the skill is told
apart, within 2 seconds of an exit, with its error line; that an unacknowledged Pi run ends final on the
stop proof a completed run rests on, and stays uncertain without it — and
that a local worker (`claude-local`, `pi-local`) starts with a state directory of its own, outside the
coordinator's, which is recorded in the run's evidence and removed when the run ends.

### command-layer
Run: `npm run --silent build && node --import ./scripts/test-guard/register.mjs --test dist/commands.test.js dist/core/intake.test.js dist/core/ci-intake.test.js dist/core/store.test.js`
Proves: the typed command layer the CLI, UI and MCP share; duplicate deliveries reusing one job; an
unacknowledged Pi run releasing its reservation and admitting a second attempt with no operator command;
and a dispatched run that ended on a usage limit or a setup gap giving back its task's and grant's slot
and its reservation, while one whose stop is not proven keeps them.

### cli
Run: `npm run --silent build && node --import ./scripts/test-guard/register.mjs --test dist/cli/cli.integration.test.js dist/cli/args.test.js`
Proves: the built `agentsys` end to end on a temporary state directory: fresh install, authority,
floor, admission (a fake `claude` printing the 2026-12 `/usage` format is admitted, and one with an
unreadable session line is refused naming that line), Pi stop, recovery and reconcile exit codes,
check deferral; `readiness` printing a broken Pi's error line, and ready after the repair.

## Gotchas

- No scenario here starts an installed `pi`, `claude` or `codex`: the `--import` in each Run line puts
  failing stand-ins for them first on `PATH`. A test that needs an answer brings a fake of its own.
- A real dispatch is the dispatch-real recipe, which is ask-first.
