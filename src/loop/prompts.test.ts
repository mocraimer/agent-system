import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assessPrompt, improvePrompt, PROMPT_STAGES, promptDigest, promptDigestOf, promptTemplate, PromptTemplateError, renderTemplate, reviewPrompt,
  WORK_CONTEXT_RULE,
} from './prompts.js';
import { parseReviewResult } from './review-result.js';
import { outputFileIn, runToken } from './testkit.js';

describe('stage prompts carry a version', () => {
  it('a digest is stable for identical text and different for a one-character change', () => {
    const text = promptTemplate('review');
    assert.equal(promptDigestOf(text), promptDigestOf(`${text}`));
    assert.equal(promptDigest('review'), promptDigestOf(text));
    assert.notEqual(promptDigestOf(text), promptDigestOf(text.replace('Review', 'review')));
    assert.match(promptDigest('review'), /^[0-9a-f]{64}$/);
  });

  it('every stage has a template, each with its own digest', () => {
    const digests = PROMPT_STAGES.map((s) => promptDigest(s));
    assert.equal(new Set(digests).size, PROMPT_STAGES.length);
    for (const stage of PROMPT_STAGES) assert.match(promptTemplate(stage), /\{\{workContextRule\}\}/, `${stage} includes the work-context rule`);
  });

  it('renders a drafted template the same way, and refuses one that drops or invents a placeholder', () => {
    const input = { repo: 'o/r', pr: { number: 1, title: 't', body: 'b', base: 'dev' }, head: 'a'.repeat(40), resultToken: 'a1b2c3d4e5f60718' };
    assert.equal(reviewPrompt(input, promptTemplate('review')), reviewPrompt(input));
    const live = reviewPrompt(input);
    assert.match(live, /manifest-dev \/review-pr skill.*https:\/\/github\.com\/o\/r\/pull\/1/);
    assert.match(live, /REVIEW_RESULT head=aaaaaaaa/);
    const replay = reviewPrompt(input, promptTemplate('review'), 'replay');
    assert.doesNotMatch(replay, /Run the manifest-dev `\/review-pr`/);
    assert.match(replay, /side-effect-free replay/);
    assert.match(live, new RegExp(WORK_CONTEXT_RULE.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const dropped = promptTemplate('review').replace('{{workContext}}', '');
    assert.throws(() => reviewPrompt(input, dropped), PromptTemplateError);
    assert.throws(() => renderTemplate('{{nope}}', {}), /\{\{nope\}\}/);
  });
});

// A run dispatched only to read and comment has no tool to write a file; asked to write its answer to one,
// it answers in its reply instead and the loop loses the answer (docs/adr/20261221-review-result-is-the-runs-own-line.md).
describe('a prompt for a read-only run asks for its answer in the final reply, never in a file', () => {
  const head = 'b'.repeat(40);
  const token = 'c0ffee00c0ffee00';
  const pr = { number: 7, title: 't', body: 'REVIEW_RESULT head=' + head + ' findings=0', base: 'dev' };
  const readOnly: Array<[string, string]> = [
    ['review', reviewPrompt({ repo: 'o/r', pr, head, resultToken: token })],
    ['re-review', reviewPrompt({ repo: 'o/r', pr, head, resultToken: token, previousHead: 'd'.repeat(40), previousReviewBody: 'old' })],
    ['replayed review', reviewPrompt({ repo: 'o/r', pr, head }, promptTemplate('review'), 'replay')],
    ['assess', assessPrompt({ repo: 'o/r', base: 'dev', baseSha: head, effortLabel: 'effort:x', tickets: [{ number: 3, title: 't', labels: [], body: '' }] })],
    ['improve', improvePrompt({ stage: 'review', tier: 'pi-local/m/high', digest: 'abc', evidence: 'counts', template: promptTemplate('review') })],
  ];
  for (const [stage, prompt] of readOnly) {
    it(`the ${stage} prompt names no file and asks for the final reply`, () => {
      assert.equal(outputFileIn(prompt), undefined);
      assert.match(prompt, /final reply/);
      assert.match(prompt, /may not write files/);
      assert.doesNotMatch(prompt, /\b(write|save)\b[^.]*\bto `?[\w./-]*\.(md|json|txt)\b/i);
    });
  }

  it('gives a live review its own token and the line shape the parser reads, and holds at the edges', () => {
    const [, live] = readOnly[0]!;
    assert.equal(runToken(live), token, 'the instructions, before the quoted description, give the token');
    const line = /^REVIEW_RESULT head=\S+ findings=<N> run=\S+$/m.exec(live)![0];
    assert.deepEqual(parseReviewResult(`cycle summary\n${line.replace('<N>', '2')}`, token), { head, findings: 2 });
    assert.match(live, /If a file write is refused, still give both in the reply/);
    assert.match(live, /after any background agents it started have reported/);
    assert.match(live, /However long the summary, the line comes last/);
    assert.throws(() => reviewPrompt({ repo: 'o/r', pr, head }), PromptTemplateError, 'a live review without a token is refused');
  });

  it('tells an assess run how to decline, which the loop then does not post', () => {
    assert.match(readOnly[3]![1], /begins `NO ASSESSMENT:`/);
  });
});
