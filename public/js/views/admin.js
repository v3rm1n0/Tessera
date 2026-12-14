import { api } from '../api.js';
import { downloadFile } from '../download.js';
import { editableName, passwordInput, notify, confirmDialog, loading } from '../ui.js';
import { icon } from '../icons.js';
import { generatePassword } from '../password.js';
import { capacityInput } from '../capacity.js';
import { windowInput } from '../validity.js';
import { el, state, currentEvent, refreshUser } from '../app.js';
import { t, hasKey, dateLocale, getLang } from '../i18n.js';

/** Administration: Owner manages accounts/events/assignments; Event Admin manages sections, UUIDs and reset time. */
export async function renderAdmin(content) {
  const container = el('div', {}, loading());
  content.replaceChildren(container);

  async function load() {
    container.replaceChildren(state.user.role === 'OWNER'
      ? await ownerBlock(load)
      : await eventBlock(load));
  }
  await load();
}

/** Suggestions for the time zone field: every IANA zone the browser knows, plus UTC. */
function zoneList() {
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return el('datalist', { id: 'tz-list' },
    ['UTC', ...zones.filter(zone => zone !== 'UTC')].map(zone => el('option', { value: zone })));
}

async function ownerBlock(reload) {
  const [users, events] = await Promise.all([
    api.get('/api/admin/users'),
    api.get('/api/admin/events'),
  ]);
  const accounts = users.filter(u => u.role !== 'OWNER');

  const evName = el('input', { type: 'text', placeholder: t('admin.eventNamePh'), 'aria-label': t('admin.eventName') });
  const evForm = el('form', { class: 'inline-form' },
    evName,
    el('button', { class: 'btn', type: 'submit' }, t('admin.createEvent')));
  evForm.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api.post('/api/admin/events', { name: evName.value });
      notify(t('admin.eventCreated'), 'success');
      await refreshUser();
      reload();
    } catch (err) { notify(err); }
  });

  const renderEvent = ev => {
    const archived = Boolean(ev.archived_at);
    const assigned = accounts.filter(u => u.event_ids.includes(ev.id));
    const unassigned = accounts.filter(u => !u.event_ids.includes(ev.id));

    const memberChips = assigned.map(u => {
      const chip = el('button', {
        class: 'btn secondary sm', type: 'button',
        title: t('admin.removeAssignment'), 'aria-label': `${t('admin.removeAssignment')}: ${u.username}`,
      }, `${u.username} (${u.role === 'EVENT_ADMIN' ? t('admin.roleAdminShort') : t('admin.roleScanner')}) `, icon('close'));
      chip.addEventListener('click', async () => {
        if (!await confirmDialog(t('admin.confirmRemove', { user: u.username, event: ev.name }))) return;
        try { await api.del(`/api/admin/events/${ev.id}/assignments/${u.id}`); reload(); }
        catch (err) { notify(err); }
      });
      return chip;
    });

    const nName = el('input', { type: 'text', placeholder: t('admin.usernamePh'), 'aria-label': t('admin.usernamePh'), autocomplete: 'off' });
    const { input: nPass, generate: nGenerate } = passwordInput({ placeholder: t('admin.passwordPh') });
    const nRole = el('select', { class: 'auto', 'aria-label': t('admin.role') },
      el('option', { value: 'SCANNER' }, t('role.SCANNER')),
      el('option', { value: 'EVENT_ADMIN' }, t('role.EVENT_ADMIN')));
    const createForm = el('form', { class: 'inline-form wrap' },
      nName, nPass, nGenerate, nRole,
      el('button', { class: 'btn sm', type: 'submit' }, t('admin.addAccount')));
    createForm.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        await api.post(`/api/admin/events/${ev.id}/users`, {
          username: nName.value, password: nPass.value, role: nRole.value,
        });
        reload();
      } catch (err) { notify(err); }
    });

    const addExisting = el('select', { class: 'auto', 'aria-label': t('admin.assignExisting') },
      el('option', { value: '' }, t('admin.assignExisting')),
      unassigned.map(u => el('option', { value: u.id },
        `${u.username} (${u.role === 'EVENT_ADMIN' ? t('admin.roleAdminShort') : t('admin.roleScanner')})`)));
    addExisting.addEventListener('change', async () => {
      if (!addExisting.value) return;
      try {
        await api.post(`/api/admin/events/${ev.id}/assignments`, { userId: Number(addExisting.value) });
        reload();
      } catch (err) { notify(err); }
    });

    const startInput = el('input', { type: 'date', value: ev.start_date, 'aria-label': t('admin.startDate'), class: 'auto' });
    const endInput = el('input', { type: 'date', value: ev.end_date, 'aria-label': t('admin.endDate'), class: 'auto' });
    const datesForm = el('form', { class: 'inline-form wrap mb-1' },
      el('span', { class: 'muted small' }, t('admin.dates')),
      startInput, el('span', { class: 'muted' }, '–'), endInput,
      el('button', { class: 'btn secondary sm', type: 'submit' }, t('admin.saveDates')));
    datesForm.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        await api.patch(`/api/admin/events/${ev.id}`, { start_date: startInput.value, end_date: endInput.value });
        await refreshUser();
        reload();
      } catch (err) { notify(err); }
    });

    return el('div', { class: 'card card-block' },
      el('div', { class: 'row-flex mb-1' },
        editableName({
          attrs: { class: 'title' }, name: ev.name, wrapClass: 'grow',
          onSave: async name => { await api.patch(`/api/admin/events/${ev.id}`, { name }); await refreshUser(); reload(); },
        }),
        archived ? el('span', { class: 'badge tag warn' }, t('event.archivedBadge')) : null,
        el('span', { class: 'muted small' }, t('admin.reset', { time: ev.reset_time })),
        el('button', {
          class: 'btn secondary sm', type: 'button',
          onclick: async () => {
            if (!archived && !await confirmDialog(t('admin.confirmArchive', { event: ev.name }))) return;
            try {
              await api.patch(`/api/admin/events/${ev.id}`, { archived: !archived });
              await refreshUser();
              reload();
            } catch (err) { notify(err); }
          },
        }, archived ? t('admin.unarchive') : t('admin.archive')),
        el('button', {
          class: 'btn secondary sm', type: 'button', 'aria-label': t('clone.title', { event: ev.name }),
          onclick: async () => {
            const copy = await cloneDialog(ev);
            if (!copy) return;
            notify([t('clone.done', { event: copy.name }), copy.windows_reset ? t('clone.windowsReset') : '']
              .filter(Boolean).join(' '), 'success');
            await refreshUser();
            reload();
          },
        }, t('clone.action')),
        el('button', {
          class: 'btn danger sm',
          onclick: async () => {
            if (!await confirmDialog(t('admin.confirmDeleteEvent', { event: ev.name }))) return;
            try {
              await api.del(`/api/admin/events/${ev.id}`);
              await refreshUser();
              reload();
            } catch (err) { notify(err); }
          },
        }, t('common.delete'))),
      datesForm,
      el('div', { class: 'chip-list' },
        memberChips.length > 0 ? memberChips
          : el('span', { class: 'muted small' }, t('admin.noAccounts'))),
      createForm,
      unassigned.length > 0 ? el('div', { class: 'mt-1' }, addExisting) : null);
  };
  const activeCards = events.filter(ev => !ev.archived_at).map(renderEvent);
  const archivedCards = events.filter(ev => ev.archived_at).map(renderEvent);

  const accountRows = accounts.map(u => {
    const panel = el('div', { hidden: '' });
    const toggleReset = () => {
      const open = !panel.hidden;
      panel.hidden = open;
      if (!open) panel.replaceChildren(resetPanel(u));
    };
    return el('div', { class: 'row-wrap' },
    el('div', { class: 'row' },
      el('div', { class: 'grow' },
        el('div', { class: 'title' }, u.username),
        el('div', { class: 'muted small' },
          `${u.role === 'EVENT_ADMIN' ? t('role.EVENT_ADMIN') : t('role.SCANNER')} · ${
            u.event_ids.length === 0 ? t('admin.noEventsAssigned')
              : u.event_ids.map(id => events.find(e => e.id === id)?.name || id).join(', ')}`)),
      el('button', { class: 'btn secondary sm', type: 'button', onclick: toggleReset }, t('admin.resetPassword')),
      el('button', {
        class: 'btn danger sm',
        onclick: async () => {
          if (!await confirmDialog(t('admin.confirmDeleteAccount', { user: u.username }))) return;
          try { await api.del(`/api/admin/users/${u.id}`); reload(); } catch (err) { notify(err); }
        },
      }, t('common.delete'))),
    panel);
  });

  return el('div', {},
    el('div', { class: 'section-head' }, el('h2', {}, t('admin.eventsHead'))),
    evForm,
    el('div', { class: 'mt-2' },
      activeCards.length > 0 ? activeCards
        : el('div', { class: 'empty' }, t('admin.noEvents'))),
    archivedCards.length > 0
      ? el('details', { class: 'archived-events' },
          el('summary', {}, t('admin.archivedHead', { n: archivedCards.length })),
          el('div', { class: 'mt-2' }, archivedCards))
      : null,
    el('div', { class: 'section-head' }, el('h2', {}, t('admin.allAccounts'))),
    accountRows.length > 0
      ? el('div', { class: 'list' }, accountRows)
      : el('div', { class: 'empty' }, t('admin.noAccountsAtAll')),
    await activityBlock());
}

/**
 * Asks for the copy's name and whether to take the assignments along, then clones the event.
 * Resolves with the new event, or null when cancelled. Errors stay inside the dialog, since a
 * toast would sit under the modal's backdrop.
 */
function cloneDialog(ev) {
  return new Promise(resolve => {
    const name = el('input', { type: 'text', value: t('clone.defaultName', { event: ev.name }), autocomplete: 'off' });
    const assignments = el('input', { type: 'checkbox' });
    const error = el('div', { class: 'error-text', role: 'alert', hidden: '' });
    const cancel = el('button', { class: 'btn secondary', type: 'button' }, t('common.cancel'));
    const submit = el('button', { class: 'btn', type: 'submit' }, t('clone.submit'));
    const form = el('form', {},
      el('div', { class: 'title mb-1' }, t('clone.title', { event: ev.name })),
      el('label', { class: 'field' }, el('span', {}, t('clone.name')), name),
      el('label', { class: 'checkbox-label' }, assignments, t('clone.assignments')),
      el('p', { class: 'muted small mt-1' }, t('clone.notice')),
      error,
      el('div', { class: 'actions' }, cancel, submit));
    const dialog = el('dialog', { class: 'confirm' }, form);
    const done = value => { dialog.close(); dialog.remove(); resolve(value); };
    cancel.addEventListener('click', () => done(null));
    dialog.addEventListener('cancel', e => { e.preventDefault(); done(null); });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      try {
        done(await api.post(`/api/admin/events/${ev.id}/clone`, {
          name: name.value, copy_assignments: assignments.checked,
        }));
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        submit.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
    name.select();
  });
}

/** Inline form of an account row: a generated password (editable) the Owner saves and hands over. */
function resetPanel(user) {
  const { input, generate } = passwordInput({ placeholder: t('admin.newPasswordFor', { user: user.username }) });
  input.type = 'text';
  input.value = generatePassword();
  const save = el('button', { class: 'btn sm', type: 'submit' }, t('common.save'));
  const copy = el('button', { class: 'btn secondary sm', type: 'button' }, t('admin.copy'));
  const note = el('div', { class: 'muted small mt-1' });
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(input.value); copy.textContent = t('admin.copied'); }
    catch { input.select(); }
  });
  const form = el('form', { class: 'inline-form wrap' }, input, generate, copy, save);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    save.disabled = true;
    try {
      await api.patch(`/api/admin/users/${user.id}`, { password: input.value });
      note.className = 'muted';
      note.textContent = t('admin.passwordReset', { user: user.username });
      notify(t('admin.passwordReset', { user: user.username }), 'success');
    } catch (err) {
      save.disabled = false;
      notify(err);
    }
  });
  return el('div', { class: 'reset-panel' }, form, note);
}

const AUDIT_PAGE = 25;

// survives the re-render after generating, so other count inputs keep what was typed
const codeCounts = new Map();

/** Newest-first list of administrative actions with a "load more" button. */
async function activityBlock() {
  const list = el('div', { class: 'list' });
  const empty = el('div', { class: 'empty', hidden: '' }, t('admin.noActivity'));
  const more = el('button', { class: 'btn secondary sm mt-1', type: 'button', hidden: '' }, t('admin.loadMore'));
  let next = null;

  async function load() {
    const query = `?limit=${AUDIT_PAGE}${next ? `&before=${next}` : ''}`;
    const data = await api.get(`/api/admin/audit${query}`);
    list.append(...data.items.map(auditRow));
    next = data.next_before;
    more.hidden = !next;
    empty.hidden = list.children.length > 0;
  }
  more.addEventListener('click', () => load().catch(notify));
  await load();

  return el('div', {},
    el('div', { class: 'section-head' }, el('h2', {}, t('admin.activity'))),
    list, empty, more);
}

function auditRow(item) {
  const label = hasKey(`audit.${item.action}`) ? t(`audit.${item.action}`) : item.action;
  const details = item.details
    ? Object.entries(item.details).map(([key, value]) => `${key}: ${value}`).join(', ')
    : '';
  const meta = [item.username || '—', new Date(item.at).toLocaleString(dateLocale()), details].filter(Boolean).join(' · ');
  return el('div', { class: 'row' },
    el('div', { class: 'grow' },
      el('div', { class: 'title' }, item.target ? `${label} · ${item.target}` : label),
      el('div', { class: 'muted small' }, meta)));
}

/** Input for a section's cap; left empty it means no limit. */
function capacityField(value, placeholder) {
  // a text field, because a number field reports gibberish as '' and that would clear the cap
  return el('input', {
    type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(value), class: 'capacity-input',
    placeholder, 'aria-label': t('admin.capacityLabel'), title: t('admin.capacityHint'),
  });
}

/** One end of a validity window, labelled; the input is exposed as `.input`. */
function windowField(value, labelKey) {
  // step 60 keeps the picker at whole minutes, which is all the server stores
  const input = el('input', {
    type: 'datetime-local', step: '60', value: value || '', class: 'window-input', 'aria-label': t(labelKey),
  });
  const field = el('label', { class: 'window-field' }, el('span', { class: 'muted small' }, t(labelKey)), input);
  field.input = input;
  return field;
}

async function eventBlock(reload) {
  const event = currentEvent();
  if (!event) {
    return el('div', { class: 'empty' }, t('admin.noEventSelected'));
  }
  const [dash, stations] = await Promise.all([
    api.get(`/api/events/${event.id}/dashboard`),
    api.get(`/api/events/${event.id}/stations`),
  ]);

  const resetInput = el('input', { type: 'time', value: dash.event.reset_time, class: 'auto', 'aria-label': t('admin.dailyReset') });
  const zoneInput = el('input', {
    type: 'text', list: 'tz-list', value: dash.event.timezone || '', placeholder: 'Europe/Berlin',
    autocomplete: 'off', spellcheck: 'false', 'aria-label': t('admin.timezone'), class: 'zone-input',
  });
  const resetForm = el('form', { class: 'inline-form wrap' },
    resetInput, zoneInput, zoneList(),
    el('button', { class: 'btn secondary', type: 'submit' }, t('admin.saveResetTime')));
  resetForm.addEventListener('submit', async e => {
    e.preventDefault();
    const zone = zoneInput.value.trim();
    const changed = resetInput.value !== dash.event.reset_time || (zone && zone !== dash.event.timezone);
    // moving the day window changes what counts as "today" (and what is a duplicate) right away
    if (changed && !await confirmDialog(t('admin.confirmResetChange'))) return;
    try {
      await api.patch(`/api/events/${event.id}`, { reset_time: resetInput.value, ...(zone ? { timezone: zone } : {}) });
      await refreshUser();
      reload();
    } catch (err) { notify(err); }
  });

  const secName = el('input', { type: 'text', placeholder: t('admin.sectionNamePh'), 'aria-label': t('admin.sectionNamePh') });
  const secCapacity = capacityField('', t('admin.capacityPh'));
  const secFrom = windowField('', 'window.from');
  const secUntil = windowField('', 'window.until');
  const secForm = el('form', { class: 'inline-form wrap' },
    secName,
    secCapacity,
    secFrom,
    secUntil,
    el('button', { class: 'btn', type: 'submit' }, t('admin.createSection')));
  secForm.addEventListener('submit', async e => {
    e.preventDefault();
    const capacity = capacityInput(secCapacity.value);
    const extras = { capacity, valid_from: windowInput(secFrom.input.value), valid_until: windowInput(secUntil.input.value) };
    for (const key of Object.keys(extras)) if (extras[key] === null) delete extras[key];
    try {
      await api.post(`/api/events/${event.id}/sections`, { name: secName.value, ...extras });
      reload();
    } catch (err) { notify(err); }
  });

  // reusable count + generate-codes control
  function uuidGen(url, body) {
    const key = url + JSON.stringify(body);
    const count = el('input', { type: 'number', min: '1', max: '10000', value: codeCounts.get(key) ?? '50', class: 'count-input', 'aria-label': t('admin.codeCount') });
    count.addEventListener('input', () => codeCounts.set(key, count.value));
    const btn = el('button', { class: 'btn sm', type: 'button' }, t('admin.genCodes'));
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api.post(url, { count: Number(count.value), ...body });
        reload();
      } catch (err) { notify(err); btn.disabled = false; }
    });
    return el('div', { class: 'inline-form inline-gen' }, count, btn);
  }

  const sectionCards = dash.sections.map(s => {
    const colorInput = el('input', {
      type: 'color', class: 'color-input', value: s.color, title: t('admin.sectionColor'), 'aria-label': t('admin.sectionColor'),
    });
    colorInput.addEventListener('change', async () => {
      try { await api.patch(`/api/sections/${s.id}`, { color: colorInput.value }); reload(); }
      catch (err) { notify(err); }
    });

    const capacityBox = capacityField(s.capacity ?? '', t('admin.capacityNone'));
    const capacityForm = el('form', { class: 'inline-form wrap mb-1' },
      el('span', { class: 'muted small' }, t('admin.capacityLabel')),
      capacityBox,
      el('button', { class: 'btn secondary sm', type: 'submit' }, t('admin.capacitySave')));
    capacityForm.addEventListener('submit', async e => {
      e.preventDefault();
      try { await api.patch(`/api/sections/${s.id}`, { capacity: capacityInput(capacityBox.value) }); reload(); }
      catch (err) { notify(err); }
    });

    const fromBox = windowField(s.valid_from, 'window.from');
    const untilBox = windowField(s.valid_until, 'window.until');
    const windowForm = el('form', { class: 'inline-form wrap mb-1' },
      el('span', { class: 'muted small' }, t('window.label')),
      fromBox,
      untilBox,
      el('button', { class: 'btn secondary sm', type: 'submit' }, t('window.save')));
    windowForm.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        await api.patch(`/api/sections/${s.id}`, {
          valid_from: windowInput(fromBox.input.value), valid_until: windowInput(untilBox.input.value),
        });
        reload();
      } catch (err) { notify(err); }
    });

    const subTotal = s.subsections.reduce((n, x) => n + x.ticket_count, 0);
    const directCount = s.ticket_count - subTotal;

    const subCards = s.subsections.map(sub =>
      el('div', { class: 'subcard' },
        el('span', { class: 'color-dot', style: `background:${s.color};opacity:0.6` }),
        el('div', { class: 'grow' },
          editableName({
            attrs: { class: 'title-sm' }, name: sub.name,
            onSave: async name => { await api.patch(`/api/subsections/${sub.id}`, { name }); reload(); },
          }),
          el('div', { class: 'muted small' }, t('admin.subCodes', { n: sub.ticket_count }))),
        uuidGen(`/api/sections/${s.id}/tickets`, { subsection_id: sub.id }),
        el('button', {
          class: 'btn danger sm', type: 'button', title: t('admin.deleteSub'), 'aria-label': t('admin.deleteSub'),
          onclick: async () => {
            if (!await confirmDialog(t('admin.confirmDeleteSub', { name: sub.name, n: sub.ticket_count }))) return;
            try { await api.del(`/api/subsections/${sub.id}`); reload(); } catch (err) { notify(err); }
          },
        }, icon('close'))));

    const subName = el('input', { type: 'text', placeholder: t('admin.newSubPh'), 'aria-label': t('admin.newSubPh'), class: 'sub-input' });
    const subForm = el('form', { class: 'inline-form wrap mt-1' },
      subName, el('button', { class: 'btn secondary sm', type: 'submit' }, t('admin.addSub')));
    subForm.addEventListener('submit', async e => {
      e.preventDefault();
      try { await api.post(`/api/sections/${s.id}/subsections`, { name: subName.value }); reload(); }
      catch (err) { notify(err); }
    });

    return el('div', { class: 'card section-card' },
      el('div', { class: 'section-card-head' },
        colorInput,
        el('div', { class: 'grow' },
          editableName({
            attrs: { class: 'title' }, name: s.name,
            onSave: async name => { await api.patch(`/api/sections/${s.id}`, { name }); reload(); },
          }),
          el('div', { class: 'muted small' }, t('admin.codesTotal', { n: s.ticket_count }))),
        el('button', {
          class: 'btn danger sm',
          onclick: async () => {
            if (!await confirmDialog(t('admin.confirmDeleteSection', { name: s.name }))) return;
            try { await api.del(`/api/sections/${s.id}`); reload(); } catch (err) { notify(err); }
          },
        }, t('common.delete'))),
      capacityForm,
      windowForm,
      el('div', { class: 'subcard direct' },
        el('div', { class: 'grow' },
          el('div', { class: 'title-sm' }, t('admin.noSubsection')),
          el('div', { class: 'muted small' }, t('admin.directCodes', { n: directCount }))),
        uuidGen(`/api/sections/${s.id}/tickets`, {})),
      subCards.length ? el('div', { class: 'subcards' }, subCards) : null,
      subForm);
  });

  return el('div', {},
    el('div', { class: 'section-head' }, el('h2', {}, t('admin.eventHead', { name: event.name }))),
    el('div', { class: 'card card-block' },
      el('div', { class: 'label mb-1' }, t('admin.dailyReset')),
      resetForm,
      el('p', { class: 'muted small mt-1' }, t('admin.resetHint'))),
    el('div', { class: 'card card-block' },
      el('div', { class: 'label mb-1' }, t('admin.cardLabel')),
      el('div', { class: 'inline-form wrap' },
        el('button', {
          class: 'btn',
          type: 'button', onclick: () => { location.hash = `#/card/${event.id}`; },
        }, t('admin.designCard')),
        el('span', { class: 'muted small' }, t('admin.cardHint')))),
    el('div', { class: 'section-head' }, el('h2', {}, t('admin.sectionsHead'))),
    secForm,
    el('p', { class: 'muted small mt-1' }, t('window.hint', { zone: dash.event.timezone })),
    sectionCards.length > 0
      ? el('div', { class: 'section-cards' }, sectionCards)
      : el('div', { class: 'empty' }, t('admin.noSectionsShort')),
    el('div', { class: 'mt-3' },
      el('button', {
        class: 'btn secondary sm', type: 'button',
        onclick: e => {
          e.preventDefault();
          downloadFile(`/api/events/${event.id}/tickets.xlsx?lang=${getLang()}`, `uuids-event-${event.id}.xlsx`)
            .catch(notify);
        },
      }, t('admin.exportXlsx'))),
    stationsBlock(event, stations, reload));
}

/** The event's scanner stations: add, rename, and delete while no scan refers to them. */
function stationsBlock(event, stations, reload) {
  const name = el('input', { type: 'text', placeholder: t('stations.namePh'), 'aria-label': t('stations.namePh') });
  const form = el('form', { class: 'inline-form wrap' },
    name, el('button', { class: 'btn', type: 'submit' }, t('stations.add')));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api.post(`/api/events/${event.id}/stations`, { name: name.value });
      reload();
    } catch (err) { notify(err); }
  });

  const rows = stations.map(station => el('div', { class: 'row station-row' },
    el('div', { class: 'grow' },
      editableName({
        attrs: { class: 'title' }, name: station.name,
        onSave: async next => { await api.patch(`/api/stations/${station.id}`, { name: next }); reload(); },
      })),
    el('button', {
      class: 'btn danger sm', type: 'button', title: t('stations.delete'), 'aria-label': `${t('stations.delete')}: ${station.name}`,
      onclick: async () => {
        if (!await confirmDialog(t('stations.confirmDelete', { name: station.name }))) return;
        try { await api.del(`/api/stations/${station.id}`); reload(); } catch (err) { notify(err); }
      },
    }, t('common.delete'))));

  return el('div', {},
    el('div', { class: 'section-head' }, el('h2', {}, t('stations.head'))),
    form,
    el('p', { class: 'muted small mt-1' }, t('stations.hint')),
    rows.length > 0
      ? el('div', { class: 'list' }, rows)
      : el('div', { class: 'empty' }, t('stations.none')));
}
