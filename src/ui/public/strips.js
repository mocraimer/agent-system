/* The narrow screen's map: each line turned on its side, one row per station. */
import { age, h } from './draw.js';
import { askWords, capsuleFace, foldedMark, itemNumber, runName, runTimes, runWord, splitRuns } from './marks.js';
import { headRows, lineClass, loopClass, oldestWaiting } from './map.js';

function pileButton(project, st, at, now, oldestAt) {
  const pile = at === 'held' ? st.held : st.pile;
  if (!pile) return null;
  const words = at === 'held' ? { verb: 'Held' } : askWords(pile.ask);
  const waited = pile.oldestAt ? age(now - Date.parse(pile.oldestAt)) : undefined;
  const oldest = at !== 'held' && pile.oldestAt !== undefined && pile.oldestAt === oldestAt;
  return h('button', {
    class: `row-flag${at === 'held' ? ' held' : ''}${pile.count > 1 ? ' stack' : ''}${oldest ? ' oldest' : ''}`, type: 'button',
    'data-key': `${at}-${project.id}-${st.stage}`, 'data-act': 'pile', 'data-project': project.id, 'data-stage': st.stage, 'data-at': at,
    'aria-label': `${words.verb}: ${pile.count === 1 ? `${pile.refs[0]} ${pile.title || ''}` : `${pile.count} items`} at ${st.stage} on ${project.name}${waited ? `, waiting ${waited}` : ''}`,
  },
  // The count stands by the verb and the age at the far end: side by side they read as one number.
  h('span', { class: 'flag-head slim' }, h('span', { class: 'flag-verb' }, words.verb),
    pile.count > 1 ? h('b', { class: 'flag-count' }, pile.count) : null,
    waited ? h('span', { class: 'flag-age' }, oldest ? `oldest, ${waited}` : waited) : null),
  pile.count === 1 && pile.title ? h('span', { class: 'flag-title', dir: 'auto' }, pile.title) : null);
}

function station(project, index, st, now, oldestAt) {
  const passing = project.loop.state === 'in-pass' && project.loop.stagesNow.includes(st.stage);
  const stall = project.loop.stall;
  const stalled = stall?.stages.includes(st.stage);
  const busy = st.pile || st.held || st.runs.length || st.queued.length || st.blocked.length || st.paused || stalled || passing;
  return h('li', { class: `stop-row${st.beyondStop ? ' beyond' : ''}${busy ? '' : ' empty'}`, 'data-key': st.stage },
    h('button', {
      class: `station ${lineClass(index)}${st.beyondStop ? ' beyond' : ''}${st.paused ? ' paused' : ''}${passing ? ' passing' : ''}${st.pile ? ' flagged' : ''}`,
      type: 'button', 'data-key': 'station', 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage,
      'aria-label': `${st.stage} on ${project.name}${st.paused ? ', paused' : ''}`,
    }, h('i')),
    h('div', { class: 'stop-body', 'data-key': 'body' },
      h('p', { class: 'stop-name', 'data-key': 'name' }, st.stage, st.paused ? h('span', { class: 'paused-tag' }, 'paused') : null,
        stalled ? h('span', { class: 'stall-tag' }, `stalled ${stall.passes} passes`) : null),
      pileButton(project, st, 'pile', now, oldestAt),
      pileButton(project, st, 'held', now, oldestAt),
      splitRuns(st.runs).shown.map((run) => {
        const times = runTimes(run, now);
        return h('div', { class: 'run-row', 'data-key': `row-${run.id}` },
          h('button', { class: `cap ${run.state}`, type: 'button', 'data-act': 'run', 'data-project': project.id, 'data-run': run.id, 'aria-label': runName(run, now) },
            capsuleFace(run, now)),
          h('span', { class: `run-note ${run.state}` }, runWord(run, times) || times.over || ''));
      }),
      splitRuns(st.runs).folded.map((mark) => foldedMark(project, st.stage, mark)),
      st.blocked.map((b) => h('button', { class: 'row-blocked', type: 'button', 'data-key': `b-${b.ref}`, 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage },
        `${itemNumber(b.ref)}: ${b.reason}`)),
      st.queued.length ? h('button', {
        class: 'queue', type: 'button', 'data-key': 'queue', 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage,
        'aria-label': `${st.queued.length} queued at ${st.stage} on ${project.name}`,
      }, h('span', { class: 'queue-row' }, st.queued.slice(0, 8).map(() => h('i')), st.queued.length > 8 ? h('b', null, `+${st.queued.length - 8}`) : null)) : null));
}

export function drawStrips({ width, projects, now }) {
  const oldestAt = oldestWaiting(projects)?.at;
  return projects.map((project, index) => h('section', {
    class: `strip-line ${lineClass(index)}${project.store.state === 'failed' ? ' stale' : ''}${loopClass(project)}`, 'data-key': project.id, 'aria-label': project.name,
  },
  h('div', { class: 'line-head', 'data-key': 'head' }, headRows(project, index, now, { strip: true, width: Math.min(width - 32, 360) })),
  h('ol', { class: 'stops', 'data-key': 'stops' }, project.stations.map((st) => station(project, index, st, now, oldestAt)))));
}
