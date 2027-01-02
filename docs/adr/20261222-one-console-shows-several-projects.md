# ADR: One console shows several projects, each in a thread of its own

## Status
Accepted

## Area
Operator console

## Decided by
An agent in an unattended run, with no review

## Context
An installation arms a loop for more than one repository, and the console watched the one named with
`--repo`. The marker prefix each store configuration states is module state (`loop/markers.ts`), one
value per JavaScript realm, so two stores read in one realm would recognise each other's comments by
the wrong prefix. The run records, scorecards, usage readings and reservations are one set of files
for every repository.

## Decision
The projects are fixed when the console starts: every armed repository and each `--repo`, one per
repository. A request names a project by an id that only selects among these; it never names a
repository or a path, and an unknown id is refused.

Armed repositories are shown without being asked for, because an armed loop is work running under the
operator's name, and a console that left one out would hide it.

Each project's console commands run in a worker thread of their own, so each has its own marker
prefix. A thread that dies is started again once, and then reported.

The shared records are read by the main thread and handed to each project, so they are read once
however many projects there are. A project is handed its own runs and scorecards and the runs no
repository owns, and it refuses to stop or re-dispatch another repository's run.

## Alternatives Considered
- **Pass the marker prefix through every parser**: the marker functions are used across the loop, and
  changing them all to serve the console would risk what writes to the store.
- **One child process per project**: the same isolation, at the cost of a second runtime each and a
  protocol over pipes.
- **One console process per repository**: nothing to build, but no one place to see what waits for a
  person across repositories.
- **Choose projects from the page**: the browser would name a path, which the console refuses.

## Consequences

### Positive
- One page shows everything the installation runs.
- A project whose store is slow or broken delays no other.

### Negative
- Each project costs a thread with its own copy of the program, and its records cross to it by copy.
- A repository armed or named after the start appears only after a restart.

## Enforced by
partly — `src/console/projects.test.ts` "reads and acts on two stores with different marker prefixes at
once, and reaches only the chosen one" and `src/ui/server.test.ts` "refuses a project it was not
started with, and never falls back to another"; that armed repositories are shown by default stays
judgment.

## Source
- Session: an unattended run that built the console's server for several projects
- Related: 20260918-local-console-and-proposing-improve
