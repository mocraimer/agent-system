import { mapLimit } from './async.js';
import type { IssueFact, PullFact, StoreSnapshot } from './snapshot.js';

/**
 * The closed items of a store read: asked for their state and `updatedAt` first,
 * and in full only when new or changed since the last good snapshot. A closed
 * item rarely changes, and its full fields are most of what a read would cost.
 */

type Raw = Record<string, unknown>;

export type Gql = (query: string, variables: Record<string, string>) => Promise<Raw>;

/** What a gateway or a dropped connection looks like in `gh`'s words. */
const TRANSIENT = /\bHTTP 50[234]\b|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)|\bEOF\b|connection reset|ECONNRESET|broken pipe|connection closed|stream error|socket hang ?up/i;

/** For read queries only: a write asked twice may write twice. */
export const retryingOnce = (gql: Gql): Gql => (query, variables) => gql(query, variables).catch((err: unknown) => {
  if (!TRANSIENT.test(err instanceof Error ? err.message : String(err))) throw err;
  return gql(query, variables);
});

/** One kind of item: the fields a full read selects and what they become. */
export interface Selection<F> {
  fields: string;
  fact(raw: Raw): F;
}

interface Part {
  alias: string;
  field: string;
  /** The item GitHub may say does not exist. */
  item?: { kind: 'Issue' | 'PullRequest'; number: number };
}

/** A light answer is small, so one query carries many; a full one is large enough that GitHub fails a big query. */
const LIGHT_PER_QUERY = 300;
const FULL_PER_QUERY = 30;
const QUERIES_AT_ONCE = 4;
const LIGHT = 'number state updatedAt';

/**
 * Aliased fields of the repository, in parts. A number a record names that
 * GitHub has no such item for — a deleted issue, a pull request number that was
 * an issue — fails the whole query, and the error names only some of them. Drop
 * those named and ask again, until none is left; any other error is a failed read.
 */
async function ask(gql: Gql, at: Record<string, string>, parts: Part[], size: number): Promise<Record<string, Raw | null>> {
  const chunks = Array.from({ length: Math.ceil(parts.length / size) }, (_, i) => parts.slice(i * size, (i + 1) * size));
  const answers = await mapLimit(chunks, QUERIES_AT_ONCE, async (chunk) => {
    let left = chunk;
    while (left.length > 0) {
      try {
        const data = await gql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${left.map((p) => `${p.alias}: ${p.field}`).join('\n')} } }`, at);
        return (data['repository'] ?? {}) as Record<string, Raw | null>;
      } catch (err) {
        const missing = (kind: string): Set<number> => new Set([...String(err instanceof Error ? err.message : err)
          .matchAll(new RegExp(`Could not resolve to an? ${kind} with the number of (\\d+)`, 'g'))].map((m) => Number(m[1])));
        const gone = { Issue: missing('Issue'), PullRequest: missing('PullRequest') };
        const kept = left.filter((p) => !(p.item && gone[p.item.kind].has(p.item.number)));
        if (kept.length === left.length) throw err;
        left = kept;
      }
    }
    return {};
  });
  return Object.assign({}, ...answers) as Record<string, Raw | null>;
}

const issuePart = (n: number, fields: string): Part => ({ alias: `i${n}`, field: `issue(number: ${n}) { ${fields} }`, item: { kind: 'Issue', number: n } });
const pullPart = (n: number, fields: string): Part => ({ alias: `p${n}`, field: `pullRequest(number: ${n}) { ${fields} }`, item: { kind: 'PullRequest', number: n } });

export interface Wanted {
  /** Closed issues and pull requests a record names. */
  issues: number[];
  pulls: number[];
  /** Open tickets, for the closed pull requests from their `ticket/<n>` branch. */
  branches: number[];
}

/**
 * Read the closed items wanted, reusing those `previous` holds unchanged.
 * `previous` must have been read with the same field selections.
 *
 * A claimed ticket whose pull request merged is waiting on a person to close it,
 * hence the branches. An issue number that is really a pull request comes back
 * null from `issue(number:)` and is dropped.
 */
export async function readClosed(
  gql: Gql, at: Record<string, string>, wanted: Wanted, previous: StoreSnapshot | undefined,
  issue: Selection<IssueFact>, pull: Selection<PullFact>,
): Promise<{ referencedIssues: IssueFact[]; referencedPulls: PullFact[] }> {
  const light = await ask(gql, at, [
    ...wanted.issues.map((n) => issuePart(n, LIGHT)),
    ...wanted.pulls.map((n) => pullPart(n, LIGHT)),
    ...wanted.branches.map((n) => ({ alias: `t${n}`, field: `pullRequests(headRefName: "ticket/${n}", states: [MERGED, CLOSED], last: 5) { nodes { ${LIGHT} } }` })),
  ], LIGHT_PER_QUERY);
  const answered = (alias: string): Raw[] => (light[alias] ? [light[alias] as Raw] : []);
  const issues = wanted.issues.flatMap((n) => answered(`i${n}`));
  const pulls = [
    ...wanted.pulls.flatMap((n) => answered(`p${n}`)),
    ...wanted.branches.flatMap((n) => ((light[`t${n}`]?.['nodes'] ?? []) as Array<Raw | null>).filter((p): p is Raw => p !== null)),
  ];

  const unchanged = <F extends { number: number; state: string; updatedAt?: string }>(items: Raw[], saved: F[] = []): Map<number, F> => {
    const byNumber = new Map(saved.map((f) => [f.number, f]));
    return new Map(items.flatMap((item) => {
      const was = byNumber.get(Number(item['number']));
      return was?.updatedAt && was.updatedAt === item['updatedAt'] && was.state === item['state'] ? [[was.number, was] as const] : [];
    }));
  };
  const keptIssues = unchanged(issues, previous?.referencedIssues);
  const keptPulls = unchanged(pulls, previous?.referencedPulls);
  const numbers = (items: Raw[]): number[] => [...new Set(items.map((i) => Number(i['number'])))];
  const full = await ask(gql, at, [
    ...numbers(issues).filter((n) => !keptIssues.has(n)).map((n) => issuePart(n, issue.fields)),
    ...numbers(pulls).filter((n) => !keptPulls.has(n)).map((n) => pullPart(n, pull.fields)),
  ], FULL_PER_QUERY);

  const assemble = <F>(items: Raw[], kept: Map<number, F>, alias: string, fact: (raw: Raw) => F): F[] => numbers(items).flatMap((n) => {
    const was = kept.get(n);
    if (was) return [was];
    const raw = full[`${alias}${n}`];
    return raw ? [fact(raw)] : [];
  });
  return {
    referencedIssues: assemble(issues, keptIssues, 'i', issue.fact),
    referencedPulls: assemble(pulls, keptPulls, 'p', pull.fact),
  };
}
