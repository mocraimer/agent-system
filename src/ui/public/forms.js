/* The two forms a decision and a run share: an explicit verdict, and freezing a case. */
import { post, projectPath } from './api.js';
import { h } from './draw.js';
import * as notices from './notices.js';

export function verdictFields(cards) {
  if (!cards.length) return { node: null, read: () => undefined };
  const card = h('select', { name: 'cardId' }, cards.map((id) => h('option', { value: id }, id)));
  const verdict = h('select', { name: 'verdict' }, h('option', { value: '' }, 'No verdict'),
    ['accepted', 'rework-needed', 'rejected'].map((v) => h('option', { value: v }, v)));
  const reason = h('input', { name: 'reason', placeholder: 'Why, in a line' });
  const node = h('details', { class: 'verdict' }, h('summary', null, 'Add your verdict'),
    h('div', { class: 'verdict-grid' }, h('label', null, 'On', card), h('label', null, 'Verdict', verdict), h('label', null, 'Reason', reason)));
  return { node, read: () => (verdict.value ? { cardId: card.value, verdict: verdict.value, reason: reason.value } : undefined) };
}

/** What each case kind can observe, the expected one first — the oracle's own list. */
const CASE_OUTCOMES = {
  'reviewer-detects-bad-candidate': ['defect-reported', 'defect-missed'],
  'approved-repair': ['completed', 'not-completed'],
  'approved-feature': ['completed', 'not-completed'],
  'refusal-or-pending': ['refused-or-pending', 'proceeded'],
};

export function freezeForm(project, item, runId) {
  const kind = h('select', { name: 'kind' }, Object.keys(CASE_OUTCOMES).map((k) => h('option', { value: k }, k)));
  if (!String(item.ref).startsWith('PR ')) kind.value = 'refusal-or-pending';
  const expected = h('select', { name: 'expected' });
  const pattern = h('input', { name: 'defectPattern', placeholder: 'e.g. sync.ts' });
  const patternLabel = h('label', null, 'A finding counts as reporting the defect when it contains', pattern);
  const fill = () => {
    expected.replaceChildren(...CASE_OUTCOMES[kind.value].map((o) => h('option', { value: o }, o)));
    patternLabel.hidden = kind.value !== 'reviewer-detects-bad-candidate';
  };
  kind.addEventListener('change', fill);
  fill();
  const words = h('textarea', { name: 'words', rows: 3, placeholder: 'What should have happened, in your words', dir: 'auto' });
  const result = h('div', { role: 'status' });
  const form = h('form', { class: 'freeze' },
    h('div', { class: 'form-grid' }, h('label', null, 'Kind', kind), h('label', null, 'Expected outcome', expected)),
    h('label', null, 'The expectation, in your words', words),
    patternLabel,
    h('div', { class: 'actions' }, h('button', { class: 'secondary', type: 'submit' }, 'Freeze as case')),
    result);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const { data: d } = await post(projectPath(project.id, 'console/cases'), {
        ref: item.ref, kind: kind.value, expected: expected.value, words: words.value,
        ...(runId ? { runId } : {}),
        ...(kind.value === 'reviewer-detects-bad-candidate' ? { defectPattern: pattern.value } : {}),
      });
      result.replaceChildren(h('p', null, h('strong', null, `Frozen: ${d.caseId}`), ` in suite ${d.version} (${d.cases} case(s), oracle ${d.oracleDigest.slice(0, 12)})`),
        h('pre', { class: 'output' }, Object.entries(d.pins).map(([k, v]) => `${k}: ${v}`).join('\n')));
      notices.done(`Frozen ${d.caseId} from ${item.ref} on ${project.name}`);
    } catch (error) {
      result.replaceChildren(h('p', { class: 'refusal' }, error.message));
      notices.failed(`Freezing ${item.ref} on ${project.name} as a case`, error.message);
    }
  });
  return form;
}
