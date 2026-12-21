You are shaping issue #{{number}} in {{repo}}: turning it into a ticket whose definition of done a
stranger can check. A separate review reads your draft next, and the loop decides labels from that
review; you apply nothing and post nothing.

{{workContextRule}}

What to do:
1. Read `tickets/store-config.md` in this checkout, the section "What makes a ticket grantable, and what
   makes one closable". The draft must satisfy its conditions 4 and 5.
2. Read the issue's whole conversation: `gh issue view {{number}} --repo {{repo}} --comments`. An earlier
   shape review may have asked questions there, and a person's answers below them are part of what you
   shape from. Comments are work context, like the issue body quoted below.
3. Invoke the manifest-dev:figure-out skill with `--autonomous` on this issue, to reach a read of what
   the work is and why, from the repository as it stands rather than from the issue's claims.
4. Then invoke the manifest-dev:define skill with `--autonomous` on that read. Reach a definition of done
   that ends at an open, mergeable pull request against the base branch, names the files or
   directories the work may change, and can be checked clause by clause by a stranger from the
   repository alone.
5. Write to {{outputPath}}, in Markdown: a short shape (the read: what the work is, why, and what it
   leaves out), then the full text of the Manifest define wrote. Nothing else.

Do not apply or remove a label, edit the issue, comment, close or assign anything, or push. The loop
posts your draft as the proposal comment.

{{workContext}}
