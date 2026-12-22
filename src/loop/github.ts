import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { keepUnsent } from './unsent.js';
import { assertApplicable, assertRemovable, assertSubject, AUTO_LABEL, labelDefinition, STATUS_LABELS } from './labels.js';
import type { LabelSubject } from './labels.js';
import { loopAccountNamed } from './markers.js';
import { actorLogin, isCollaborator } from './actor.js';
import { HISTORY_FIELDS, textHistory } from './grant.js';
import type { TicketText } from './grant.js';
import type { LoopAccount, LoopComment } from './markers.js';

/**
 * The ticket store and pull requests, as the loop sees them.
 *
 * An interface so every stage can be driven by a fixture store in tests; `GhStore`
 * is the one implementation that talks to GitHub, through the operator's `gh`
 * login. Every write the loop makes to GitHub goes through a method here, which
 * is what lets a dry run prove it wrote nothing: it is given a store whose write
 * methods throw.
 */

export interface Issue {
  number: number;
  title: string;
  state: string;
  updatedAt: string;
  /** When the issue was opened; absent from stores that do not report it. */
  createdAt?: string;
  labels: string[];
  assignees: string[];
  body: string;
  /** The login that opened the issue; absent where the store did not say, which no reader trusts. */
  author?: string;
}

export interface Comment {
  id: number;
  body: string;
  author: string;
  createdAt: string;
  /** Who last edited it: absent when nobody has, empty where GitHub does not name them. The author stays the first one. */
  editedBy?: string;
  /** When it was last edited; absent when nobody has. */
  editedAt?: string;
  /**
   * Whether the author is the repository's owner, a member of its organisation, or a collaborator
   * (GitHub's `author_association`). Absent where the store cannot tell, which counts as not trusted.
   */
  trusted?: boolean;
}

export interface ReviewThreadComment {
  body: string;
  /** The login that wrote it; absent where GitHub no longer names one, which no reader trusts. */
  author?: string;
  editedBy?: string;
  commitId?: string;
}

export interface ReviewThread {
  resolved: boolean;
  comments: ReviewThreadComment[];
}

/** A review on a pull request: who wrote it, the commit it was written against, and when it was submitted. */
export interface PullReview {
  author: string;
  commitId: string;
  /** Absent while its author has not submitted it. */
  submittedAt?: string;
}

export interface PullRequest {
  number: number;
  title: string;
  headRefName: string;
  /**
   * True when the head branch is in this repository, which only an account with push access can make.
   * A fork names its branches as it likes, so this is false for one, and wherever GitHub did not say.
   */
  sameRepo: boolean;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  body: string;
  author: string;
  /** The pull request's own labels, which are not its ticket's. */
  labels: string[];
  state?: string;
  mergedAt?: string | null;
  /** The commit a merge created, for a merged pull request. */
  mergeCommit?: string;
}

export interface PullCommit {
  oid: string;
  message: string;
  /** When the commit was committed, as GitHub reports it; absent from stores that do not. */
  committedDate?: string;
}

export interface WorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  headSha: string;
  /** The current attempt for this run; a GitHub rerun keeps the same run id. */
  runAttempt?: number;
  /** GitHub's run_started_at, updated when an attempt starts. */
  attemptStartedAt?: string;
}

export interface StoreReader {
  readonly repo: string;
  /**
   * The login the loop reads and writes as. Only text this account wrote counts as the loop's;
   * throws when it cannot be resolved, so a caller can tell that from an answer.
   */
  listOpenIssues(): Promise<Issue[]>;
  issue(number: number): Promise<Issue | undefined>;
  /** Every open ticket labelled `auto`, with the history of its text and labels, in one paged read. */
  grantedTickets(): Promise<TicketText[]>;
  /** One ticket's text, labels and history as they are now, in one read; undefined when there is no such issue, and an error when it cannot be read. */
  ticketText(number: number): Promise<TicketText | undefined>;
  issueState(number: number): Promise<'OPEN' | 'CLOSED' | 'UNKNOWN'>;
  comments(number: number): Promise<Comment[]>;
  /**
   * Whether the issue was opened by the repository's owner, a member of its organisation, or a
   * collaborator (GitHub's `author_association`). The shape stage grants `auto` on nobody else's ticket.
   */
  openedByCollaborator(number: number): Promise<boolean>;
  /**
   * Who last applied `label` to an issue or pull request, from its event history; undefined where no
   * event names one. Throws when the history cannot be read, so a caller can tell that from none.
   */
  labelActor(number: number, label: string): Promise<string | undefined>;
  reviewThreads(number: number): Promise<ReviewThread[]>;
  /** Every review submitted on a pull request, oldest first, or an error. */
  pullReviews(number: number): Promise<PullReview[]>;
  /** The login the store writes as: the account the loop's own comments and reviews come from. */
  viewerLogin(): Promise<LoopAccount>;
  listOpenPulls(): Promise<PullRequest[]>;
  /** One pull request as it is now, or an error. */
  pull(number: number): Promise<PullRequest>;
  /** The pull requests from this repository's own branch of that name. A fork's branch of the same name is another branch. */
  pullsFromHead(branch: string): Promise<PullRequest[]>;
  /**
   * Pull requests merged into `base`, optionally from one `head`, optionally only
   * those merged on or after `since` (an ISO date). Every one of them, or an error.
   */
  mergedPulls(base: string, head?: string, since?: string): Promise<PullRequest[]>;
  openPulls(base: string, head: string): Promise<PullRequest[]>;
  pullCommits(number: number): Promise<PullCommit[]>;
  /** The heads force-pushes took off a pull request, oldest first. Throws when GitHub's history of them is incomplete. */
  replacedPullHeads(number: number): Promise<string[]>;
  /** The commits reachable from `head` and not from `base`: what a branch at `head` added to `base`. */
  commitsAbove(base: string, head: string): Promise<string[]>;
  branchHead(branch: string): Promise<string>;
  /** Complete workflow history for one branch/commit, latest attempt first, or an error. */
  runsForCommit(branch: string, sha: string): Promise<Array<WorkflowRun & { workflow: string }>>;
  /** The jobs of one workflow run, by name and conclusion. */
  runJobs(runId: number): Promise<Array<{ name: string; conclusion: string | null }>>;
}

/**
 * How a write meets GitHub's rate limit. By default the loop tries it again for as long as
 * the limit can last, which is right for what a run produced: that stays true. A write that
 * acts on what was just read, such as claiming an open ticket, is made `AT_ONCE` or not at
 * all: an hour later the ticket may be someone else's, and the next pass reads it again.
 * What every pass writes anew, such as a status, is tried again but not kept on disk.
 * `still` is asked before every try, for what a run produced but must not land once things changed.
 * `false` ends the tries. An answer it could not get is not a no: it waits, as a refused write does.
 */
export interface WriteOptions { retry?: boolean; keep?: boolean; still?: () => Promise<boolean> }
/** A write the store gave up on, and the file that holds what it was to say, where there is one. */
export class NotWritten extends Error {
  override readonly name = 'NotWritten';
  constructor(message: string, readonly kept?: string) { super(message); }
}
export const AT_ONCE: WriteOptions = { retry: false };
export const EVERY_PASS: WriteOptions = { keep: false };

export interface StoreWriter {
  /**
   * Comment and issue bodies are put together by `loopComment`, which makes any marker copied into
   * their text harmless. A pull request body is a plain string: the loop reads no marker from one.
   */
  createComment(number: number, body: LoopComment, how?: WriteOptions): Promise<number>;
  updateComment(id: number, body: LoopComment, how?: WriteOptions): Promise<void>;
  deleteComment(id: number): Promise<void>;
  createIssue(input: { title: string; body: LoopComment; labels: string[] }): Promise<number>;
  updateIssueBody(number: number, body: LoopComment): Promise<void>;
  createPull(input: { base: string; head: string; title: string; body: string }, how?: WriteOptions): Promise<number>;
  updatePullBody(number: number, body: string, how?: WriteOptions): Promise<void>;
  /**
   * A merge commit into the pull request's base, which must be `into` and must not
   * be `never` (the release branch). Never squash, never rebase, never admin.
   */
  mergePull(number: number, expectedHead: string, bases: { into: string; never: string }): Promise<void>;
  /** The console's operator actions: a person's acts, made through the same login. */
  addLabels(number: number, labels: string[]): Promise<void>;
  removeOperatorLabel(number: number, label: string): Promise<void>;
  /** Add a label the loop owns on that kind of subject. */
  addLabel(on: LabelSubject, label: string): Promise<void>;
  /** Remove a label the loop owns, or an operator instruction it consumed, on that kind of subject. */
  removeLabel(on: LabelSubject, label: string): Promise<void>;
  /** Close an issue, with the loop's completed default or a console-selected reason. */
  closeIssue(number: number, reason?: 'completed' | 'not planned'): Promise<void>;
  removeAssignees(number: number, logins: string[]): Promise<void>;
}

export type Store = StoreReader & StoreWriter;

/**
 * A text as it may leave this machine: the home directory becomes `~` and nothing else
 * changes, so a runtime's own error line stays recognisable without naming the operator's
 * account. Every comment, title and body goes through here; the local pass log does not.
 */
export function publishable(text: string, home = homedir()): string {
  const prefix = home.replace(/\/+$/, '');
  if (prefix === '') return text;
  return text.replace(new RegExp(`(?<![\\w.-])${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`, 'g'), '~');
}

/** Run `gh`, optionally feeding stdin, and return stdout. With `limitMs`, a call that has not answered by then is killed and fails. */
export function runGh(args: string[], input?: string, limitMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = limitMs === undefined ? undefined : setTimeout(() => {
      proc.kill('SIGKILL');
      // A helper `gh` started may hold the pipes open, so the call does not wait for them to close.
      proc.stdout.destroy();
      proc.stderr.destroy();
      reject(new Error(`gh ${args.slice(0, 2).join(' ')} did not answer in ${limitMs / 1000} s and was stopped`));
    }, limitMs);
    let out = '';
    let err = '';
    proc.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    proc.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`gh ${args.slice(0, 3).join(' ')} exited ${code}: ${err.trim().slice(0, 500)}`));
    });
    // A gh that ends before reading its input breaks the pipe. Its exit code says what went wrong;
    // without a listener the broken pipe would end the whole loop instead.
    proc.stdin.on('error', () => {});
    proc.stdin.end(input ?? '');
  });
}

/**
 * How long the loop waits between tries of a write GitHub turned away for its rate
 * limit: soon at first, then every five minutes for a little over the hour a primary
 * limit takes to reset. The result of a model run is what a lost write would cost.
 */
export const LOOP_WRITE_RETRIES_MS = [2_000, 10_000, 30_000, 60_000, 120_000, ...Array<number>(12).fill(300_000)];

export interface RateLimitWaits {
  /** The waits between tries. */
  waitsMs: readonly number[];
  /** Aborted when the loop is asked to stop: a wait ends early, and the write is tried once more. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Where what a write given up on was to say is kept. */
  keepIn?: string;
}

/** Sleep, or until the signal aborts. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((done) => {
  // A signal already aborted never fires the event again.
  if (signal?.aborted) { done(); return; }
  const end = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', end); done(); };
  const timer = setTimeout(end, ms);
  signal?.addEventListener('abort', end, { once: true });
});

/** GitHub's own words for a request it did not act on because too many came. */
const RATE_LIMITED = /rate limit|HTTP 429|submitted too quickly/i;

const labelNames = (labels: unknown): string[] => (Array.isArray(labels) ? labels : [])
  .map((l: unknown) => (typeof l === 'string' ? l : (l as { name?: string }).name ?? ''))
  .filter((n) => n !== '');

const logins = (users: unknown): string[] => (Array.isArray(users) ? users : [])
  .map((u: unknown) => (u as { login?: string }).login ?? '')
  .filter((n) => n !== '');

function toIssue(raw: Record<string, unknown>): Issue {
  return {
    number: Number(raw['number']),
    title: String(raw['title'] ?? ''),
    state: String(raw['state'] ?? ''),
    updatedAt: String(raw['updatedAt'] ?? ''),
    ...(typeof raw['createdAt'] === 'string' ? { createdAt: raw['createdAt'] } : {}),
    labels: labelNames(raw['labels']),
    assignees: logins(raw['assignees']),
    body: String(raw['body'] ?? ''),
    ...(typeof (raw['author'] as { login?: unknown } | null)?.login === 'string' ? { author: (raw['author'] as { login: string }).login } : {}),
  };
}

const TEXT_FIELDS = `number title body labels(first: 100) { nodes { name } } ${HISTORY_FIELDS}`;

function toTicketText(raw: Record<string, unknown>): TicketText {
  return {
    ...textHistory(raw), number: Number(raw['number']), title: String(raw['title'] ?? ''), body: String(raw['body'] ?? ''),
    labels: labelNames((raw['labels'] as { nodes?: unknown } | null)?.nodes),
  };
}

function toPull(raw: Record<string, unknown>): PullRequest {
  return {
    number: Number(raw['number']),
    title: String(raw['title'] ?? ''),
    headRefName: String(raw['headRefName'] ?? ''),
    sameRepo: raw['isCrossRepository'] === false,
    headRefOid: String(raw['headRefOid'] ?? ''),
    baseRefName: String(raw['baseRefName'] ?? ''),
    isDraft: raw['isDraft'] === true,
    body: String(raw['body'] ?? ''),
    author: String((raw['author'] as { login?: string } | undefined)?.login ?? ''),
    labels: labelNames(raw['labels']),
    ...(typeof raw['state'] === 'string' ? { state: raw['state'] } : {}),
    ...(raw['mergedAt'] !== undefined ? { mergedAt: raw['mergedAt'] as string | null } : {}),
    ...(typeof (raw['mergeCommit'] as { oid?: unknown } | null)?.oid === 'string' ? { mergeCommit: (raw['mergeCommit'] as { oid: string }).oid } : {}),
  };
}

/** Who wrote a comment and who last edited it, as GraphQL gives them. */
export const WRITER_FIELDS = 'author { __typename login } editor { __typename login } lastEditedAt';

export function writers(raw: Record<string, unknown>): { author?: string; editedBy?: string } {
  const author = actorLogin(raw['author']);
  return { ...(author ? { author } : {}), ...(raw['lastEditedAt'] ? { editedBy: actorLogin(raw['editor']) } : {}) };
}

const ISSUE_FIELDS = 'number,title,state,updatedAt,createdAt,labels,assignees,body,author';
const PULL_FIELDS = 'number,title,headRefName,isCrossRepository,headRefOid,baseRefName,isDraft,body,author,labels,state,mergedAt,mergeCommit';

/** `gh api --paginate --jq` emits one JSON value per line; read them as a stream. */
const jsonLines = (text: string): unknown[] => text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l) as unknown);

export class GhStore implements Store {
  /**
   * Without `limited`, a write GitHub turns away for its rate limit fails at once, as a person waiting on it needs.
   * `readLimitMs` bounds the reads the console makes; writes, and the loop, which passes none, are unbounded.
   */
  constructor(readonly repo: string, private readonly limited?: RateLimitWaits, private readonly readLimitMs?: number) {}

  private read(args: string[]): Promise<string> {
    return runGh(args, undefined, this.readLimitMs);
  }

  /**
   * A write, tried again while GitHub turns it away for its rate limit. GitHub acted on none
   * of those, so none repeats. What it was to say is on disk before the first wait, so a
   * process killed at any point after leaves it there, and goes once GitHub takes it. Once the
   * loop is asked to stop the wait ends and there is one more try; a write given up on fails,
   * and the error names the file.
   */
  private async write(what: string, args: string[], input?: string, how: WriteOptions = {}): Promise<string> {
    const { waitsMs, signal, log, keepIn } = this.limited ?? { waitsMs: [] };
    let kept: string | undefined;
    const givenUp = (why: string, tries: number): NotWritten => {
      log?.(`github: gave up on ${what} after ${tries} tries${kept ? `; what it was to say is kept in ${kept}` : ''}`);
      return new NotWritten(`${why}${kept ? `; what it was to say is kept in ${kept}` : ''}`, kept);
    };
    for (let tries = 0; ; tries++) {
      const last = how.retry === false || tries >= waitsMs.length || signal?.aborted === true;
      let failed: unknown;
      let limited: boolean;
      const stands = how.still ? await how.still().catch((err: unknown) => { failed = err; return undefined; }) : true;
      if (stands === false) throw givenUp(`${what} was not written: what it was for changed`, tries);
      if (stands === undefined) {
        // The limit covers reads too, so a question that got no answer waits as a refused write does.
        limited = true;
      } else {
        try {
          const out = await runGh(args, input);
          if (kept) rmSync(kept, { force: true });
          return out;
        } catch (err) {
          failed = err;
          limited = RATE_LIMITED.test(err instanceof Error ? err.message : String(err));
        }
      }
      const message = failed instanceof Error ? failed.message : String(failed);
      if (limited && input !== undefined && keepIn !== undefined && how.retry !== false && how.keep !== false) {
        try {
          kept ??= keepUnsent(keepIn, { what, request: args, input });
        } catch (e) {
          log?.(`github: could not keep ${what} on disk while it waits: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (!limited || last) {
        if (!kept) throw failed;
        throw givenUp(message, tries + 1);
      }
      const wait = waitsMs[tries]!;
      log?.(`github: ${stands === undefined ? `could not read whether ${what} is still wanted (${message})` : `rate limited on ${what}`}; trying again at ${new Date(Date.now() + wait).toISOString()} (try ${tries + 2} of ${waitsMs.length + 1})`);
      await pause(wait, signal);
    }
  }

  async listOpenIssues(): Promise<Issue[]> {
    const LIMIT = 1000;
    const raw = JSON.parse(await this.read([
      'issue', 'list', '--repo', this.repo, '--state', 'open', '--limit', String(LIMIT),
      '--json', ISSUE_FIELDS,
    ])) as Array<Record<string, unknown>>;
    // `gh` truncates at the limit without saying so; a full page is not a whole backlog.
    if (raw.length >= LIMIT) throw new Error(`Read ${raw.length} open issues, the --limit; part of the store may be invisible.`);
    return raw.map(toIssue);
  }

  async issue(number: number): Promise<Issue | undefined> {
    try {
      return toIssue(JSON.parse(await this.read([
        'issue', 'view', String(number), '--repo', this.repo, '--json', ISSUE_FIELDS,
      ])) as Record<string, unknown>);
    } catch {
      return undefined;
    }
  }

  /** `gh issue list` gives no history, and asking for it on every open issue would cost more than on the few that are granted. */
  async grantedTickets(): Promise<TicketText[]> {
    const out = await runGh([
      'api', 'graphql', '--paginate', ...this.slugArgs(), '-f', `label=${AUTO_LABEL}`,
      '-f', `query=query($owner:String!,$name:String!,$label:String!,$endCursor:String){repository(owner:$owner,name:$name){issues(first:50,after:$endCursor,states:OPEN,labels:[$label]){pageInfo{hasNextPage endCursor}nodes{${TEXT_FIELDS}}}}}`,
      '--jq', '.data.repository.issues.nodes[]',
    ]);
    return jsonLines(out).map((raw) => toTicketText(raw as Record<string, unknown>));
  }

  async ticketText(number: number): Promise<TicketText | undefined> {
    let out: string;
    try {
      out = await runGh([
        'api', 'graphql', ...this.slugArgs(), '-F', `number=${number}`,
        '-f', `query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){${TEXT_FIELDS}}}}`,
        '--jq', '.data.repository.issue',
      ]);
    } catch (err) {
      if (/Could not resolve to an Issue with the number/.test(err instanceof Error ? err.message : String(err))) return undefined;
      throw err;
    }
    const raw = JSON.parse(out) as Record<string, unknown> | null;
    if (!raw) throw new Error(`GitHub answered without issue #${number}.`);
    return toTicketText(raw);
  }

  private slugArgs(): string[] {
    const [owner, name] = this.repo.split('/', 2);
    return ['-f', `owner=${owner}`, '-f', `name=${name}`];
  }

  async issueState(number: number): Promise<'OPEN' | 'CLOSED' | 'UNKNOWN'> {
    const found = await this.issue(number);
    if (!found) return 'UNKNOWN';
    return found.state.toUpperCase() === 'CLOSED' ? 'CLOSED' : found.state.toUpperCase() === 'OPEN' ? 'OPEN' : 'UNKNOWN';
  }

  async openedByCollaborator(number: number): Promise<boolean> {
    const out = await runGh(['api', `repos/${this.repo}/issues/${number}`, '--jq', '.author_association']);
    return isCollaborator(out);
  }

  async comments(number: number): Promise<Comment[]> {
    // GraphQL, because REST names only a comment's first author and never who edited it. One call a page of 100.
    const page = `comments(first:100,after:$endCursor){pageInfo{hasNextPage endCursor}nodes{databaseId body createdAt authorAssociation ${WRITER_FIELDS}}}`;
    const out = await this.read([
      'api', 'graphql', '--paginate', ...this.slugArgs(), '-F', `number=${number}`,
      '-f', `query=query($owner:String!,$name:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){... on Issue{${page}}... on PullRequest{${page}}}}}`,
      '--jq', '.data.repository.issueOrPullRequest.comments.nodes[]',
    ]);
    return jsonLines(out).map((c) => {
      const r = c as Record<string, unknown>;
      return {
        id: Number(r['databaseId']), body: String(r['body'] ?? ''), createdAt: String(r['createdAt'] ?? ''), author: '', ...writers(r),
        ...(typeof r['lastEditedAt'] === 'string' ? { editedAt: r['lastEditedAt'] } : {}),
        trusted: isCollaborator(String(r['authorAssociation'] ?? '')),
      };
    });
  }

  async labelActor(number: number, label: string): Promise<string | undefined> {
    const out = await runGh([
      'api', `repos/${this.repo}/issues/${number}/events`, '--paginate',
      '--jq', `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | {actor: .actor.login}`,
    ]);
    const actor = (jsonLines(out).at(-1) as { actor?: unknown } | undefined)?.actor;
    return typeof actor === 'string' && actor !== '' ? actor : undefined;
  }

  async pullReviews(number: number): Promise<PullReview[]> {
    const out = await runGh([
      'api', `repos/${this.repo}/pulls/${number}/reviews`, '--paginate',
      '--jq', '.[] | {author: .user.login, commitId: .commit_id, submittedAt: .submitted_at}',
    ]);
    return jsonLines(out).map((r) => {
      const v = r as Record<string, unknown>;
      return {
        author: String(v['author'] ?? ''), commitId: String(v['commitId'] ?? ''),
        ...(typeof v['submittedAt'] === 'string' ? { submittedAt: v['submittedAt'] } : {}),
      };
    });
  }

  async viewerLogin(): Promise<LoopAccount> {
    const login = (await runGh(['api', 'user', '--jq', '.login'])).trim();
    if (login === '') throw new Error('GitHub named no login for the account the loop writes as');
    return loopAccountNamed(login);
  }

  async reviewThreads(number: number): Promise<ReviewThread[]> {
    const [owner, name] = this.repo.split('/', 2);
    if (!owner || !name) throw new Error(`Repository slug "${this.repo}" is not owner/name, so review threads cannot be read.`);
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage}nodes{isResolved comments(first:100){pageInfo{hasNextPage}nodes{body ${WRITER_FIELDS} commit{oid}}}}}}}}`;
    const raw = JSON.parse(await runGh([
      'api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
    ])) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              pageInfo?: { hasNextPage?: boolean };
              nodes?: Array<{
                isResolved?: boolean;
                comments?: {
                  pageInfo?: { hasNextPage?: boolean };
                  nodes?: Array<{ body?: string; commit?: { oid?: string } | null } & Record<string, unknown>>;
                };
              }>;
            };
          };
        };
      };
    };
    const connection = raw.data?.repository?.pullRequest?.reviewThreads;
    if (!connection) throw new Error(`GitHub returned no review-thread connection for PR #${number}.`);
    if (connection.pageInfo?.hasNextPage || connection.nodes?.some((thread) => thread.comments?.pageInfo?.hasNextPage)) {
      throw new Error(`PR #${number} has more than 100 review threads or comments; refusing to undercount active findings.`);
    }
    return (connection.nodes ?? []).map((thread) => ({
      resolved: thread.isResolved === true,
      comments: (thread.comments?.nodes ?? []).map((comment) => ({
        body: comment.body ?? '',
        ...writers(comment),
        ...(comment.commit?.oid ? { commitId: comment.commit.oid } : {}),
      })),
    }));
  }

  async pull(number: number): Promise<PullRequest> {
    return toPull(JSON.parse(await runGh(['pr', 'view', String(number), '--repo', this.repo, '--json', PULL_FIELDS])) as Record<string, unknown>);
  }

  async listOpenPulls(): Promise<PullRequest[]> {
    const raw = JSON.parse(await this.read([
      'pr', 'list', '--repo', this.repo, '--state', 'open', '--limit', '200', '--json', PULL_FIELDS,
    ])) as Array<Record<string, unknown>>;
    return raw.map(toPull);
  }

  /** `--head` matches the branch name in any fork too, so forks are dropped here, and a full page may hide the one asked about. */
  private async fromOwnHead(head: string, filters: string[]): Promise<PullRequest[]> {
    const LIMIT = 1000;
    const raw = JSON.parse(await this.read([
      'pr', 'list', '--repo', this.repo, '--head', head, ...filters, '--limit', String(LIMIT), '--json', PULL_FIELDS,
    ])) as Array<Record<string, unknown>>;
    if (raw.length >= LIMIT) throw new Error(`Read ${raw.length} pull requests from branches named ${head}, the --limit; this repository's own may be invisible.`);
    return raw.map(toPull).filter((p) => p.sameRepo);
  }

  pullsFromHead(branch: string): Promise<PullRequest[]> {
    return this.fromOwnHead(branch, ['--state', 'all']);
  }

  async mergedPulls(base: string, head?: string, since?: string): Promise<PullRequest[]> {
    const LIMIT = 2000;
    const raw = JSON.parse(await runGh([
      'pr', 'list', '--repo', this.repo, '--base', base, ...(head ? ['--head', head] : []),
      ...(since ? ['--search', `merged:>=${since.slice(0, 10)}`] : []),
      '--state', 'merged', '--limit', String(LIMIT), '--json', PULL_FIELDS,
    ])) as Array<Record<string, unknown>>;
    // `gh` truncates at the limit without saying so, and a merged pull request the
    // loop cannot see would put its ticket back into the work queues.
    if (raw.length >= LIMIT) throw new Error(`Read ${raw.length} merged pull requests into ${base}, the --limit; some are invisible. Narrow the window or paginate.`);
    return raw.map(toPull).filter((p) => !head || p.sameRepo);
  }

  openPulls(base: string, head: string): Promise<PullRequest[]> {
    return this.fromOwnHead(head, ['--base', base, '--state', 'open']);
  }

  async pullCommits(number: number): Promise<PullCommit[]> {
    const raw = JSON.parse(await runGh(['pr', 'view', String(number), '--repo', this.repo, '--json', 'commits'])) as {
      commits?: Array<{ oid?: string; messageHeadline?: string; messageBody?: string; committedDate?: string }>;
    };
    return (raw.commits ?? []).map((c) => ({
      oid: c.oid ?? '', message: `${c.messageHeadline ?? ''}\n\n${c.messageBody ?? ''}`,
      ...(c.committedDate ? { committedDate: c.committedDate } : {}),
    }));
  }

  async replacedPullHeads(number: number): Promise<string[]> {
    const [owner, name] = this.repo.split('/', 2);
    if (!owner || !name) throw new Error(`Repository slug "${this.repo}" is not owner/name, so force-push history cannot be read.`);
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(first:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){pageInfo{hasNextPage}nodes{... on HeadRefForcePushedEvent{beforeCommit{oid}}}}}}}`;
    const raw = JSON.parse(await runGh([
      'api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
    ])) as {
      data?: { repository?: { pullRequest?: { timelineItems?: {
        pageInfo?: { hasNextPage?: boolean };
        nodes?: Array<{ beforeCommit?: { oid?: string } | null } | null>;
      } } } };
    };
    const connection = raw.data?.repository?.pullRequest?.timelineItems;
    if (!connection) throw new Error(`GitHub returned no force-push history for PR #${number}.`);
    if (connection.pageInfo?.hasNextPage) throw new Error(`PR #${number} has more than 100 force-pushes; refusing to read a partial history.`);
    return (connection.nodes ?? []).map((event) => {
      const oid = event?.beforeCommit?.oid;
      if (!oid) throw new Error(`A force-push on PR #${number} no longer names the head it replaced.`);
      return oid;
    });
  }

  async commitsAbove(base: string, head: string): Promise<string[]> {
    const out = await runGh(['api', `repos/${this.repo}/compare/${encodeURIComponent(base)}...${head}`, '--paginate', '--jq', '.commits[].sha']);
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  }

  async branchHead(branch: string): Promise<string> {
    return (await this.read(['api', `repos/${this.repo}/commits/${branch}`, '--jq', '.sha'])).trim();
  }


  async runsForCommit(branch: string, sha: string): Promise<Array<WorkflowRun & { workflow: string }>> {
    const query = `branch=${encodeURIComponent(branch)}&head_sha=${encodeURIComponent(sha)}&per_page=100`;
    const out = await runGh([
      'api', `repos/${this.repo}/actions/runs?${query}`, '--paginate', '--jq',
      '{total_count, runs: [.workflow_runs[] | {id, status, conclusion, headSha: .head_sha, workflow: .name, runAttempt: .run_attempt, attemptStartedAt: .run_started_at}]}',
    ]);
    const pages = jsonLines(out) as Array<{ total_count: number; runs: Array<WorkflowRun & { workflow: string }> }>;
    if (pages.length === 0) throw new Error('Workflow history is unavailable: GitHub returned no page.');
    const total = pages[0]?.total_count;
    if (!Number.isSafeInteger(total) || total! < 0 || pages.some((p) => p.total_count !== total || !Array.isArray(p.runs))) {
      throw new Error(`Workflow history for ${branch} at ${sha} has an invalid or inconsistent page count.`);
    }
    const runs = [...new Map(pages.flatMap((p) => p.runs).map((r) => [r.id, r])).values()];
    // GitHub bounds filtered history too. A paginated read must account for its
    // reported total, rather than turn an invisible run into a confirmed absence.
    if (runs.length !== total) throw new Error(`Workflow history is incomplete: read ${runs.length} of ${total} runs for ${branch} at ${sha}.`);
    if (runs.some((r) => !Number.isSafeInteger(r.id) || r.headSha !== sha || !Number.isSafeInteger(r.runAttempt)
      || r.runAttempt! < 1 || !r.attemptStartedAt || !Number.isFinite(Date.parse(r.attemptStartedAt)))) {
      throw new Error(`Workflow history for ${branch} at ${sha} has an invalid run identity; deployment is not confirmed.`);
    }
    return runs.sort((a, b) => Date.parse(b.attemptStartedAt!) - Date.parse(a.attemptStartedAt!) || b.id - a.id || b.runAttempt! - a.runAttempt!);
  }

  async runJobs(runId: number): Promise<Array<{ name: string; conclusion: string | null }>> {
    const out = await runGh(['api', `repos/${this.repo}/actions/runs/${runId}/jobs`, '--paginate', '--jq', '.jobs[] | {name, conclusion}']);
    return jsonLines(out) as Array<{ name: string; conclusion: string | null }>;
  }

  async createComment(number: number, body: LoopComment, how?: WriteOptions): Promise<number> {
    const out = await this.write(`a comment on #${number}`, ['api', '-X', 'POST', `repos/${this.repo}/issues/${number}/comments`, '--input', '-', '--jq', '.id'],
      JSON.stringify({ body: publishable(body) }), how);
    return Number(out.trim());
  }

  async updateComment(id: number, body: LoopComment, how?: WriteOptions): Promise<void> {
    await this.write(`the edit of comment ${id}`, ['api', '-X', 'PATCH', `repos/${this.repo}/issues/comments/${id}`, '--input', '-', '--jq', '.id'], JSON.stringify({ body: publishable(body) }), how);
  }

  async deleteComment(id: number): Promise<void> {
    await this.write(`the deletion of comment ${id}`, ['api', '-X', 'DELETE', `repos/${this.repo}/issues/comments/${id}`]);
  }

  async createIssue(input: { title: string; body: LoopComment; labels: string[] }): Promise<number> {
    const out = await this.write(`the issue "${publishable(input.title)}"`, ['api', '-X', 'POST', `repos/${this.repo}/issues`, '--input', '-', '--jq', '.number'],
      JSON.stringify({ ...input, title: publishable(input.title), body: publishable(input.body) }));
    return Number(out.trim());
  }

  async updateIssueBody(number: number, body: LoopComment): Promise<void> {
    await this.write(`the body of #${number}`, ['api', '-X', 'PATCH', `repos/${this.repo}/issues/${number}`, '--input', '-', '--jq', '.number'], JSON.stringify({ body: publishable(body) }));
  }

  async createPull(input: { base: string; head: string; title: string; body: string }, how?: WriteOptions): Promise<number> {
    const out = await this.write(`the pull request from ${input.head}`, ['api', '-X', 'POST', `repos/${this.repo}/pulls`, '--input', '-', '--jq', '.number'],
      JSON.stringify({ ...input, title: publishable(input.title), body: publishable(input.body) }), how);
    return Number(out.trim());
  }

  async updatePullBody(number: number, body: string, how?: WriteOptions): Promise<void> {
    await this.write(`the description of PR #${number}`, ['api', '-X', 'PATCH', `repos/${this.repo}/pulls/${number}`, '--input', '-', '--jq', '.number'], JSON.stringify({ body: publishable(body) }), how);
  }

  /** GitHub, not the caller, says which kind a number is: each kind has its own rules for the same label. */
  private async confirmSubject(on: LabelSubject): Promise<void> {
    const isPull = (await runGh(['api', `repos/${this.repo}/issues/${on.number}`, '--jq', 'has("pull_request")'])).trim();
    if (isPull !== 'true' && isPull !== 'false') throw new Error(`GitHub did not say whether #${on.number} is a pull request.`);
    assertSubject(on, isPull === 'true');
  }

  async addLabel(on: LabelSubject, label: string): Promise<void> {
    assertApplicable(label, on.kind);
    await this.confirmSubject(on);
    // A ticket's label, a grant above all, answers for the ticket as just read; a pull request's status is written anew each pass.
    const how = on.kind === 'ticket' ? AT_ONCE : EVERY_PASS;
    const apply = (): Promise<string> => this.write(
      `label ${label} on #${on.number}`,
      ['api', '-X', 'POST', `repos/${this.repo}/issues/${on.number}/labels`, '--input', '-'],
      JSON.stringify({ labels: [label] }),
      how,
    );
    try {
      await apply();
    } catch (e) {
      // A repository that has never seen this label answers 422. The loop owns
      // every label it applies, so it can make the missing one and carry on
      // rather than needing a person to prepare each repository by hand.
      // Matched on 422 alone: a 404 here means the pull request is gone, which
      // is a real failure and not something creating a label would mend.
      if (!/\b422\b/.test(String(e))) throw e;
      await this.createLabel(label, how);
      await apply();
    }
  }

  private async createLabel(label: string, how: WriteOptions): Promise<void> {
    const { color, description } = labelDefinition(label);
    try {
      await this.write(`the new label ${label}`, ['api', '-X', 'POST', `repos/${this.repo}/labels`, '--input', '-'],
        JSON.stringify({ name: label, color, description }), how);
    } catch (e) {
      // Two passes can reach a missing label together; whichever loses the race
      // wanted it to exist, and it does.
      if (!/already_exists|already exists/i.test(String(e))) throw e;
    }
  }

  async removeLabel(on: LabelSubject, label: string): Promise<void> {
    assertRemovable(label, on.kind);
    await this.confirmSubject(on);
    try {
      // An operator's label taken back late could take back what they asked for since.
      await this.write(`the removal of label ${label} from #${on.number}`, ['api', '-X', 'DELETE', `repos/${this.repo}/issues/${on.number}/labels/${encodeURIComponent(label)}`],
        undefined, { retry: (STATUS_LABELS as readonly string[]).includes(label) });
    } catch (e) {
      // GitHub says exactly this when the label is not on the item: the caller
      // asked for it gone and it is gone. A bare 404 is not enough to go on —
      // a deleted pull request answers 404 too, and that is a real failure.
      if (!/Label does not exist/i.test(String(e))) throw e;
    }
  }

  async mergePull(number: number, expectedHead: string, bases: { into: string; never: string }): Promise<void> {
    // Read from GitHub, not taken from the caller: whatever the stage believed,
    // a pull request into the release branch, or from a fork, is never merged from here.
    const live = JSON.parse(await runGh(['pr', 'view', String(number), '--repo', this.repo, '--json', 'baseRefName,isCrossRepository'])) as { baseRefName?: string; isCrossRepository?: boolean };
    const base = live.baseRefName ?? '';
    if (live.isCrossRepository !== false) throw new Error(`Refusing to merge PR #${number}: its branch is in a fork, or GitHub did not say, and only a person merges those.`);
    if (base === bases.never) throw new Error(`Refusing to merge PR #${number}: its base is ${base}, the release branch, which only a person merges into.`);
    if (base !== bases.into) throw new Error(`Refusing to merge PR #${number}: its base is ${base}, not ${bases.into}.`);
    // `--match-head-commit` makes GitHub refuse if anything was pushed after the
    // loop read the head its conditions were checked against. It covers nothing else they
    // were checked against, so a merge GitHub turns away is never tried again from here.
    await runGh(['pr', 'merge', String(number), '--repo', this.repo, '--merge', '--match-head-commit', expectedHead]);
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    await runGh(['api', '-X', 'POST', `repos/${this.repo}/issues/${number}/labels`, '--input', '-', '--jq', 'length'], JSON.stringify({ labels }));
  }

  async removeOperatorLabel(number: number, label: string): Promise<void> {
    await runGh(['api', '-X', 'DELETE', `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(label)}`, '--jq', 'length']);
  }

  async closeIssue(number: number, reason: 'completed' | 'not planned' = 'completed'): Promise<void> {
    await runGh(['api', '-X', 'PATCH', `repos/${this.repo}/issues/${number}`, '--input', '-', '--jq', '.state'],
      JSON.stringify({ state: 'closed', state_reason: reason === 'completed' ? 'completed' : 'not_planned' }));
  }

  async removeAssignees(number: number, logins: string[]): Promise<void> {
    await runGh(['api', '-X', 'DELETE', `repos/${this.repo}/issues/${number}/assignees`, '--input', '-', '--jq', '.number'], JSON.stringify({ assignees: logins }));
  }
}

/**
 * A store that reads through to a real one and refuses every write.
 *
 * What a dry run is handed. A stage that tried to write in a dry run fails loudly
 * rather than writing, so "writes nothing" is enforced, not merely intended.
 */
export class ReadOnlyStore implements Store {
  constructor(private readonly inner: StoreReader) {}
  get repo(): string { return this.inner.repo; }
  listOpenIssues(): Promise<Issue[]> { return this.inner.listOpenIssues(); }
  issue(n: number): Promise<Issue | undefined> { return this.inner.issue(n); }
  grantedTickets(): Promise<TicketText[]> { return this.inner.grantedTickets(); }
  ticketText(n: number): Promise<TicketText | undefined> { return this.inner.ticketText(n); }
  issueState(n: number): Promise<'OPEN' | 'CLOSED' | 'UNKNOWN'> { return this.inner.issueState(n); }
  comments(n: number): Promise<Comment[]> { return this.inner.comments(n); }
  openedByCollaborator(n: number): Promise<boolean> { return this.inner.openedByCollaborator(n); }
  labelActor(n: number, label: string): Promise<string | undefined> { return this.inner.labelActor(n, label); }
  reviewThreads(n: number): Promise<ReviewThread[]> { return this.inner.reviewThreads(n); }
  pullReviews(n: number): Promise<PullReview[]> { return this.inner.pullReviews(n); }
  viewerLogin(): Promise<LoopAccount> { return this.inner.viewerLogin(); }
  listOpenPulls(): Promise<PullRequest[]> { return this.inner.listOpenPulls(); }
  pull(n: number): Promise<PullRequest> { return this.inner.pull(n); }
  pullsFromHead(b: string): Promise<PullRequest[]> { return this.inner.pullsFromHead(b); }
  mergedPulls(base: string, head?: string, since?: string): Promise<PullRequest[]> { return this.inner.mergedPulls(base, head, since); }
  openPulls(base: string, head: string): Promise<PullRequest[]> { return this.inner.openPulls(base, head); }
  pullCommits(n: number): Promise<PullCommit[]> { return this.inner.pullCommits(n); }
  replacedPullHeads(n: number): Promise<string[]> { return this.inner.replacedPullHeads(n); }
  commitsAbove(base: string, head: string): Promise<string[]> { return this.inner.commitsAbove(base, head); }
  branchHead(b: string): Promise<string> { return this.inner.branchHead(b); }
  runsForCommit(b: string, sha: string): Promise<Array<WorkflowRun & { workflow: string }>> { return this.inner.runsForCommit(b, sha); }
  runJobs(id: number): Promise<Array<{ name: string; conclusion: string | null }>> { return this.inner.runJobs(id); }
  private refuse(what: string): Promise<never> {
    return Promise.reject(new Error(`A dry run may not ${what}.`));
  }
  createComment(): Promise<number> { return this.refuse('create a comment'); }
  updateComment(): Promise<void> { return this.refuse('update a comment'); }
  deleteComment(): Promise<void> { return this.refuse('delete a comment'); }
  createIssue(): Promise<number> { return this.refuse('open an issue'); }
  updateIssueBody(): Promise<void> { return this.refuse('edit an issue'); }
  createPull(): Promise<number> { return this.refuse('open a pull request'); }
  updatePullBody(): Promise<void> { return this.refuse('edit a pull request'); }
  mergePull(): Promise<void> { return this.refuse('merge'); }
  addLabels(): Promise<void> { return this.refuse('add a label'); }
  removeOperatorLabel(): Promise<void> { return this.refuse('remove an operator label'); }
  addLabel(): Promise<void> { return this.refuse('apply a label'); }
  removeLabel(): Promise<void> { return this.refuse('remove a label'); }
  closeIssue(): Promise<void> { return this.refuse('close an issue'); }
  removeAssignees(): Promise<void> { return this.refuse('unassign anyone'); }
}
