import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Gql } from './closed.js';
import { GhSnapshotSource, LastGoodSnapshot } from './snapshot.js';

interface Item { updatedAt: string; state: string; branch?: number }

/** GitHub as far as the snapshot asks it: the open pages, and aliased issues, pulls and branch pulls. */
function github(open: { issues: number[] }, closed: { issues: Record<number, Item>; pulls: Record<number, Item> }) {
  const queries: string[] = [];
  const full = (query: string): string[] => query.includes('comments(') ? [...query.matchAll(/\b([ip]\d+):/g)].map((m) => m[1]!) : [];
  const answer = (number: number, item: Item) => ({ number, state: item.state, updatedAt: item.updatedAt, title: `title ${number}`, comments: { nodes: [] } });
  const gql: Gql = (query) => {
    queries.push(query);
    const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes });
    if (query.includes('issues(states: OPEN')) {
      return Promise.resolve({ repository: { issues: page(open.issues.map((n) => answer(n, { state: 'OPEN', updatedAt: 'u1' }))) } });
    }
    if (query.includes('pullRequests(states: OPEN')) return Promise.resolve({ repository: { pullRequests: page([]) } });
    const repository: Record<string, unknown> = {};
    for (const [, alias, kind, n] of query.matchAll(/\b(([ipt])(\d+)):/g)) {
      const number = Number(n);
      if (kind === 'i') repository[alias!] = closed.issues[number] ? answer(number, closed.issues[number]!) : null;
      else if (kind === 'p') repository[alias!] = closed.pulls[number] ? answer(number, closed.pulls[number]!) : null;
      else repository[alias!] = { nodes: Object.entries(closed.pulls).filter(([, p]) => p.branch === number).map(([id, p]) => answer(Number(id), p)) };
    }
    return Promise.resolve({ repository });
  };
  return { gql, queries, inFull: () => queries.flatMap(full).sort() };
}

const items = (from: number, count: number): Record<number, Item> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [from + i, { updatedAt: 'u1', state: 'CLOSED' }]));

describe('closed items of a store read', () => {
  const world = () => {
    const issues = items(1, 2);
    const pulls: Record<number, Item> = { 10: { updatedAt: 'u1', state: 'MERGED' }, 11: { updatedAt: 'u1', state: 'MERGED', branch: 50 } };
    return { issues, pulls, hub: github({ issues: [50] }, { issues, pulls }) };
  };

  it('are read in full only when new or changed since the last good snapshot', async () => {
    const { issues, pulls, hub } = world();
    const source = new GhSnapshotSource('o/r', hub.gql);
    const first = await source.read({ issues: [1, 2], pulls: [10] });
    assert.deepEqual(hub.inFull(), ['i1', 'i2', 'p10', 'p11']);
    assert.deepEqual(first.referencedPulls.map((p) => p.number), [10, 11]);

    hub.queries.length = 0;
    issues[2] = { updatedAt: 'u2', state: 'CLOSED' };
    pulls[12] = { updatedAt: 'u1', state: 'CLOSED' };
    const second = await source.read({ issues: [1, 2], pulls: [10, 12] }, first);
    assert.deepEqual(hub.inFull(), ['i2', 'p12']);
    assert.deepEqual(second.referencedIssues.map((i) => [i.number, i.updatedAt]), [[1, 'u1'], [2, 'u2']]);
    assert.deepEqual(second.referencedPulls.map((p) => p.number), [10, 12, 11]);
  });

  it('are all read again when the saved snapshot was read with another field selection', async () => {
    const { hub } = world();
    const source = new GhSnapshotSource('o/r', hub.gql);
    const first = await source.read({ issues: [1, 2], pulls: [10] });
    hub.queries.length = 0;
    await source.read({ issues: [1, 2], pulls: [10] }, { ...first, fields: 'an older selection' });
    assert.deepEqual(hub.inFull(), ['i1', 'i2', 'p10', 'p11']);
    hub.queries.length = 0;
    const { fields: _fields, ...old } = first;
    await source.read({ issues: [1, 2], pulls: [10] }, old);
    assert.deepEqual(hub.inFull(), ['i1', 'i2', 'p10', 'p11'], 'a snapshot saved before the digest was kept');
  });

  it('are asked for in parts of at most 30, at most 4 at once', async () => {
    const hub = github({ issues: [] }, { issues: items(1, 200), pulls: {} });
    let flying = 0;
    let most = 0;
    const slow: Gql = async (query, variables) => {
      most = Math.max(most, ++flying);
      await new Promise((resolve) => setImmediate(resolve));
      flying--;
      return hub.gql(query, variables);
    };
    const snap = await new GhSnapshotSource('o/r', slow).read({ issues: Array.from({ length: 200 }, (_, i) => i + 1), pulls: [] });
    assert.equal(snap.referencedIssues.length, 200);
    const sizes = hub.queries.filter((q) => q.includes('comments(') && /\bi\d+:/.test(q)).map((q) => q.match(/\bi\d+:/g)!.length);
    assert.equal(sizes.length, 7);
    assert.ok(sizes.every((n) => n <= 30), String(sizes));
    assert.equal(most, 4);
  });
});

describe('a read of the store', () => {
  it('asks for the open issues and the open pull requests together', async () => {
    const hub = github({ issues: [] }, { issues: {}, pulls: {} });
    let pullsAsked!: () => void;
    const asked = new Promise<void>((resolve) => { pullsAsked = resolve; });
    // The issues page does not answer until the pull page has been asked for.
    const gql: Gql = async (query, variables) => {
      if (query.includes('pullRequests(states: OPEN')) pullsAsked();
      if (query.includes('issues(states: OPEN')) await asked;
      return hub.gql(query, variables);
    };
    assert.deepEqual((await new GhSnapshotSource('o/r', gql).read({ issues: [], pulls: [] })).issues, []);
  });

  it('asks a query once more after a gateway error or a dropped connection, and no more', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'console-retry-'));
    try {
      const hub = github({ issues: [7] }, { issues: {}, pulls: {} });
      let fail: string[] = [];
      let calls = 0;
      const gql: Gql = (query, variables) => {
        if (!query.includes('issues(states: OPEN')) return hub.gql(query, variables);
        calls++;
        const error = fail.shift();
        return error ? Promise.reject(new Error(error)) : hub.gql(query, variables);
      };
      const saved = new LastGoodSnapshot(new GhSnapshotSource('o/r', gql), join(dir, 'snap.json'));
      for (const error of ['gh api graphql -f exited 1: gh: HTTP 502', 'gh: 503 Service Unavailable', 'Post "https://api.github.com/graphql": unexpected EOF', 'read: connection reset by peer']) {
        fail = [error];
        calls = 0;
        assert.equal((await saved.refresh({ issues: [], pulls: [] })).stale, undefined, error);
        assert.equal(calls, 2, error);
      }
      fail = ['gh: HTTP 502', 'gh: HTTP 502'];
      calls = 0;
      const failed = await saved.refresh({ issues: [], pulls: [] });
      assert.equal(calls, 2);
      assert.equal(failed.stale?.error, 'gh: HTTP 502');
      assert.deepEqual(failed.snapshot?.issues.map((i) => i.number), [7], 'the last good snapshot, marked stale');
      fail = ['gh: Bad credentials (HTTP 401)'];
      calls = 0;
      assert.match((await saved.refresh({ issues: [], pulls: [] })).stale?.error ?? '', /401/);
      assert.equal(calls, 1, 'any other error is not asked again');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
