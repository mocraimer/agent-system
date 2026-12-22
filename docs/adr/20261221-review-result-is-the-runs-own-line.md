# ADR: A review's result is the run's own line, found anywhere in its reply, now or later

## Status
Accepted

## Area
Ticket loop

## Decided by
An agent in an unattended run, with no review

## Context
A review run posts its review on GitHub and reports to the loop in one line: the head it reviewed and its
finding count. The loop accepted that line only as the last line of the output. Runs dispatched to read
and comment have no tool to write a file, but their prompt asked for one, so they answered in their reply
and wrapped the line: in a code fence, in a sentence, or with prose after it. Of 97 retained runs of that
kind, 38 had finished and named the right head, and their results were lost. Each loss spent an attempt,
and the review ran again until its attempts were gone.

Reading the line anywhere raises a second problem. The pull request's description is in the prompt, so its
author can type a result line that a run then quotes.

## Decision
- Each review run gets a random token. The loop stores it on the run's record when it dispatches the run and
  gives it in the prompt, and the run repeats it on its result line. The loop reads the last line with the
  stored token from anywhere in the reply. A line without it is a quotation and is not recorded. The token
  is never read back out of a prompt, because the prompt also quotes the pull request's author. A run with
  no stored token, made before tokens, is read on its lines alone. The named head must still be the one checked out,
  and a count of zero is still checked against open review threads.
- A read-only run is asked for its answer in its final reply, never in a file.
- A completed run whose result was not recorded is recorded later from what it retained, with no new run,
  when its head and description are the pull request's current ones and GitHub shows a review the loop's
  account submitted at that head, between the run's start and five minutes after its end.
- A run is recorded at most once. That it was recorded is kept on the run's own record, so a restart, a
  description edited and put back, or a deleted comment does not bring it back. A run older than one
  already recorded at that head and description is not taken up either. Deleting the loop's comment
  therefore gets a fresh review.
- An independent tier that used its attempts, or whose run may still be going, is not unreachable, so the
  review does not fall back to the author's own model family. Whether attempts are used up is counted from
  the task's own runs, because a full grant refuses before it counts them.

## Alternatives Considered
- **Keep the last-line rule and only fix the prompt**: a model that wraps the line once loses a finished
  review again, and the retained results stay lost.
- **Accept any result line naming the current head**: simplest, but the pull request's author can plant one.
- **Give review runs a write tool**: they would then be able to change files in a run that is only
  authorized to review.
- **Read "recorded" from the loop's comment**: no extra state. The comment can be deleted or replaced by one
  for another description, and the old result would then be posted again as if it were a new review.
- **Record a retained result without looking on GitHub**: a run can report a result without having posted
  its review; the fix stage would then work from findings nobody can read.

## Consequences

### Positive
- A finished review is recorded however the reply is laid out, and a lost one costs no second run.
- A planted line is not a result.

### Negative
- A reply that drops the token is refused even when the review is good.
- Planning reads a pull request's GitHub reviews when a retained result matches, one more read per match.
- The loop writes as its operator. A review the operator submits by hand at that head while a run is going,
  or within five minutes of its end, passes for the run's own. For a run whose end the loop only noticed
  later, that time is when it noticed.
- If the loop stops between posting its comment and marking the run, and the comment is then deleted, that
  run is recorded a second time.
- A run made before tokens could still have quoted a planted line. Its review must exist on GitHub, and a
  zero is checked against open threads.

## Enforced by
`src/loop/review-result.test.ts` (each layout, the token, the older runs), `src/loop/review-handoff.test.ts`
(a planted line, adoption and each case it is refused, one record per run against the real run store, no
fallback to the author's family) and `src/loop/prompts.test.ts` (no read-only prompt names a file).

## Source
- Session: the session that opened this record's pull request, 2026-12-21.
- Related: See also 20261106-pull-request-status-is-one-editable-comment, 20261221-needs-human-and-ready-replace-stopped
