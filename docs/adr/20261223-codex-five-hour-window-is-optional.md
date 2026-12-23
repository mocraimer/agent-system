# ADR: The Codex five-hour window is checked when a reading has it, and never required

## Status
Accepted

## Area
Admission

## Decided by
The user

## Context
On 2026-09-09 the operator ruled that the Codex subscription has only a weekly window. That matched
its readings until mid-October 2026. Every reading since 5 November, about 3,500, also carries a
five-hour window. Admission already checks a window the account reports but nobody declared, so
Codex jobs have been held to both. What was left to settle is a reading without the five-hour
figure, which may mean the plan has none or that the figure failed to arrive.

## Decision
Codex is supported both ways. When a reading has the five-hour figure, the job must fit it. When it
does not, the weekly check alone decides, and the missing figure does not block the job. So
`openai-codex` stays declared weekly-only: the declaration names what a reading must contain, and
no longer says that the plan has no five-hour limit.

## Alternatives Considered
- **Declare both windows for Codex**: rejected, because every Codex run would wait whenever a
  reading comes without the five-hour figure, as all of them did before November.

## Consequences

### Positive
- Codex work goes on whether or not the account reports a five-hour limit.
- A five-hour limit that is reported still holds.

### Negative
- When the figure exists but fails to arrive, a job can run into a five-hour limit nobody measured.
  The weekly check still bounds it.

## Enforced by
`src/core/admission.test.ts`: "a subscription metered on one window", which pins Codex as declared
weekly-only, admits it on the weekly figure alone, and refuses it on a five-hour figure that does
not fit.

## Source
- Session: the operator's answer of 2026-12-23 to whether Codex should require both windows
- Related: amends 20261015-subscription-windows-are-declared
