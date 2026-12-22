import { actorLogin, isCollaborator } from './actor.js';
import type { LoopAccount } from './markers.js';
import type { Fault } from './types.js';
import { AUTO_LABEL, SHAPED_LABEL } from './labels.js';

/*
 * What a grant covers: the ticket's title and body as they stood when a person, or the loop's shape
 * stage, applied `auto`.
 *
 * An issue's author can change both at any time, and the run that follows writes code from them. So
 * the loop asks GitHub who changed the text since the label was last applied, and takes a change by
 * anyone but the account that applied it, or the loop's own, as a text nobody granted.
 */

/** GitHub's name for an account that is gone. It is nobody in particular, so it never matches anyone. */
const UNNAMED = 'ghost';

/** Who changed a title or a body, and when. */
export interface TextEdit { at: string; editor: string }

/** What GitHub keeps about a ticket's text and labels. The console's issue facts have this shape too. */
export interface TextHistory {
  createdAt?: string;
  /** Who opened the ticket. */
  openedBy?: string;
  /** Whether that is the repository's owner, a member or a collaborator. Absent, it counts as no. */
  openedByCollaborator?: boolean;
  /** Label changes, oldest first. */
  events: ReadonlyArray<{ type: 'labeled' | 'unlabeled'; label: string; actor: string; at: string }>;
  /** Changes to the body, oldest first. */
  edits: ReadonlyArray<TextEdit>;
  /** Changes to the title, oldest first; absent where the read did not ask, which no grant survives. */
  renames?: ReadonlyArray<TextEdit>;
  /** Label changes up to this time may be missing from `events`. */
  eventsMissingTo?: string;
  /** Changes to the body up to this time may be missing from `edits`. */
  editsMissingTo?: string;
}

/** A ticket's text and its history, from one read. */
export interface TicketText extends TextHistory { number: number; title: string; body: string; labels: string[] }

export type GrantStanding = { ok: true } | { ok: false; reason: string };

/** The label changes, title changes and body edits of an issue. GitHub lists edits newest first, and labels and renames oldest first. */
export const HISTORY_FIELDS = `createdAt lastEditedAt authorAssociation author { __typename login }
  userContentEdits(first: 50) { pageInfo { hasNextPage } nodes { editedAt editor { __typename login } } }
  timelineItems(last: 100, itemTypes: [LABELED_EVENT, UNLABELED_EVENT, RENAMED_TITLE_EVENT, CLOSED_EVENT]) {
    pageInfo { hasPreviousPage }
    nodes {
      __typename
      ... on LabeledEvent { createdAt actor { __typename login } label { name } }
      ... on UnlabeledEvent { createdAt actor { __typename login } label { name } }
      ... on RenamedTitleEvent { createdAt actor { __typename login } }
      ... on ClosedEvent { createdAt actor { __typename login } stateReason }
    }
  }`;

type Raw = Record<string, unknown>;
const nodes = (v: unknown): Raw[] => (((v as { nodes?: unknown[] } | null)?.nodes ?? []) as Raw[]).filter((n) => n !== null);
const byTime = (a: TextEdit, b: TextEdit): number => a.at.localeCompare(b.at);

/** Read `HISTORY_FIELDS`. An account GitHub does not name reads as `ghost`, its own name for one. */
export function textHistory(raw: Raw): TextHistory & { events: Array<TextHistory['events'][number]>; edits: TextEdit[]; renames: TextEdit[] } {
  const events: Array<TextHistory['events'][number]> = [];
  const renames: TextEdit[] = [];
  const timeline = nodes(raw['timelineItems']);
  const older = (raw['timelineItems'] as { pageInfo?: { hasPreviousPage?: boolean } } | null | undefined)?.pageInfo?.hasPreviousPage === true;
  for (const e of timeline) {
    const at = String(e['createdAt'] ?? '');
    const actor = actorLogin(e['actor']) || UNNAMED;
    if (e['__typename'] === 'RenamedTitleEvent') renames.push({ at, editor: actor });
    if (e['__typename'] === 'LabeledEvent' || e['__typename'] === 'UnlabeledEvent') {
      events.push({ type: e['__typename'] === 'LabeledEvent' ? 'labeled' : 'unlabeled', label: String((e['label'] as { name?: string } | null)?.name ?? ''), actor, at });
    }
  }
  const edits = nodes(raw['userContentEdits']).map((e) => ({ at: String(e['editedAt'] ?? ''), editor: actorLogin(e['editor']) || UNNAMED })).sort(byTime);
  const last = typeof raw['lastEditedAt'] === 'string' ? raw['lastEditedAt'] : undefined;
  const more = (raw['userContentEdits'] as { pageInfo?: { hasNextPage?: boolean } } | null)?.pageInfo?.hasNextPage === true;
  const missingTo = last !== undefined && !edits.some((e) => e.at >= last) ? last : more ? edits[0]!.at : undefined;
  return {
    ...(typeof raw['createdAt'] === 'string' ? { createdAt: raw['createdAt'] } : {}),
    openedBy: actorLogin(raw['author']) || UNNAMED, openedByCollaborator: isCollaborator(String(raw['authorAssociation'] ?? '')),
    events, edits, renames, ...(older ? { eventsMissingTo: String(timeline[0]?.['createdAt'] ?? '') } : {}), ...(missingTo !== undefined ? { editsMissingTo: missingTo } : {}),
  };
}

/** How every reason a grant no longer stands ends: what the person can do about it. */
export const GRANT_AGAIN = 'A grant covers only the text it was given for: read the ticket, then remove `auto` and apply it again to grant it as it is now';

/**
 * The fault for a history that could not be read. One for the sweep and every fix, whichever met it
 * first, since the cause is one; without it a read that keeps failing would stop them quietly.
 */
export const unreadFault = (err: unknown): Fault => ({
  stage: 'sweep', kind: 'error', subject: 'the history of granted tickets',
  detail: 'the loop could not read who changed which ticket, so until it can it starts no sweep and no fix for the review findings on a `ticket/<n>` pull request; only an `apply-comment` instruction still runs',
  evidence: err instanceof Error ? err.message : String(err),
});

/** Why a grant is not acted on when its history could not be read. */
export const UNREAD = 'the loop could not read whether its text changed since `auto` was applied, and takes that as changed; the next pass asks again';

/**
 * Whether the ticket still says what was granted: nobody but the account that last applied `auto`, or
 * the loop's own, has changed its title or body since. Anything GitHub does not say counts as changed.
 *
 * GitHub lets only people with triage rights label a ticket, with one way round: an issue template that
 * names a label puts it on for whoever opens the ticket. So a label the ticket's own author applied
 * counts only when that author is a collaborator, or the loop itself.
 *
 * Every change since counts, not only the last: a person's typo fix on top of another account's edit
 * does not say they read that edit. A change in the second of the grant counts too, since GitHub's
 * times do not tell which came first.
 */
export function grantStanding(text: TextHistory, account: LoopAccount | undefined): GrantStanding {
  const no = (why: string): GrantStanding => ({ ok: false, reason: `${why}. ${GRANT_AGAIN}` });
  const grant = text.events.filter((e) => e.type === 'labeled' && e.label === AUTO_LABEL).at(-1);
  if (!grant) return no('GitHub does not show who applied `auto`, so whether the text changed since is not known');
  const same = (a: string | undefined, b: string | undefined): boolean => a?.toLowerCase() === b?.toLowerCase();
  const vouched = text.openedByCollaborator === true || same(grant.actor, account);
  if (!vouched && text.openedBy === undefined) return no('who opened the ticket was not read, so whether they put `auto` on it themselves is not known');
  if (!vouched && same(grant.actor, text.openedBy)) {
    return no(`\`auto\` came from ${named(grant.actor)}, who opened the ticket and is no collaborator here, as an issue template can add it for anyone`);
  }
  if (!text.renames) return no('title changes were not read, so whether the text changed since `auto` was applied is not known');
  const trusted = (login: string): boolean => login !== UNNAMED && [grant.actor, account].some((a) => same(a, login));
  // GitHub lists the text an issue was opened with as its first edit.
  const edits = text.edits.filter((e, i) => !(i === 0 && text.createdAt !== undefined && e.at <= text.createdAt));
  const changed = [...edits.map((e) => ({ ...e, what: 'body' })), ...text.renames.map((e) => ({ ...e, what: 'title' }))]
    .filter((e) => e.at >= grant.at && !trusted(e.editor)).sort(byTime).at(-1);
  const granted = `after ${named(grant.actor)} applied \`auto\` at ${grant.at}`;
  if (changed) return no(`the ${changed.what} was changed by ${named(changed.editor)} at ${changed.at}, ${granted}`);
  if (text.editsMissingTo !== undefined && text.editsMissingTo >= grant.at) {
    return no(`the body was changed ${granted}, by more than GitHub's answer lists, so by whom is not known`);
  }
  return { ok: true };
}

/** Why the loop leaves a ticket alone whose `shaped` or `auto` came off. */
export const TAKEN_OFF = '`shaped` or `auto` came off while the ticket said what it says now, and the loop never takes them off: a person decided it, so it is left alone until its text changes or a person labels it';

/**
 * Whether `shaped` or `auto` came off a ticket that carries neither now while its body was what it is.
 *
 * The loop's code refuses to take either off, so a person did, whatever login GitHub gives: the operator
 * shares the loop's. Any change to either since the last body edit says so, its going on included, since
 * it is not there now. Where the list of changes may not reach back to that edit, it counts as taken off.
 */
export function takenOff(text: TextHistory): boolean {
  const since = text.edits.at(-1)?.at ?? '';
  return text.events.some((e) => isGrantLabel(e.label) && e.at >= since) || (text.eventsMissingTo !== undefined && text.eventsMissingTo >= since);
}

/** Whether neither label was ever on the ticket, as far back as GitHub goes. */
export const neverLabelled = (text: TextHistory): boolean => text.eventsMissingTo === undefined && !text.events.some((e) => isGrantLabel(e.label));

const isGrantLabel = (label: string): boolean => label === SHAPED_LABEL || label === AUTO_LABEL;

const named = (login: string): string => (login === UNNAMED ? 'an account GitHub does not name' : login);
