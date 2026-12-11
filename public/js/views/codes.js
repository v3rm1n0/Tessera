import { api } from '../api.js';
import { el, currentEvent } from '../app.js';
import { t, dateLocale, getLang } from '../i18n.js';
import { buildQuery, ticketBadge } from '../codes-query.js';
import { formatInZone } from '../time-format.js';
import { notify, confirmDialog, loading } from '../ui.js';
import { downloadFile } from '../download.js';
import { windowInput, effectiveWindow, formatWall } from '../validity.js';

const PAGE = 50;
const SEARCH_DELAY_MS = 250;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const IMPORT_TIMEOUT_MS = 60_000;
const MAX_IMPORT_ERRORS = 100; // the server lists at most this many row errors

/** The code as printed on the card: the first 12 hex digits of the uuid. */
const shortCode = uuid => uuid.slice(0, 13).toUpperCase();

/** Codes of the current event: search, edit holders, revoke, see the scan history, import names or codes. */
export async function renderCodes(content) {
  const event = currentEvent();
  if (!event) {
    content.replaceChildren(el('div', { class: 'empty' }, t('dash.noEvent')));
    return;
  }
  content.replaceChildren(loading());
  let sections;
  try {
    sections = (await api.get(`/api/events/${event.id}/dashboard`)).sections;
  } catch (err) {
    content.replaceChildren(el('div', { class: 'error-text' }, err.message));
    return;
  }

  const zone = event.timezone || undefined;
  const zoneName = event.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const stamp = ms => formatInZone(ms, { dateStyle: 'short', timeStyle: 'medium' }, zone, dateLocale());
  const state = { q: '', section: '', status: 'all', items: [], total: 0, open: new Set() };
  let seq = 0;   // numbers the requests so a slow answer to an old search is ignored
  let timer = 0;

  const search = el('input', {
    type: 'text', class: 'toolbar-grow', placeholder: t('codes.search'), 'aria-label': t('codes.search'),
    autocomplete: 'off', spellcheck: 'false',
  });
  const sectionSelect = el('select', { 'aria-label': t('codes.allSections') },
    el('option', { value: '' }, t('codes.allSections')),
    sections.map(s => el('option', { value: s.id }, s.name)));
  const statusSelect = el('select', { 'aria-label': t('codes.status.all') },
    ['all', 'active', 'revoked'].map(value => el('option', { value }, t(`codes.status.${value}`))));
  const fileInput = el('input', {
    type: 'file', accept: `.xlsx,.csv,.txt,text/csv,${XLSX}`, hidden: '',
  });
  const importBtn = el('button', { class: 'btn secondary', type: 'button' }, t('codes.import'));
  const note = el('div', { class: 'muted small mb-1' });
  const templateBtn = el('button', { class: 'btn secondary', type: 'button' }, t('import.template'));
  const codesFile = el('input', { type: 'file', accept: `.xlsx,.csv,text/csv,${XLSX}`, hidden: '' });
  const codesImportBtn = el('button', { class: 'btn secondary', type: 'button' }, t('import.upload'));
  const importReport = el('div', { role: 'status' });
  const info = el('div', { class: 'muted small mb-1' });
  const list = el('div', { class: 'list' });
  const more = el('button', {
    class: 'btn secondary sm mt-1', type: 'button', hidden: '',
  }, t('admin.loadMore'));

  function query(offset) {
    return buildQuery({
      q: state.q.trim(), section: state.section,
      status: state.status === 'all' ? '' : state.status, limit: PAGE, offset,
    });
  }

  async function load(reset) {
    const mine = ++seq;
    try {
      const data = await api.get(`/api/events/${event.id}/tickets${query(reset ? 0 : state.items.length)}`);
      if (mine !== seq) return;
      state.items = reset ? data.items : [...state.items, ...data.items];
      state.total = data.total;
      render();
    } catch (err) {
      if (mine === seq) info.replaceChildren(el('span', { class: 'error-text' }, err.message));
    }
  }

  /** Re-reads one code (after a change that may alter its badge) and redraws. */
  async function reloadItem(item) {
    const data = await api.get(`/api/events/${event.id}/tickets${buildQuery({ q: item.uuid, limit: 1 })}`);
    const fresh = data.items.find(i => i.uuid === item.uuid);
    if (fresh) Object.assign(item, fresh);
    render();
  }

  /** One end of the effective window, with a marker when it comes from the section. */
  function windowEnd(text, inherited) {
    return el('span', {}, text,
      inherited ? el('span', { class: 'badge tag', title: t('window.inheritedTitle') }, t('window.inherited')) : null);
  }

  /** "from … until …" for a code, or null when it has no window at all. */
  function windowSummary(item) {
    const w = effectiveWindow(item);
    if (w.from == null && w.until == null) return null;
    return el('span', { class: 'code-window muted small' },
      w.from != null ? windowEnd(t('window.fromOnly', { from: formatWall(w.from, dateLocale()) }), w.fromInherited) : null,
      w.until != null ? windowEnd(t('window.untilOnly', { until: formatWall(w.until, dateLocale()) }), w.untilInherited) : null);
  }

  /** The code's own window ends; an empty field falls back to the section's. */
  function windowEditor(item) {
    const field = (key, value) => {
      const input = el('input', {
        type: 'datetime-local', step: '60', value: value || '', class: 'window-input', 'aria-label': t(key),
      });
      return { input, label: el('label', { class: 'window-field' }, el('span', { class: 'muted small' }, t(key)), input) };
    };
    const from = field('window.from', item.valid_from);
    const until = field('window.until', item.valid_until);
    const form = el('form', { class: 'inline-form wrap' },
      from.label, until.label,
      el('button', { class: 'btn secondary sm', type: 'submit' }, t('window.save')));
    form.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        const updated = await api.patch(`/api/tickets/${item.uuid}`, {
          valid_from: windowInput(from.input.value), valid_until: windowInput(until.input.value),
        });
        item.valid_from = updated.valid_from;
        item.valid_until = updated.valid_until;
        render();
      } catch (err) { notify(err); }
    });
    return el('div', { class: 'code-window-editor' },
      el('div', { class: 'label mb-1' }, t('window.label')),
      el('div', { class: 'mb-1' }, windowSummary(item) || el('span', { class: 'muted small' }, t('window.always'))),
      form,
      el('p', { class: 'muted small mt-1' }, t('window.codeHint', { zone: zoneName })));
  }

  function render() {
    info.textContent = t('codes.total', { n: state.total });
    list.replaceChildren(...(state.items.length > 0
      ? state.items.map(codeItem)
      : [el('div', { class: 'empty' }, t('codes.none'))]));
    more.hidden = state.items.length >= state.total;
  }

  function codeItem(item) {
    const badge = ticketBadge(item);
    const isOpen = state.open.has(item.uuid);

    const holder = el('input', {
      type: 'text', class: 'holder-input', maxlength: '100', value: item.holder,
      placeholder: t('codes.holderPh'), 'aria-label': t('codes.holderPh'),
    });
    holder.addEventListener('change', async () => {
      try {
        const updated = await api.patch(`/api/tickets/${item.uuid}`, { holder: holder.value });
        item.holder = updated.holder;
        holder.value = updated.holder;
      } catch (err) {
        holder.value = item.holder;
        notify(err);
      }
    });

    const toggle = (open) => { if (open) state.open.delete(item.uuid); else state.open.add(item.uuid); render(); };
    const revoked = Boolean(item.revoked_at);
    const flip = async () => {
      if (!revoked && !await confirmDialog(t('codes.confirmRevoke', { code: shortCode(item.uuid) }))) return;
      try {
        const updated = await api.patch(`/api/tickets/${item.uuid}`, { revoked: !revoked });
        item.revoked_at = updated.revoked_at;
        render();
      } catch (err) { notify(err); }
    };

    const detail = isOpen ? el('div', { class: 'code-detail' }) : null;
    if (detail) showDetail(item, detail);

    return el('div', { class: 'code-item' },
      el('div', { class: 'code-row' },
        el('span', { class: 'color-dot', style: `background:${item.color}` }),
        el('div', { class: 'grow' },
          el('div', { class: 'title' }, item.subsection ? `${item.section} – ${item.subsection}` : item.section),
          el('div', { class: 'code-meta' },
            el('span', { class: 'code-short' }, shortCode(item.uuid)),
            badge === 'revoked' ? el('span', { class: 'badge tag danger' }, t('codes.badge.revoked')) : null,
            badge === 'scanned' ? el('span', { class: 'badge tag' }, t('codes.badge.scanned')) : null,
            windowSummary(item))),
        holder,
        el('div', { class: 'code-actions' },
          el('button', { class: 'btn secondary sm', type: 'button', onclick: () => toggle(isOpen) },
            isOpen ? t('codes.hideDetails') : t('codes.details')),
          el('button', { class: `btn sm ${revoked ? 'secondary' : 'danger'}`, type: 'button', onclick: flip },
            revoked ? t('codes.restore') : t('codes.revoke')))),
      detail);
  }

  async function showDetail(item, container) {
    container.replaceChildren(loading());
    try {
      const data = await api.get(`/api/tickets/${item.uuid}`);
      container.replaceChildren(
        el('div', { class: 'code-full' }, data.ticket.uuid),
        el('div', { class: 'muted small' },
          `${t('codes.created')}: ${stamp(data.ticket.created_at)}`),
        windowEditor(item),
        el('div', { class: 'section-head compact' }, el('h2', {}, t('codes.history'))),
        data.scans.length === 0
          ? el('div', { class: 'muted' }, t('codes.noScans'))
          : el('div', { class: 'scan-lines' }, data.scans.map(scan => scanLine(item, scan))));
    } catch (err) {
      container.replaceChildren(el('div', { class: 'error-text' }, err.message));
    }
  }

  function scanLine(item, scan) {
    const voided = Boolean(scan.voided_at);
    const label = `${t(`codes.result.${scan.result}`)}${scan.scan_number ? ` #${scan.scan_number}` : ''}`;
    return el('div', { class: `scan-line${voided ? ' voided' : ''}` },
      el('span', {}, stamp(scan.at)),
      el('span', {}, label),
      el('span', { class: 'muted' }, scan.scanner || '—'),
      voided
        ? el('span', { class: 'muted' }, t('codes.voided'))
        : el('button', {
            class: 'btn secondary sm', type: 'button',
            onclick: async () => {
              if (!await confirmDialog(t('codes.confirmVoid'))) return;
              try { await api.post(`/api/scans/${scan.id}/void`); await reloadItem(item); } catch (err) { notify(err); }
            },
          }, t('codes.void')));
  }

  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { state.q = search.value; load(true); }, SEARCH_DELAY_MS);
  });
  sectionSelect.addEventListener('change', () => { state.section = sectionSelect.value; load(true); });
  statusSelect.addEventListener('change', () => { state.status = statusSelect.value; load(true); });
  more.addEventListener('click', () => load(false));

  importBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    const type = /\.xlsx$/i.test(file.name) ? XLSX : 'text/csv';
    try {
      const result = await api.upload(`/api/events/${event.id}/holders`, await file.arrayBuffer(), type);
      note.className = 'muted';
      note.textContent = t('codes.importResult', result);
      await load(true);
    } catch (err) {
      note.className = 'error-text';
      note.textContent = err.message;
    }
  });

  /** The outcome of a code import: counts per section, or the rows that stopped it. */
  function showImportResult(result) {
    importReport.replaceChildren(el('div', { class: 'card card-block' },
      el('div', { class: 'mb-1' }, el('strong', {}, t('import.done', result))),
      result.sections.length > 0
        ? el('div', { class: 'list' }, result.sections.map(s => el('div', { class: 'row' },
            el('span', { class: 'grow' }, s.name),
            el('span', { class: 'muted small' }, t('import.sectionCounts', s)))))
        : null));
  }

  function showImportErrors(err) {
    const rows = err.errors ?? [];
    importReport.replaceChildren(el('div', { class: 'card card-block' },
      el('div', { class: 'error-text' }, err.message),
      rows.length > 0
        ? el('div', { class: 'list' }, rows.map(({ row, reason }) => el('div', { class: 'row' },
            el('span', { class: 'title' }, t('import.row', { row })),
            el('span', { class: 'grow' }, t(`import.reason.${reason}`)))))
        : null,
      rows.length >= MAX_IMPORT_ERRORS ? el('p', { class: 'muted small mt-1' }, t('import.capped', { n: MAX_IMPORT_ERRORS })) : null));
  }

  templateBtn.addEventListener('click', () => {
    downloadFile(`/api/events/${event.id}/codes-template.xlsx?lang=${getLang()}`, `codes-template-event-${event.id}.xlsx`)
      .catch(notify);
  });
  codesImportBtn.addEventListener('click', () => codesFile.click());
  codesFile.addEventListener('change', async () => {
    const file = codesFile.files[0];
    codesFile.value = '';
    if (!file) return;
    const type = /\.xlsx$/i.test(file.name) ? XLSX : 'text/csv';
    codesImportBtn.disabled = true;
    importReport.replaceChildren(el('div', { class: 'muted small mb-1' }, t('import.busy')));
    try {
      const result = await api.upload(`/api/events/${event.id}/codes/import`, await file.arrayBuffer(), type,
        { timeoutMs: IMPORT_TIMEOUT_MS });
      showImportResult(result);
      await load(true);
    } catch (err) {
      showImportErrors(err);
    } finally {
      codesImportBtn.disabled = false;
    }
  });

  content.replaceChildren(
    el('div', { class: 'toolbar' }, search, sectionSelect, statusSelect, importBtn, fileInput),
    el('div', { class: 'toolbar' }, templateBtn, codesImportBtn, codesFile),
    el('p', { class: 'muted small mb-1' }, t('import.hint')),
    importReport, note, info, list, more);
  await load(true);
  return () => { clearTimeout(timer); seq++; };
}
