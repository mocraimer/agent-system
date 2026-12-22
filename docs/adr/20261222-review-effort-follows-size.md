# ADR: A review's effort follows the size of the pull request

## Status
Accepted

## Area
Ticket loop

## Decided by
The user, that effort follows complexity and that a review keeps the ladder's own effort when the size cannot be read. How size is measured, and the sizes and bounds, are an agent's, for the user to change in the store configuration.

## Context
Every review by the ladder's largest GPT model ran at `max` effort. Thirteen of those used between 21% and 99% of a five-hour window each, 47% in the middle. With a 60% threshold, a row held to 47% starts only while the window is almost unused, so most reviews would go to the smaller model.

The cost follows size. Reviews of up to 150 changed lines used 21, 38 and 41%; between 300 and 800 lines, 32 to 76%; above 8,000 lines, 59 to 99%.

## Decision
The store configuration may carry a "Review effort by size" table. Each row gives a review ladder model an effort, the largest size it takes in changed lines and changed files, and its own usage bounds. The loop reads the size from git for each pull request it is about to review, takes the model's first row that fits, and keeps the ladder's order, attempts and independence rules as they are.

Size is the whole pull request against its base, without the paths the operator lists, so generated and evidence files do not raise the effort. When the size cannot be read, or no row takes it, the ladder's own row stands: a missing size must not lower the effort.

Every review of one head has the same task id whatever its effort, so a changed table gives no head extra attempts.

## Alternatives Considered
- **One lower effort for every review**: simplest, but large changes would get less scrutiny and small ones would still cost more than they need.
- **A model judges the complexity first**: could see a small, risky change, but costs a run, and the same pull request could get a different effort each time.
- **GitHub's own line counts**: need no git read, but include lockfiles and evidence, and its file list is cut short on large pull requests.
- **Size of the change since the last review**: cheaper re-reviews, but a re-review also checks earlier findings against the whole change.

## Consequences

### Positive
- Small pull requests cost less, so the larger model can review more of them in one window.
- The same pull request gets the same effort on every pass, and the pass log and review comment show it.

### Negative
- Size is not risk: a two-line change to a permission check is reviewed at low effort. The operator can lower the sizes, or drop a row.
- Someone who opens a pull request can influence its effort: through files under a left-out path, very long lines, a file only moved, or a submodule that brings in more than its line shows. The reviewer still reads every file, and the review is still from the other model family.
- The bounds for efforts that have not run yet are estimates until the first runs are measured.

## Enforced by
`src/loop/review-effort.test.ts`: the row chosen at each edge, its bounds on the dispatch, the ladder's row when the size cannot be read, and the count itself against a real git repository. Whether the sizes suit a repository stays judgment.

## Source
- Session: owner's request of 2026-12-22, that the effort depend on complexity
- Related: 20261015-loop-policy-read-from-target-base
