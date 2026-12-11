import { api } from '../api.js';
import { el, state, currentEvent } from '../app.js';
import { t, dateLocale } from '../i18n.js';
import { loading } from '../ui.js';
import { capacityState, capacityPercent } from '../capacity.js';
import { openStream } from '../live.js';

const POLL_MS = 15000;

export async function renderDashboard(content) {
  const event = currentEvent();
  if (!event) {
    content.replaceChildren(el('div', { class: 'empty' },
      t('dash.noEvent')));
    return;
  }

  const container = el('div', {}, loading());
  const liveStatus = el('p', { class: 'muted small', role: 'status' });
  content.replaceChildren(container, liveStatus);
  let shown = '';   // what is on screen; an unchanged answer must not redraw (it would drop focus and scroll)
  let footer = null;
  let latest = 0;   // a stream ping and a poll can overlap; only the newest answer is drawn

  async function load() {
    const mine = ++latest;
    let data;
    try {
      data = await api.get(`/api/events/${event.id}/dashboard`);
    } catch (err) {
      if (mine !== latest) return;
      shown = '';
      container.replaceChildren(el('div', { class: 'error-text' }, err.message));
      return;
    }
    if (mine !== latest) return;

    const fingerprint = JSON.stringify([data.sections, data.total_sections, data.total_scans_today]);
    if (fingerprint === shown && footer) {
      footer.textContent = footerText(data);
      return;
    }
    shown = fingerprint;
    footer = el('p', { class: 'muted small mt-2' }, footerText(data));
    container.replaceChildren(
      el('div', { class: 'cards' },
        el('div', { class: 'card' },
          el('div', { class: 'label' }, t('dash.sections')),
          el('div', { class: 'value' }, String(data.total_sections))),
        el('div', { class: 'card' },
          el('div', { class: 'label' }, t('dash.scansToday')),
          el('div', { class: 'value' }, String(data.total_scans_today)))),
      data.sections.length === 0
        ? el('div', { class: 'empty' }, t('dash.noSections'))
        : el('div', { class: 'list' },
            data.sections.map(s =>
              el('button', { class: 'row', onclick: () => { location.hash = `#/sections/${s.id}`; } },
                el('span', { class: 'color-dot', style: `background:${s.color}` }),
                el('div', { class: 'grow' },
                  el('div', { class: 'title' }, s.name),
                  el('div', { class: 'sub' }, t('dash.codes', { n: s.ticket_count })),
                  capacityMeter(s),
                  subsectionChips(s)),
                s.doubles_today > 0
                  ? el('span', { class: 'badge warn', title: t('dash.doubleTitle') }, String(s.doubles_today))
                  : null,
                el('span', {
                  class: 'badge count', title: t('dash.scansTodayTitle'),
                  style: `--badge-color:${s.color}`,
                }, String(s.scans_today))))),
      footer);
  }

  const footerText = data => t('dash.resetFooter', {
    time: data.event.reset_time, zone: data.event.timezone || 'server', now: clock(data.event.timezone),
  });

  await load();

  // the 15 s poll only runs while the live stream is down
  let poll = 0;
  const closeStream = openStream(event.id, {
    onChange: load,
    onUp() {
      clearInterval(poll);
      poll = 0;
      liveStatus.textContent = t('dash.live');
      load(); // whatever changed while the stream was connecting or down
    },
    onDown() {
      if (!poll) poll = setInterval(load, POLL_MS);
      liveStatus.textContent = t('dash.liveDown');
    },
  });
  return () => {
    closeStream();
    clearInterval(poll);
  };
}

/** Current time of day, on the wall clock of the event's zone when the browser knows it. */
function clock(timeZone) {
  try {
    return new Date().toLocaleTimeString(dateLocale(), timeZone ? { timeZone } : undefined);
  } catch {
    return new Date().toLocaleTimeString(dateLocale());
  }
}

/** "admitted / capacity" with a bar; high and full also carry a label, so the state never rests on colour alone. */
function capacityMeter(s) {
  const level = capacityState(s.scans_today, s.capacity);
  if (level === 'none') return null;
  const text = t('dash.capacityAdmitted', { admitted: s.scans_today, capacity: s.capacity });
  return el('div', { class: `capacity capacity-${level}` },
    el('div', { class: 'capacity-line' },
      el('span', {}, text),
      level === 'ok' ? null
        : el('span', { class: `badge tag ${level === 'full' ? 'danger' : 'warn'}` },
          t(level === 'full' ? 'dash.capacityFull' : 'dash.capacityHigh'))),
    el('div', { class: 'capacity-track', 'aria-hidden': 'true' },
      el('div', { class: 'capacity-fill', style: `width:${capacityPercent(s.scans_today, s.capacity)}%` })));
}

/** Per-subsection progress ("name scans/codes") under a section row; nothing for sections without subsections. */
function subsectionChips(s) {
  if (s.subsections.length === 0) return null;
  const chips = s.subsections.map(sub => ({ name: sub.name, scans: sub.scans_today, codes: sub.ticket_count }));
  const directCodes = s.ticket_count - s.subsections.reduce((n, sub) => n + sub.ticket_count, 0);
  if (directCodes > 0) {
    const directScans = s.scans_today - s.subsections.reduce((n, sub) => n + sub.scans_today, 0);
    chips.push({ name: t('admin.noSubsection'), scans: directScans, codes: directCodes });
  }
  return el('div', { class: 'chips' }, chips.map(c =>
    el('span', { class: 'chip', title: t('dash.chipTitle', c) },
      `${c.name} `, el('strong', {}, String(c.scans)), `/${c.codes}`)));
}
