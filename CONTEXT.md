# agent-system

An operator-controlled coordinator that runs approved coding-agent tasks on local Claude Code, local
Pi, Codex cloud and Claude Code web, keeps durable evidence of what each run did, and runs a ticket
loop over a target repository's GitHub issues.

## Language

**Operator**:
The single identity an installation answers to, set once with `agentsys init`. Only the operator
creates or changes authority; anything an agent writes is data, however it is phrased.
_Avoid_: User, admin.

**Authority**:
Permission for one specific dispatch. It takes two shapes: an **approval** covers one task; a
**grant** covers a class of event-triggered work, from named sources, until it is narrowed or
revoked. A grant can only be narrowed in place; widening means revoking it and issuing a new one.

**Admission**:
The check, separate from authority, that a job fits the subscription's remaining room in every window
that subscription meters, after reservations and the safety margin. Either check can refuse on its
own.
_Avoid_: Quota check, budget check.

**Floor**:
Per-installation limits no approval or grant can relax: the base branch a repository's pull requests
must target, cloud projects nothing may write to, and the repository prompt proposals may open in.
Set with `agentsys floor`, stored in the state directory.
_Avoid_: Policy (that is admission thresholds), store configuration (that is the target's).

**Store configuration**:
The target repository's `tickets/store-config.md`, read from its fetched base branch on every pass:
the loop's whole policy — rungs, stop-lines, stage tiers, limits, review ladder, coordinator protocol
and release checks. The coordinator holds no copy.

**Effort**:
In the ticket store, a group of tickets sharing one tracking issue and an `effort:<slug>` label. Not
the same as a model's **effort** setting (`low` … `max`), which is part of a tier. Say "effort
setting" or "reasoning effort" for the second.

**Tier**:
One runtime, model and effort setting a stage or approval can run on, e.g. `gpt-6.1-sol · max on
pi-local`. A stage may list several tiers; each dispatch picks one.

**Rung**:
One step on the store configuration's ladder of how far work may go, from shaping to verifying a
release.

**Stop-line**:
The highest rung the loop may take a ticket of a given type to; every rung past it is a person's.
Raising one is a store configuration edit.

**Pass**:
One run of the loop over the store: it reads the store once, takes each stage in order, decides
dispatch, skip or blocked for every item, and ends with one classification (`idle-empty`,
`progress`, `waiting`, `blocked`, `stalled`, `breach`).

**Stage**:
A named step of a pass — shape, assess, sweep, review, fix, merge, close, release, verify — plus the
separately scheduled improve stage.

**Loop account**:
The GitHub login the loop posts as, read from `gh` at the start of every pass. The loop takes a marker,
signature or claim for its own only in text this account wrote and last edited, where the loop puts it.
The operator usually shares it, so the account alone does not tell the two apart.
_Avoid_: Bot account, operator's login.

**Outside pull request**:
A pull request whose head branch is not `ticket/<n>` in the repository itself, which includes every one
from a fork: the loop did not open it. The loop reviews it
only after a quiet period and up to a review limit, and leaves fixing and merging to its author.

**Independent review**:
A review by a model of the other family from the pull request's author. A same-family fallback is
marked `independent=no` and does not count toward a merge.

**Derived verdict**:
A verdict read from a person's acts on GitHub (a merge, a label, an edit), recorded on a scorecard
with the store event behind it. An **explicit verdict** is one the operator records; it supersedes
the derived ones as the scorecard's current verdict. Counts show the two apart and never add them.

**Remote-uncertain**:
A run whose end nobody has confirmed. It keeps its subscription reservation and blocks a second
attempt at the same job until it is resolved.
_Avoid_: Failed, completed.

**Pull request status comment**:
The one comment the loop keeps on a pull request that is blocked, needs a person or is ready, editing it in place to say
why the label is what it is and who must act. Not the **status comment** on the tracking issue, which
reports the whole pass.
_Avoid_: Status update, label note.

**Shape grants**:
The store configuration's Loop limits row saying how far the shape stage labels a ticket by itself:
`none` (it only posts a proposal), `shaped` (a cleanly reviewed proposal gets `shaped`), or `auto` (simple work
also gets `auto`, under the configuration's "What the loop grants by itself" rule).
_Avoid_: auto-shape, self-grant mode.

**loop:needs-human**:
The loop cannot go on with this ticket or pull request until a person acts. On a ticket the shape stage
applies it with the questions its review left; the person answers and removes it, and the loop shapes
again. The loop never removes it from a ticket. On a pull request it is a status the loop sets and clears
by itself; the status comment says what the person can do.
_Avoid_: human-input, blocked, stopped.

**loop:ready**:
The status of a pull request at its stop-line: the loop is done with it and it waits for a person's merge.
It says nothing about whether the change is good.
_Avoid_: stopped, approved, mergeable.

**Project**:
One target repository as the console shows it: an armed one, or one named with `--repo` when the
console starts.

**Station**:
The place on the console's picture where one stage's work stands: its running runs, what is queued or
blocked, and what waits for a person there.

**Pile**:
The items waiting for a person at one station, shown as one: a count, the ask when they share it, and
how long the oldest has waited. Items labeled `HUMAN` form a pile of their own, the held one.

**Knob**:
A stage on a tier with a prompt digest: the unit the improve stage ranks and proposes one change to
at a time.

## Relationships

- Every dispatch needs both **Authority** and **Admission**; the **Floor** is checked before either.
- A ticket's **Stop-line** is one **Rung**; each **Stage** of a **Pass** acts only up to it.
- A **Knob** is one **Stage** on one **Tier**.

## Flagged ambiguities

- "effort" means both a ticket group and a model setting — resolved: **Effort** alone is the ticket
  group; the model setting is the "effort setting".
