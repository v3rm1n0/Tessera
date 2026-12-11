import { api } from '../api.js';
import { el, currentEvent } from '../app.js';
import { t, dateLocale } from '../i18n.js';
import { formatInZone } from '../time-format.js';
import { loading } from '../ui.js';

/** Detail view of a section: list of double-scanned codes with their UUIDs. */
export async function renderSectionDetail(content, sectionId) {
  content.replaceChildren(loading());
  let data;
  try {
    data = await api.get(`/api/sections/${sectionId}/doubles`);
  } catch (err) {
    content.replaceChildren(el('div', { class: 'error-text' }, err.message));
    return;
  }

  content.replaceChildren(
    el('button', { class: 'btn secondary sm', type: 'button', onclick: () => { location.hash = '#/dashboard'; } }, t('common.back')),
    el('div', { class: 'section-head' },
      el('h2', {}, t('section.doublesHead', { name: data.section.name }))),
    data.doubles.length === 0
      ? el('div', { class: 'empty' }, t('section.noDoubles'))
      : el('div', { class: 'list' },
          data.doubles.map(d =>
            el('div', { class: 'row' },
              el('div', { class: 'grow' },
                el('div', { class: 'sub' }, d.uuid),
                el('div', { class: 'muted small' },
                  d.subsection ? `${d.subsection} · ` : '',
                  t('section.lastAt', { time: formatInZone(d.last_attempt_at, { timeStyle: 'medium' }, currentEvent()?.timezone || undefined, dateLocale()) }))),
              el('span', { class: 'badge warn' }, t('section.attempts', { n: d.attempts }))))));
}
