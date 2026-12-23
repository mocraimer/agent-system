/*
 * The coordinator's own controls, grouped by what the operator wants to do:
 * start work, give or take permission, keep it within limits, look up records.
 * Each opens with a picture of where things stand; raw answers are behind
 * "Show raw".
 */
/* global window */
import { api, operator, post, projectPath } from './api.js';
import { age, clamp, h, keep } from './draw.js';
import { fileList, toggleFile } from './files.js';
import { drawGauges } from './gauges.js';
import * as notices from './notices.js';

const SECTIONS = [['start', 'Start work'], ['permissions', 'Permissions'], ['limits', 'Limits and safety'], ['records', 'Records']];
/** What each section reads. Each read stands alone, so one that fails does not blank the rest. */
const READS = {
  start: { jobs: '/api/jobs', operations: '/api/operations' },
  permissions: { authority: '/api/authority' },
  limits: { readiness: '/api/runtimes/readiness', usage: '/api/runtimes/usage', ledger: '/api/ledger', versions: '/api/versions', evidence: '/api/evidence' },
  records: { overview: '/api/overview' },
};
const ACTIONS = ['author-changes', 'open-pr', 'review', 'run-verification', 'deploy-dev'];
const OUTCOMES = {
  completed: 'Completed', refused: 'Refused', 'awaiting-approval': 'Awaiting approval', 'ready-to-dispatch': 'Authorized, ready to dispatch',
  'quota-waiting': 'Waiting on subscription allowance', 'attempts-exhausted': 'Attempt limit reached', 'unsupported-settings': 'Unsupported model or effort',
  'setup-blocked': 'Setup incomplete', 'remote-uncertain': 'Remote state uncertain', 'native-unavailable': 'Native runner unavailable',
  'checks-failed': 'No confirmed success', running: 'Running', ready: 'Ready', active: 'Active', revoked: 'Revoked', open: 'Open', settled: 'Settled', abandoned: 'Abandoned',
};

let ctx;
let section = 'start';
let data = {};
const forms = new Map();
const opened = new Set();
let filter = '';
let allItems = false;
let files;
/** The picture and the time at the last reading of the section. */
let readRevision;
let triedAt = 0;

export function start(context) { ctx = context; }

export function show(arg) {
  section = SECTIONS.some(([key]) => key === arg) ? arg : section;
  void readAll();
}

/** Once things have moved, what is on screen is read again. Not the limits: reading them asks the providers. */
export function polled() {
  if (section !== 'limits' && readRevision !== ctx.picture()?.revision && Date.now() - triedAt > 30_000) void readAll();
}

async function read(name, path) {
  const entry = (data[name] ||= {});
  entry.loading = true;
  try {
    entry.value = await api(path);
    entry.error = undefined;
    entry.at = ctx.now();
  } catch (error) {
    entry.error = error.message;
  }
  entry.loading = false;
  ctx.render();
}

function readAll() {
  readRevision = ctx.picture()?.revision;
  triedAt = Date.now();
  const reads = Object.entries(READS[section]).map(([name, path]) => read(name, path));
  if (section === 'records') {
    for (const project of ctx.picture().projects) {
      reads.push(read(`view:${project.id}`, projectPath(project.id, 'console/view')), read(`steer:${project.id}`, projectPath(project.id, 'console/steer')));
    }
  }
  ctx.render();
  return Promise.all(reads);
}

/* ---------------------------------------------------------------- small parts */

const list = (value) => value.split(',').map((entry) => entry.trim()).filter(Boolean);
const raw = (value, key = 'raw') => h('details', { class: 'raw', 'data-key': key }, h('summary', null, 'Show raw'), h('pre', { class: 'output', tabindex: 0 }, JSON.stringify(value, null, 2)));
const mark = (kind, word) => h('span', { class: `mark ${kind}` }, h('i', { 'aria-hidden': 'true' }), word);
const kindOf = (word) => (['completed', 'ready', 'active', 'settled', 'passed'].includes(word) ? 'good'
  : ['refused', 'checks-failed', 'setup-blocked', 'revoked', 'failed', 'abandoned'].includes(word) ? 'bad' : word === 'running' ? 'run' : 'wait');
const state = (word) => mark(kindOf(word), OUTCOMES[word] || word);
const nothing = (words) => h('p', { class: 'dim', 'data-key': 'nothing' }, words);
const when = (iso) => (iso ? `${age(ctx.now() - Date.parse(iso))} ago` : 'time not recorded');

const block = (key, title, ...children) => h('section', { class: 'block', 'data-key': key, 'aria-label': title }, h('h2', null, title), ...children);

/** Above what was read before a read that failed: why it failed, and how old what is shown is. */
function stale(names) {
  const failed = names.map((name) => data[name]).find((entry) => entry?.error && entry.value);
  return failed ? h('p', { class: 'refusal', role: 'alert', 'data-key': 'stale' }, `Could not be read again: ${failed.error}. What is shown was read ${age(ctx.now() - failed.at)} ago.`) : null;
}

/** A block that waits for its reads: said so while it does, and said why if it cannot. */
function when_(names, draw) {
  const entries = names.map((name) => data[name]);
  const failed = entries.find((entry) => entry?.error);
  if (failed && !entries.every((entry) => entry?.value)) return h('p', { class: 'refusal', role: 'alert', 'data-key': 'failed' }, `Not readable: ${failed.error}`);
  if (!entries.every((entry) => entry?.value)) return h('div', { class: 'loading', 'data-key': 'loading', 'aria-label': 'Reading' }, h('i'), h('i'));
  return [stale(names), draw(...entries.map((entry) => entry.value))];
}

/** `below` is what was asked of a row, shown under it. */
function table(key, heads, rows) {
  return h('div', { class: 'table-scroll', 'data-key': key, tabindex: 0 }, h('table', { class: 'records' },
    h('thead', null, h('tr', null, heads.map((head) => h('th', null, head)))),
    h('tbody', null, rows.flatMap((row) => [
      h('tr', { 'data-key': row.key }, row.cells.map((cell) => h('td', null, cell))),
      row.below ? h('tr', { 'data-key': `${row.key}-below` }, h('td', { colspan: heads.length }, row.below)) : null,
    ]))));
}

/* ---------------------------------------------------------------- forms */

/**
 * A form, built once and kept: what is typed in it survives every redraw.
 * `fields` are `[name, label, attributes]`; `submit` gets the values and returns what to say.
 * Numbers go to the server as typed: it refuses a blank, which `Number()` would turn into a 0.
 */
function form(id, fields, button, submit, { note, extra } = {}) {
  let node = forms.get(id);
  if (!node) {
    const inputs = {};
    const result = h('div', { role: 'status', class: 'form-result' });
    const send = h('button', { class: 'primary', type: 'submit' }, button);
    const controls = fields.map(([name, label, attributes = {}]) => {
      const { area, options, ...rest } = attributes;
      const input = options ? h('select', { name }, options.map((o) => h('option', { value: o }, o))) : h(area ? 'textarea' : 'input', { name, ...(area ? { rows: 4 } : {}), ...rest });
      inputs[name] = input;
      return h('label', { class: area ? 'wide' : '' }, label, input);
    });
    node = h('form', { class: 'op-form' }, note ? h('p', { class: 'dim' }, note) : null, h('div', { class: 'form-grid' }, controls), extra, h('div', { class: 'action-row' }, send), result);
    node.addEventListener('submit', async (event) => {
      event.preventDefault();
      send.disabled = true;
      try {
        const values = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.value]));
        const answer = await submit(values, node, result);
        if (answer) {
          result.replaceChildren(h('p', { class: 'said' }, answer.words), raw(answer.value));
          notices.done(answer.words);
        }
        void readAll();
      } catch (error) {
        result.replaceChildren(h('p', { class: 'refusal', role: 'alert' }, error.message));
        notices.failed(button, error.message);
      }
      send.disabled = false;
    });
    forms.set(id, node);
  }
  return node;
}

/** An action offered as a button that opens its form. */
function fold(id, title, build) {
  const open = opened.has(id);
  return h('div', { class: `fold${open ? ' open' : ''}`, 'data-key': id },
    h('button', { type: 'button', class: 'fold-head', 'data-do': 'fold', 'data-fold': id, 'aria-expanded': open ? 'true' : 'false' }, title),
    open ? keep('body', build()) : null);
}

/* ---------------------------------------------------------------- operations */

const operations = new Map();

function follow(operation) {
  operations.set(operation.id, operation);
  ctx.render();
  if (operation.state !== 'running') return void readAll();
  window.setTimeout(async () => {
    try {
      follow(await api(`/api/operations/${encodeURIComponent(operation.id)}`));
    } catch (error) {
      operations.set(operation.id, { ...operation, state: 'failed', error: error.message });
      notices.failed(`${operation.kind} ${operation.id}`, error.message);
      ctx.render();
    }
  }, 500);
}

function operationList(read_) {
  const known = new Map([...(read_?.operations || []).map((o) => [o.id, o]), ...operations]);
  if (!known.size) return nothing('No dispatch or recovery was started from this console.');
  return h('ul', { class: 'rows', 'data-key': 'ops' }, [...known.values()].reverse().map((op) => {
    const outcome = op.result?.outcome;
    const word = outcome?.kind || (op.state === 'running' ? 'running' : op.state === 'failed' ? 'failed' : 'completed');
    return h('li', { 'data-key': op.id },
      h('p', null, state(word), h('b', null, ` ${op.kind} `), h('span', { class: 'mono' }, op.id), op.taskId ? ` · ${op.taskId}` : ''),
      typeof op.result?.runtimeDispatched === 'boolean' ? h('p', { class: 'dim' }, `Adapter invoked: ${op.result.runtimeDispatched ? 'yes' : 'no'}`) : null,
      outcome?.summary || outcome?.nextAction || op.error ? h('p', { class: 'dim', dir: 'auto' }, outcome?.summary || outcome?.nextAction || op.error) : null,
      raw(op.result ?? op));
  }));
}

/* ---------------------------------------------------------------- start work */

function intake() {
  return form('intake', [
    ['source', 'Event source'], ['repo', 'Repository'], ['workflowName', 'Workflow name'], ['runId', 'CI run ID'],
    ['headSha', 'Head SHA'], ['branch', 'Branch'], ['conclusion', 'Conclusion'], ['title', 'Failure title'],
    ['summary', 'Failure summary'], ['workClass', 'Work class'], ['runtime', 'Runtime'], ['profile', 'Profile'],
    ['actions', 'Actions (comma-separated)'], ['obligations', 'Obligations (comma-separated)'],
  ], 'Record CI failure', async (v) => ({
    words: 'Recorded.',
    value: await post('/api/intake', {
      event: {
        source: v.source, repo: v.repo, workflowName: v.workflowName, runId: v.runId, headSha: v.headSha, branch: v.branch, conclusion: v.conclusion, title: v.title,
        ...(v.summary ? { summary: v.summary } : {}),
      },
      workClass: v.workClass, runtime: v.runtime, profile: v.profile, actions: list(v.actions), obligations: list(v.obligations),
    }),
  }));
}

function dispatch() {
  const actions = h('fieldset', { class: 'checks' }, h('legend', null, 'Actions'),
    ACTIONS.map((value) => h('label', null, h('input', { type: 'checkbox', value, name: 'action' }), value)));
  const vendor = h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'acceptVendorDefault' }), 'Accept vendor defaults (Codex cloud only)');
  return form('dispatch', [
    ['taskId', 'Task ID'], ['repo', 'Repository'], ['workClass', 'Work class'], ['runtime', 'Runtime'], ['profile', 'Profile'], ['approvalId', 'Approval ID'],
    ['jobId', 'Existing job ID (optional)'], ['triggerSource', 'Trigger source (optional)'], ['repoPath', 'Trusted repository path'],
    ['prompt', 'Prompt', { area: true }], ['model', 'Model (optional)'], ['effort', 'Effort (optional)'], ['prBase', 'PR base (optional)'], ['targetProject', 'Target project (optional)'],
    ['fiveHourPercent', 'Estimate: five-hour %', { type: 'number', min: 0, step: 0.1 }], ['weeklyPercent', 'Estimate: weekly %', { type: 'number', min: 0, step: 0.1 }],
    ['uncertaintyPercent', 'Uncertainty %', { type: 'number', min: 0, step: 0.1 }], ['estimateBasis', 'Estimate basis'], ['estimateDetail', 'Estimate basis detail'],
  ], 'Dispatch', async (v, node) => {
    follow(await post('/api/dispatch', {
      taskId: v.taskId, repo: v.repo, workClass: v.workClass, runtime: v.runtime, profile: v.profile,
      approvalId: v.approvalId || undefined, jobId: v.jobId || undefined, triggerSource: v.triggerSource || undefined, repoPath: v.repoPath || undefined, prompt: v.prompt,
      actions: [...node.querySelectorAll('input[name=action]:checked')].map((input) => input.value),
      model: v.model || undefined, effort: v.effort || undefined, prBase: v.prBase || undefined, targetProject: v.targetProject || undefined,
      settings: { model: v.model || undefined, effort: v.effort || undefined, acceptVendorDefault: node.querySelector('input[name=acceptVendorDefault]').checked },
      estimate: { fiveHourPercent: v.fiveHourPercent, weeklyPercent: v.weeklyPercent, uncertaintyPercent: v.uncertaintyPercent, basis: v.estimateBasis, detail: v.estimateDetail },
    }));
  }, { note: 'Needs an existing individual approval. Work triggered by a grant must keep its event job and source.', extra: [actions, vendor] });
}

async function recover() {
  try {
    follow(await post('/api/recover'));
  } catch (error) {
    notices.failed('Recovering unsettled work', error.message);
  }
}

function startWork() {
  return [
    block('start', 'Start something',
      fold('dispatch', 'Dispatch an approved task', dispatch),
      fold('intake', 'Record a CI failure', intake),
      h('div', { class: 'fold', 'data-key': 'recover' }, h('button', { type: 'button', class: 'fold-head plain', 'data-do': 'recover' }, 'Recover unsettled work'))),
    block('operations', 'Started from here', when_(['operations'], operationList)),
    block('jobs', 'Jobs', when_(['jobs'], (jobs) => (jobs.jobs.length ? table('jobs', ['Job', 'Task', 'Repository', 'State', 'Obligations'],
      jobs.jobs.map((job) => ({ key: job.id, cells: [h('span', { class: 'mono' }, job.id), job.taskId, job.repo, state(job.state), job.outstandingObligations.join(', ') || 'none'] }))) : nothing('No job recorded.')))),
  ];
}

/* ---------------------------------------------------------------- permissions */

function grant(g) {
  const active = g.status === 'active';
  const slots = clamp(g.aggregate.maxDispatchesPerWindow, 1, 24);
  const id = `grant:${g.id}`;
  return h('li', { class: `grant${active ? '' : ' off'}`, 'data-key': g.id },
    h('div', { class: 'grant-head', 'data-key': 'head' }, state(g.status), h('b', { class: 'mono' }, g.id), h('span', { class: 'dim' }, `v${g.version} · issued ${when(g.issuedAt)}`)),
    h('p', { class: 'grant-scope', 'data-key': 'scope' }, g.repos.join(', '), ' · ', g.workClasses.join(', ')),
    h('p', { class: 'chips', 'data-key': 'actions' }, g.actions.map((a) => h('span', null, a)), g.runtimes.map((r) => h('span', { class: 'runtime' }, r))),
    // The budget drawn as it is spent: a slot per dispatch the window allows.
    h('p', { class: 'budget', 'data-key': 'budget' }, h('span', { class: 'slots', 'aria-hidden': 'true' }, Array.from({ length: slots }, () => h('i'))),
      `${g.aggregate.maxDispatchesPerWindow} dispatch${g.aggregate.maxDispatchesPerWindow === 1 ? '' : 'es'} per ${g.aggregate.windowHours}h, ${g.aggregate.maxConcurrentRuns} at once · no expiry`),
    h('p', { class: 'dim', 'data-key': 'last' }, g.history.length ? `${g.history.at(-1).change} ${when(g.history.at(-1).at)} by ${g.history.at(-1).by}: ${g.history.at(-1).reason}` : ''),
    active ? h('div', { class: 'grant-acts', 'data-key': 'acts' },
      fold(`narrow:${id}`, 'Narrow', () => form(`narrow:${id}`, [['max', 'Dispatches per window', { type: 'number', min: 1, value: '1' }], ['reason', 'Reason']], 'Narrow the budget',
        async (v) => ({ words: 'Narrowed.', value: await post(`/api/grants/${encodeURIComponent(g.id)}/narrow`, { reason: v.reason, maxDispatchesPerWindow: v.max }) }))),
      fold(`revoke:${id}`, 'Revoke', () => form(`revoke:${id}`, [['reason', 'Reason']], 'Revoke the grant',
        async (v) => ({ words: 'Revoked.', value: await post(`/api/grants/${encodeURIComponent(g.id)}/revoke`, { reason: v.reason }) })))) : null,
    raw(g));
}

function approvalForm() {
  return form('approval', [['repo', 'Repository'], ['scope', 'Scope'], ['workClass', 'Work class'], ['runtime', 'Runtime'], ['profile', 'Profile'], ['actions', 'Actions (comma-separated)'], ['maxAttempts', 'Max attempts']], 'Create approval', async (v) => ({
    words: 'Approval recorded.',
    value: await post('/api/approvals', { ...v, actions: list(v.actions), maxAttempts: v.maxAttempts || 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }),
  }));
}

function grantForm() {
  return form('grant', [['repos', 'Repositories (comma-separated)'], ['workClasses', 'Classes (comma-separated)'], ['triggerSources', 'Trigger sources (comma-separated)'], ['actions', 'Actions (comma-separated)'], ['runtimes', 'Runtimes (comma-separated)'], ['profiles', 'Profiles (comma-separated)'], ['maxDispatchesPerWindow', 'Max dispatches'], ['reason', 'Reason']], 'Create grant', async (v) => ({
    words: 'Grant created.',
    value: await post('/api/grants', { ...v, repos: list(v.repos), workClasses: list(v.workClasses), triggerSources: list(v.triggerSources), actions: list(v.actions), runtimes: list(v.runtimes), profiles: list(v.profiles), maxDispatchesPerWindow: v.maxDispatchesPerWindow || 1, maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1, windowHours: 24, maxAggregateConcurrentRuns: 1 }),
  }));
}

function permissions() {
  return [
    block('grants', 'Standing grants', when_(['authority'], (authority) => (authority.grants.length
      ? h('ul', { class: 'grants', 'data-key': 'grants' }, [...authority.grants].sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active')).map(grant))
      : nothing('No grant recorded: everything needs its own approval.'))),
    fold('grant', 'Create a grant', grantForm)),
    block('approvals', 'Approvals', fold('approval', 'Create an approval', approvalForm), when_(['authority'], (authority) => [
      authority.approvals.length ? table('approvals', ['Approval', 'Repository', 'Scope', 'Class', 'Runtime', 'Actions', 'Attempts', 'Issued'],
        authority.approvals.map((a) => ({ key: a.id, cells: [h('span', { class: 'mono' }, a.id), a.repo, a.taskScope, a.workClass, `${a.runtime} · ${a.profile}`, a.actions.join(', '), a.limits.maxAttempts, `${when(a.issuedAt)} by ${a.issuedBy}`] }))) : nothing('No approval recorded.'),
      raw(authority),
    ])),
  ];
}

/* ---------------------------------------------------------------- limits and safety */

/** The settings the form shows, each with the name it is saved under. The metered windows and the weekly ramp are `agentsys policy`'s. */
const POLICY_FIELDS = [
  ['fiveHourThresholdPercent', 'Five-hour threshold %'], ['weeklyThresholdPercent', 'Weekly threshold %'],
  ['safetyMarginPercent', 'Safety margin %'], ['maxReadingAgeSeconds', 'Maximum reading age (seconds)'],
];

/** One subscription's form. A blank is sent as a blank, and the server keeps what is set for it. */
function policyForm(subscription, policy) {
  const node = form(`policy:${subscription}`, POLICY_FIELDS.map(([name, label]) => [name, label, { type: 'number', step: 'any' }]), `Set policy for ${subscription}`, async (v) => ({
    words: `Policy set for ${subscription}.`,
    value: await post(`/api/policies/${encodeURIComponent(subscription)}`, v),
  }));
  // The form outlives a redraw, and what is set now does not.
  for (const [name, label] of POLICY_FIELDS) node.elements[name].parentElement.firstChild.data = `${label}, now ${policy[name]} (blank keeps it)`;
  return node;
}

function policyForms(usage) {
  const policies = new Map(usage.runtimes.map((r) => [r.subscriptionId, r.policy]));
  if (!policies.size) return h('p', { class: 'dim', 'data-key': 'no-policy' }, 'No subscription policy until a runtime is configured.');
  return [...policies].map(([id, policy]) => fold(`policy:${id}`, `Set the policy of ${id}`, () => policyForm(id, policy)));
}

const activation = () => form('activate', [['coordinator', 'Coordinator identity'], ['prompts', 'Prompt identity'], ['mergedPr', 'Merged PR URL']], 'Activate a reviewed version',
  async (v) => ({ words: 'Activated.', value: await post('/api/versions/activate', { ...v, mergeConfirmed: true }) }),
  { note: 'Activation requires a reviewed merge URL and remains subject to the operator gate.' });

const rollback = () => form('rollback', [], 'Roll back to the previous version', async () => ({ words: 'Rolled back.', value: await post('/api/versions/rollback') }));

function limits() {
  const picture = ctx.picture();
  return [
    block('readiness', 'Can each runtime start work?', when_(['readiness'], (readiness) => [
      h('ul', { class: 'readiness', 'data-key': 'ready' }, readiness.runtimes.map((r) => h('li', { 'data-key': r.runtime, class: r.ready ? 'good' : 'bad' },
        state(r.ready ? 'ready' : r.outcome?.kind || 'setup-blocked'), h('b', null, r.runtime),
        r.ready ? null : h('p', { class: 'dim' }, r.outcome?.nextAction || '')))),
      raw(readiness),
    ])),
    block('usage', 'Subscription windows',
      picture.windows.length || picture.windowsReading || picture.windowsError ? h('div', { class: 'gauges-across', 'data-key': 'gauges' }, drawGauges(picture.windows, ctx.now(), { horizontal: true, reading: picture.windowsReading, error: picture.windowsError })) : null,
      when_(['usage'], (usage) => [
        h('ul', { class: 'rows', 'data-key': 'usage' }, usage.runtimes.map((r) => h('li', { 'data-key': r.runtime },
          h('p', null, h('b', null, r.runtime), ` ${r.subscriptionId} · `,
            r.result.ok ? r.result.reading.windows.map((w) => `${w.kind} ${Math.round(w.usedPercent)}%`).join(' · ')
              : [mark('bad', 'unavailable'), ` ${r.result.unavailable.reason}. Next: ${r.result.unavailable.operatorAction}`])))),
        raw(usage),
        policyForms(usage),
      ])),
    block('ledger', 'Paid calls', when_(['ledger'], (ledger) => {
      const allowance = ledger.policy.allowanceUsd || 0;
      const left = Number(ledger.remainingUsd) || 0;
      return [
        h('div', { class: 'allowance', 'data-key': 'allowance' },
          h('span', { class: 'allowance-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${allowance ? clamp((1 - left / allowance) * 100, 0, 100) : 0}%` } })),
          h('p', null, h('b', null, `$${left.toFixed(4)}`), ` left of $${allowance}. Unknown actuals keep their bounds.`)),
        ledger.calls.length ? [h('p', { class: 'dim', 'data-key': 'calls' }, `${ledger.calls.length} paid call${ledger.calls.length === 1 ? '' : 's'} recorded.`), raw(ledger.calls)] : nothing('No paid call recorded.'),
        fold('ledger', 'Set the allowance', () => form('ledger', [['allowanceUsd', 'Allowance USD', { type: 'number', step: 'any' }]], 'Set paid-call allowance',
          async (v) => ({ words: 'Allowance set.', value: await post('/api/ledger/policy', { allowanceUsd: v.allowanceUsd }) }))),
      ];
    })),
    block('checks', 'Required checks', when_(['evidence'], (evidence) => [
      evidence.requiredChecks.length
        ? h('ul', { class: 'chips', 'data-key': 'checks' }, evidence.requiredChecks.map((c) => h('li', { 'data-key': c.name }, mark(c.deferral ? 'wait' : 'good', c.deferral ? `${c.name}: deferred, so untested` : c.name))))
        : nothing('No required check is configured; acceptance is unavailable.'),
      raw(evidence),
    ])),
    block('version', 'Version', when_(['versions'], (versions) => [
      h('p', { 'data-key': 'active' }, versions.active ? ['Active coordinator: ', h('b', { class: 'mono' }, versions.active.coordinator)] : 'No version has been activated; this is an unactivated build.'),
      raw(versions),
      fold('activate', 'Activate a version', activation),
      fold('rollback', 'Roll back', rollback),
    ])),
  ];
}

/* ---------------------------------------------------------------- records */

/** `row` shows them under the run's row, else they follow the form that asked. */
async function listFiles(id, row = false) {
  files = { id, row, reveal: true, texts: new Map() };
  ctx.render();
  const at = files;
  try {
    at.list = (await api(`/api/evidence/runs/${encodeURIComponent(id)}`)).files || [];
  } catch (error) {
    at.error = error.message;
  }
  ctx.render();
}

function runFiles() {
  if (!files) return null;
  if (files.error) return h('p', { class: 'refusal', role: 'alert', 'data-key': 'files' }, files.error);
  if (!files.list) return h('div', { class: 'loading', 'data-key': 'files' }, h('i'));
  return h('div', { class: 'run-files', 'data-key': 'files', role: 'region', 'aria-label': `Files of ${files.id}` },
    h('p', null, h('b', { class: 'mono' }, files.id), files.list.length ? '' : ': no readable file was recorded.'),
    fileList(files.list, files.texts));
}

export function afterDraw(root) {
  if (!files?.reveal || !(files.list || files.error)) return;
  files.reveal = false;
  root.querySelector('[data-key="files"]')?.scrollIntoView({ block: 'nearest' });
}

function items() {
  const words = filter.trim().toLowerCase();
  const all = ctx.picture().projects.flatMap((project) => (data[`view:${project.id}`]?.value?.board.items || []).map((item) => ({ project, item })));
  const found = all.filter(({ item }) => !words || `${item.ref} ${item.title}`.toLowerCase().includes(words));
  const shown = allItems ? found : found.slice(0, 12);
  const exact = /^(pr ?)?#?(\d+)$/.exec(words);
  const named = exact && !found.some(({ item }) => item.ref.toLowerCase() === `${exact[1] ? 'pr ' : ''}#${exact[2]}`);
  return [
    stale(ctx.picture().projects.map((p) => `view:${p.id}`)),
    h('input', { type: 'search', class: 'finder', 'data-key': 'finder', 'data-filter': true, 'aria-label': 'Find an item by number or title', placeholder: 'Find an item: #118, PR #120, or words of its title' }),
    // Any item of a store can be read, a merged pull request too, whether or not the list holds it.
    named ? h('p', { class: 'record-asks', 'data-key': 'asks' }, 'Read the record of ', ctx.picture().projects.map((p) => h('button', {
      type: 'button', class: 'secondary', 'data-key': p.id, 'data-act': 'record', 'data-project': p.id, 'data-ref': `${exact[1] ? 'PR ' : ''}#${exact[2]}`,
    }, `${exact[1] ? 'PR ' : ''}#${exact[2]} in ${p.name}`))) : null,
    h('ul', { class: 'item-rows', 'data-key': 'items' }, shown.map(({ project, item }) => h('li', { 'data-key': `${project.id}-${item.ref}` },
      h('button', { type: 'button', 'data-key': `find-${project.id}-${item.ref}`, 'data-act': 'record', 'data-project': project.id, 'data-ref': item.ref },
        h('b', null, item.ref), h('span', { dir: 'auto' }, item.title), h('em', null, `${project.name} · ${item.column}`))))),
    found.length > shown.length ? h('button', { type: 'button', class: 'link', 'data-key': 'all', 'data-do': 'all' }, `Show all ${found.length}`) : null,
  ];
}

function loopRuns() {
  const rows = ctx.picture().projects.flatMap((project) => (data[`steer:${project.id}`]?.value?.runs || []).map((run) => ({ project, run })))
    .sort((a, b) => String(b.run.startedAt).localeCompare(String(a.run.startedAt)));
  const behind = stale(ctx.picture().projects.map((p) => `steer:${p.id}`));
  if (!rows.length) return [behind, nothing('No loop run recorded.')];
  return [behind, table('loop-runs', ['Run', 'Project', 'Task', 'Runtime', 'Status', 'Started'], rows.slice(0, 50).map(({ project, run }) => ({
    key: run.id,
    cells: [h('button', { type: 'button', class: 'link mono', 'data-act': 'run', 'data-project': project.id, 'data-run': run.id }, run.id), project.name, run.taskId, run.runtime, state(run.status), when(run.startedAt)],
  })))];
}

function records() {
  const feedback = () => form('feedback', [['scorecardId', 'Scorecard ID'], ['verdict', 'Verdict', { options: ['accepted', 'rework-needed', 'rejected'] }], ['reason', 'Reason']], 'Record feedback',
    async ({ scorecardId, verdict, reason }) => ({ words: 'Recorded.', value: await post(`/api/scorecards/${encodeURIComponent(scorecardId)}/feedback`, { verdict, reason }) }));
  const byId = () => form('evidence', [['runId', 'Run ID', { placeholder: 'run_…' }]], 'List evidence', async ({ runId }) => { await listFiles(runId.trim()); });
  const filesAt = (row) => (files && files.row === row ? runFiles() : null);
  return [
    block('items', 'Items', items()),
    block('loop', 'Loop runs', loopRuns()),
    block('coordinator', 'Coordinator runs', when_(['overview'], (overview) => (overview.status.runs.length ? table('runs', ['Run', 'Task', 'Runtime', 'Status', 'Authority', 'Observed settings', 'Files'],
      overview.status.runs.map(({ run }) => ({
        key: run.id,
        below: files?.id === run.id ? filesAt(true) : null,
        cells: [h('span', { class: 'mono' }, run.id), run.taskId, run.runtime, state(run.status), `${run.authority.type}:${run.authority.id}@v${run.authority.version}`,
          `${run.settings.observed.model}/${run.settings.observed.effort}`, h('button', { type: 'button', class: 'link', 'data-do': 'files', 'data-run-id': run.id, 'aria-label': `Files of ${run.id}` }, 'files')],
      }))) : nothing('No run recorded.')))),
    block('evidence', 'Evidence and feedback', fold('evidence', 'List a run’s files by its ID', byId), filesAt(false), fold('feedback', 'Record feedback on a scorecard', feedback)),
  ];
}

/* ---------------------------------------------------------------- the view */

export function click(element) {
  const what = element.dataset.do;
  if (what === 'section') return ctx.go(`more/${element.dataset.section}`);
  if (what === 'fold') {
    const id = element.dataset.fold;
    if (opened.has(id)) opened.delete(id);
    else opened.add(id);
  } else if (what === 'recover') return void recover();
  else if (what === 'refresh') return void readAll();
  else if (what === 'all') allItems = true;
  else if (what === 'files') return void listFiles(element.dataset.runId, true);
  else if (what === 'file') return void toggleFile(files.texts, element.dataset).then(() => ctx.render());
  ctx.render();
}

export function input(element) {
  if (!('filter' in element.dataset)) return;
  filter = element.value;
  allItems = false;
  ctx.render();
}

const DRAW = { start: startWork, permissions, limits, records };

export function draw() {
  // How old the section on screen is: its oldest read.
  const names = [...Object.keys(READS[section]), ...(section === 'records' ? ctx.picture().projects.flatMap((p) => [`view:${p.id}`, `steer:${p.id}`]) : [])];
  const oldest = Math.min(...names.map((name) => data[name]?.at).filter(Boolean));
  return [
    h('header', { class: 'more-head', 'data-key': 'head' },
      h('nav', { 'aria-label': 'What to do' }, SECTIONS.map(([key, label]) => h('button', {
        type: 'button', 'data-key': key, 'data-do': 'section', 'data-section': key, 'aria-current': key === section ? 'page' : undefined,
      }, label))),
      h('p', { class: 'dim' }, operator ? `Operator: ${operator}` : 'No operator configured: read-only until one is set up in the CLI'),
      Number.isFinite(oldest) ? h('span', { class: 'dim', 'data-key': 'age' }, `Read ${age(ctx.now() - oldest)} ago`) : null,
      h('button', { type: 'button', class: 'secondary', 'data-key': 'refresh', 'data-do': 'refresh' }, 'Read again')),
    h('div', { class: `more-body ${section}`, 'data-key': section }, DRAW[section]()),
  ];
}

