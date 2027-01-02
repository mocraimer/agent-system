/* The bottom band: the last three hours of runs on one axis, one group of lanes per project, now at the right. */
import { clock, h, initial, MINUTE, span } from './draw.js';
import { END_WORDS, itemNumber } from './marks.js';
import { lineClass } from './map.js';

export const BAND_HOURS = 3;

/** Put each run on the first row where it does not touch another. */
function pack(runs, maxRows) {
  const rows = [];
  let hidden = 0;
  for (const run of runs) {
    let row = rows.find((r) => r.end < run.from);
    if (!row && rows.length < maxRows) rows.push(row = { end: 0, runs: [] });
    if (!row) { hidden++; continue; }
    row.runs.push(run);
    row.end = run.to + MINUTE;
  }
  return { rows, hidden };
}

export function drawBand({ history, projects, now, width, left }) {
  const from = now - BAND_HOURS * 60 * MINUTE;
  const right = width - 36;
  const x = (t) => left + Math.max(0, Math.min(1, (t - from) / (now - from))) * (right - left);
  const groups = projects.map((project, index) => {
    const runs = (history?.projects.find((p) => p.id === project.id)?.runs || [])
      .map((read) => {
        const run = project.records === 'failed' && read.end === 'running' ? { ...read, end: 'uncertain' } : read;
        const start = Date.parse(run.startedAt);
        // While the console does not answer, a run that was going is drawn only as far as it was read.
        const old = run.end === 'running' && project.readUntil !== undefined;
        const end = run.endedAt ? Date.parse(run.endedAt) : old ? Math.max(start, project.readUntil) : run.end === 'running' ? now : start;
        return { ...run, old, from: start, to: end };
      })
      .filter((run) => run.to >= from)
      .sort((a, b) => a.from - b.from);
    return { project, index, ...pack(runs, projects.length === 1 ? 4 : projects.length === 2 ? 3 : projects.length === 3 ? 2 : 1) };
  });
  const any = groups.some((g) => g.rows.length);
  const ticks = [];
  const step = (right - left < 420 ? 60 : 30) * MINUTE;
  for (let t = Math.ceil(from / step) * step; t < now - step * 0.35; t += step) ticks.push(t);
  return [
    h('p', { class: 'band-title', 'data-key': 'title' }, `Last ${BAND_HOURS} hours`),
    h('div', { class: 'band-axis', 'data-key': 'axis', 'aria-hidden': 'true' },
      ticks.map((t) => h('span', { style: { left: x(t) } }, clock(t))),
      h('span', { class: 'band-now', style: { left: right } }, 'now')),
    h('div', { class: 'band-lanes', 'data-key': 'lanes' },
      h('div', { class: 'band-grid', 'aria-hidden': 'true' }, ticks.map((t) => h('i', { style: { left: x(t) } })), h('i', { class: 'now', style: { left: right } })),
      groups.map((group) => h('div', { class: `band-group ${lineClass(group.index)}`, 'data-key': group.project.id },
        h('span', { class: `bullet small ${lineClass(group.index)}`, style: { left: left - 26 }, 'data-tip': group.project.name }, initial(group.project.name)),
        (group.rows.length ? group.rows : [{ runs: [] }]).map((row, n) => h('div', { class: 'band-row', 'data-key': `row-${n}` },
          row.runs.map((run) => {
            const words = [run.stage || 'other run', run.ref, run.endedAt ? span(run.to - run.from) : undefined, run.old ? 'running as last read' : END_WORDS[run.end]].filter(Boolean).join(' · ');
            const wide = Math.max(7, x(run.to) - x(run.from));
            return h('button', {
              class: `past ${run.end}${run.old ? ' old' : ''}`, type: 'button', 'data-key': run.id, 'data-act': 'run', 'data-project': group.project.id, 'data-run': run.id,
              style: { left: x(run.from), width: wide }, 'aria-label': `${words}, started ${clock(run.from)}`, 'data-tip': words,
            }, run.end === 'running' && wide > 44 && run.ref ? itemNumber(run.ref) : '');
          }))),
        group.hidden ? h('span', { class: 'band-more', 'data-key': 'more', 'data-tip': `${group.hidden} more runs overlap these` }, `+${group.hidden}`) : null)),
      any || !projects.length ? null : h('p', { class: 'band-empty', 'data-key': 'empty', style: { left: (left + right) / 2 } },
        history && projects.some((p) => p.records === 'ready') ? `no runs in the last ${BAND_HOURS} hours` : 'reading records…')),
  ];
}
