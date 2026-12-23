---
kind: feature
covers: src/ui, src/commands.ts, ui-tests/control-ui.spec.ts
---
# The control UI's coordinator views

The More view over the coordinator itself — Start work, Permissions, Limits and safety, Records —
available with or without a repository.

## How a user reaches it

- `agentsys ui`, then More; an old `#advanced` address leads there too.
- Setup and configuration stay CLI-only; the UI exposes neither `init` nor configuration writes.

## Scenarios

### advanced-views
Run: `npm run --silent build && npx playwright test ui-tests/control-ui.spec.ts`
Proves: the real `agentsys ui` serves every section of More, and the full control workflow with a
fake adapter survives a server restart; a policy saved with blank fields keeps their values and the weekly ramp.

## Gotchas

- Every mutation needs the session cookie, the CSRF header and a same-origin request; a test that
  calls the API directly must bootstrap a session first.
