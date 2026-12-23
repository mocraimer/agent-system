# Architecture Decision Records

| Date | ADR | Status | Area |
|------|-----|--------|------|
| 2026-09-18 | [A local, GitHub-backed console, and an improve stage that only proposes](20260918-local-console-and-proposing-improve.md) | Accepted; narrowed by [20261222-the-console-answers-from-what-it-holds-and-decides-on-a-fresh-read](20261222-the-console-answers-from-what-it-holds-and-decides-on-a-fresh-read.md): it answers from what it holds and reads behind the answer, not on every refresh; a decision is still made on a new read | Operator console |
| 2026-10-14 | [The public repository is the only upstream, and every consumer's values live in configuration](20261014-consumer-values-live-in-configuration.md) | Accepted | Release and configuration |
| 2026-10-14 | [Default queue rules are built in, and a target repository may override them](20261014-default-queue-rules-built-in.md) | Accepted | Ticket loop |
| 2026-10-14 | [Prompt proposals open only in a repository the floor names](20261014-prompt-proposals-need-a-named-repository.md) | Accepted | Ticket loop |
| 2026-10-15 | [A build becomes the running system only through a reviewed merge and an explicit operator activation](20261015-activation-needs-merge-and-operator.md) | Accepted | Release and configuration |
| 2026-10-15 | [The loop's policy lives in the target repository's store configuration, read from the fetched base branch on every pass](20261015-loop-policy-read-from-target-base.md) | Accepted | Ticket loop |
| 2026-10-15 | [The operator declares which windows a subscription meters; a usage reading never decides it](20261015-subscription-windows-are-declared.md) | Accepted; amended by [20261223-codex-five-hour-window-is-optional](20261223-codex-five-hour-window-is-optional.md): Codex stays declared weekly-only because a missing five-hour figure must not block it, not because it has no five-hour window | Admission |
| 2026-10-15 | [What a runtime does not confirm is recorded as unknown, and requested, resolved and observed settings are kept apart](20261015-unconfirmed-run-settings-are-unknown.md) | Accepted | Run evidence |
| 2026-10-15 | [Merge, auto-merge, force-push, release and production deploy are refused before authority is consulted](20261015-unsafe-actions-refused-before-authority.md) | Accepted | Authority |
| 2026-11-06 | [Why a pull request is blocked or stopped is told in one comment the loop edits in place](20261106-pull-request-status-is-one-editable-comment.md) | Accepted; amended by [20261221-needs-human-and-ready-replace-stopped](20261221-needs-human-and-ready-replace-stopped.md): `loop:needs-human` and `loop:ready` replace `loop:stopped`, and the comment covers both | Ticket loop |
| 2026-11-17 | [agent-system is judged as a tool for an operator, and adoption is not pursued](20261117-agent-system-is-judged-as-a-tool-for-an-operator.md) | Accepted | Project direction |
| 2026-11-17 | [agent-system runs its full ticket flow on its own repository, through the same three gates](20261117-agent-system-runs-its-own-ticket-flow.md) | Accepted; amended by [20261221-the-loop-shapes-and-grants-tickets-itself](20261221-the-loop-shapes-and-grants-tickets-itself.md) for its `shaped` and `auto` gates, which the loop now applies itself; the merge stays the owner's | Ticket loop |
| 2026-12-21 | [Pull request situations the owner did not name take the label of whoever must act](20261221-labels-for-situations-the-owner-did-not-name.md) | Accepted | Ticket loop |
| 2026-12-21 | [A pull request the loop will not advance says whether it needs a person or waits for a merge](20261221-needs-human-and-ready-replace-stopped.md) | Accepted | Ticket loop |
| 2026-12-21 | [Only text the loop's own GitHub account wrote is read as the loop's](20261221-only-the-loops-account-speaks-for-the-loop.md) | Accepted | Ticket loop |
| 2026-12-21 | [A review's result is the run's own line, found anywhere in its reply, now or later](20261221-review-result-is-the-runs-own-line.md) | Accepted | Ticket loop |
| 2026-12-21 | [One pass runs several models at once, bounded by a store row and the grants, and records in plan order](20261221-runs-dispatch-concurrently.md) | Accepted | Ticket loop |
| 2026-12-21 | [The sweep works several tickets in a pass, three unless the store says otherwise](20261221-sweep-works-several-tickets-a-pass.md) | Accepted | Ticket loop |
| 2026-12-21 | [The shape stage reviews its proposal and labels the ticket itself, where the store opts in](20261221-the-loop-shapes-and-grants-tickets-itself.md) | Accepted | Ticket loop |
| 2026-12-21 | [A stopped Pi run whose prompt was never acknowledged ends final, on the same stop proof as a completed run](20261221-unacknowledged-pi-run-ends-final-on-equal-proof.md) | Accepted | Run evidence |
| 2026-12-22 | [A grant covers only the ticket text the person read](20261222-a-grant-covers-the-text-the-person-read.md) | Accepted | Ticket loop |
| 2026-12-22 | [A review's effort follows the size of the pull request](20261222-review-effort-follows-size.md) | Accepted | Ticket loop |
| 2026-12-22 | [The console answers from what it holds, and decides only on a read begun after the request](20261222-the-console-answers-from-what-it-holds-and-decides-on-a-fresh-read.md) | Accepted | Operator console |
| 2026-12-23 | [The Codex five-hour window is checked when a reading has it, and never required](20261223-codex-five-hour-window-is-optional.md) | Accepted | Admission |
