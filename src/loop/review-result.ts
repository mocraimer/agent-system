import { randomBytes } from 'node:crypto';

/**
 * The line a review run ends its reply with, and how the loop reads it back.
 *
 * A review run posts its review on GitHub through `/review-pr`; this line is the only part of its
 * answer the loop records, as the head it reviewed and the number of findings that block. Two things
 * went wrong with a strict last-line rule: a run told to write the line to a file it had no tool to
 * write answered in its reply instead, and wrapped the line in a code fence, put it in a sentence or
 * added prose after it, so a finished review was lost. And a line is only text: one the pull
 * request's author typed into its description, and the run quoted back, reads the same as the run's
 * own.
 *
 * So each run gets a token nobody else sees. The loop stores it on the run record when it dispatches
 * the run, puts it in the prompt, and accepts only the last line carrying the stored token, from
 * anywhere in the reply. It never reads a token back out of a prompt, which also holds text the pull
 * request's author wrote. A run with no stored token, one made before tokens, is read on its lines alone.
 */

export interface ReviewResult {
  head: string;
  findings: number;
}

const LINE = /REVIEW_RESULT[ \t]+head=([0-9a-f]{7,64})[ \t]+findings=(\d+)(?:[ \t]+run=([0-9a-f]{8,64}))?(?![\w=])/gi;

/** A fresh token for one review run's prompt. */
export const newResultToken = (): string => randomBytes(8).toString('hex');

/** The line a review prompt asks for, with `<N>` where the run writes its count. */
export const reviewResultLine = (head: string, token: string): string => `REVIEW_RESULT head=${head} findings=<N> run=${token}`;

/**
 * The result a review reply reports: its last line carrying `token`, or, for a run given none, its
 * last result line of any kind. Undefined when there is no such line.
 */
export function parseReviewResult(reply: string, token?: string): ReviewResult | undefined {
  const lines = [...reply.matchAll(LINE)]
    .filter((m) => (token === undefined ? true : m[3]?.toLowerCase() === token.toLowerCase()));
  const last = lines.at(-1);
  if (!last) return undefined;
  const findings = Number(last[2]);
  if (!Number.isSafeInteger(findings)) return undefined;
  return { head: last[1]!.toLowerCase(), findings };
}
