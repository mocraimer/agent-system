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

- What was granted. `auto` covers the title and body as they stood when it was applied, and counts for
  nothing when the ticket's own author applied it without being a collaborator, as an issue template can
  add it. If anyone but the account that applied it or the loop's own changes either afterwards, or GitHub does not say who did, the loop
  neither starts nor resumes work on the ticket, and sends no fix built on its text, until `auto` is
  removed and applied again (`src/loop/grant.ts`). A way to have a writing run work from text changed
  after the grant is a security issue.

Known and accepted, so not a new report:

- Anyone who can open an issue can start a shape run on it, up to the store configuration's limit per pass.
  The run drafts a proposal, in a worktree that is thrown away.
- A grant covers the ticket as GitHub had it when `auto` was applied, so an edit made just before the click,
  on a page you had not reloaded, is granted with it. What a link in the ticket leads to is not checked.
- A run also reads the live ticket and its comments through its own tools. It is told to work the granted
  text and take no scope from anything that differs, but that is an instruction to a model, not a control.
- A commit's `Co-Authored-By` line says which model family wrote it, and so which one reviews it. Whoever
  pushes the commit writes that line, and its date, which the wait before an outside review reads.
- Whoever can resolve a review thread can take a finding out of the count the loop checks after a run that
  reported none.
- An edit to a fault issue by an account with write access still counts as the loop's.

Problems in the agent CLIs this tool starts, or in GitHub, belong to those projects.
