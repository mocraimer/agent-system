# ADR: The Codex subscription meters both the five-hour and the weekly window

## Status
Accepted

## Area
Admission

## Decided by
The user

## Context
On 2026-09-09 the operator ruled that the Codex subscription has only a weekly window, and
`openai-codex` was declared weekly-only by default. That matched its readings until mid-October
2026. Every reading since 5 November, about 3,500, also carries a five-hour window. Admission
already checked it, because a reported window is never ignored, but flagged it `UNDECLARED`, and a
reading that lost its five-hour figure was admitted on the weekly one alone.

## Decision
The Codex subscription meters both windows, as every other subscription does by default, so a
reading that lacks either figure blocks the job. The weekly-only ruling of 2026-09-09 ends, and no
subscription has a declaration of its own built in. A stored policy keeps the windows it names, so
an installation that saved the weekly-only declaration changes it with `agentsys policy --windows`.

## Alternatives Considered
- **Keep the weekly-only declaration and rely on the undeclared-window check**: rejected, because it
  holds only while the five-hour figure arrives; when it does not, the job runs against a limit
  nobody measured.
- **Widen every stored policy on upgrade**: rejected, because the declaration is the operator's to
  set (20261015-subscription-windows-are-declared).

## Consequences

### Positive
- A Codex reading missing its five-hour figure stops work instead of passing on the weekly one.
- One default for every subscription.

### Negative
- If Codex stops reporting a five-hour window, its runs wait until the operator changes the
  declaration.

## Enforced by
`src/core/admission.test.ts`: "the Codex subscription", which pins both windows as the default and
that a reading missing either one blocks.

## Source
- Session: the owner's answer of 2026-12-23 to whether the live Codex policy should require both
  windows
- Related: amends 20261015-subscription-windows-are-declared
