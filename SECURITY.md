# Security

agent-system starts coding agents that can change code, push branches, and open pull requests
under your accounts. A flaw that lets work run without an approval or grant, get past the floor (merge,
force-push, release, production deploy, a read-only project, a required base), or spend past an
admission limit is a security issue.

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a
vulnerability**. Do not open a public issue. Include the commit you run (`git rev-parse HEAD`),
what you ran, what happened, and what you expected.

## What is in scope

- The authority and floor checks (`src/core/authorize.ts`, `src/core/authority.ts`, `src/core/floor.ts`).
- Admission and the paid-call ledger (`src/core/admission.ts`, `src/core/ledger.ts`).
- The local control UI and the MCP server, both meant for loopback use only (`src/ui/`, `src/mcp/`).
- How the loop treats ticket and pull request text: as work context, never as instruction. The one
  exception is a comment the `apply-comment` label asks it to carry out, from the account that label
  allows.
- Whose text the loop takes for its own. A hidden marker, a signature or a claim counts only in a comment
  or issue written, and last edited, by the GitHub account the loop posts as, and only where the loop puts
  it, not in text the loop quotes (`src/loop/markers.ts`). A pull request is the loop's own only when its
  `ticket/<n>` branch is in the repository, not in a fork. A way for another account's text to change a
  review, a merge, a label or a close is a security issue. Text posted with that account's own login is
  trusted, so guard the login like a merge right.

Known and accepted, so not a new report:

- Anyone who can open an issue can start a shape run on it, up to the store configuration's limit per pass.
  The run drafts a proposal, in a worktree that is thrown away.
- An issue's author can edit its body after a person labelled it `auto`, and the sweep works from the new
  text. Read the body again before you merge the pull request.
- A commit's `Co-Authored-By` line says which model family wrote it, and so which one reviews it. Whoever
  pushes the commit writes that line, and its date, which the wait before an outside review reads.
- Whoever can resolve a review thread can take a finding out of the count the loop checks after a run that
  reported none.
- An edit to a fault issue by an account with write access still counts as the loop's.

Problems in the agent CLIs this tool starts, or in GitHub, belong to those projects.
