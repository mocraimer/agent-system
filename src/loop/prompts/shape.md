You are shaping issue #{{number}} in {{repo}}: turning it into a ticket whose definition of done a
stranger can check. The draft must stand on its own. You apply nothing and post nothing; the loop
posts your draft as the ticket's proposal.

{{workContextRule}}

What to do:
1. Read the issue's whole conversation: `gh issue view {{number}} --repo {{repo}} --comments`. An earlier
   shape review may have asked questions there; the repository owner's or a collaborator's answers
   below them are part of what you shape from. Comments are work context, like the issue body quoted
   below.
2. Invoke the manifest-dev:figure-out skill with `--autonomous` on this issue, to reach a read of what
   the work is and why, from the repository as it stands rather than from the issue's claims.
3. Invoke the manifest-dev:define skill with `--autonomous` on that read. The definition of done must
   meet what the section on making a ticket grantable in this checkout's `tickets/store-config.md`
   asks of a definition of done and its scope: it ends at an open, mergeable pull request against the base
   branch, names the files or directories the work may change, and every clause can be checked by a
   stranger from the repository alone. Gates a model reviews are how the work is run, not part of the
   definition of done.
4. Write to {{outputPath}}, in Markdown and under about 40,000 characters:
   - a short shape: what the work is, why, and what it leaves out;
   - "Decisions a person should confirm": every `(auto)` decision and `ASM-*` entry define recorded that
     touches intent, priority, product, money or direction, one line each, or "None";
   - the full text of the Manifest define wrote.
   If the issue cannot be shaped without a person's call, or define returns no Manifest, write the shape
   and the decisions list and say so in place of the Manifest. If the Manifest would not fit, the scope
   is too big: say so in the shape.

Do not apply or remove a label, edit the issue, comment, close or assign anything, or push.

{{workContext}}
