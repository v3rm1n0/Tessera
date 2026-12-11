// Validity windows are wall-clock strings 'YYYY-MM-DDTHH:MM' in the event's zone. Nothing here
// converts between zones: the server reads them in the event zone, the browser only shows them.

const INPUT_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d+)?)?$/;
const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})$/;

/**
 * The value to send for what a datetime-local field holds: empty clears the end, seconds some
 * browsers add are cut off, and anything else goes as typed so the server answers WINDOW_INVALID.
 */
export function windowInput(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return null;
  const m = INPUT_RE.exec(text);
  return m ? m[1] : text;
}

/** The window a code is checked against: each end is the code's own value, else the section's. */
export function effectiveWindow(item) {
  const fromInherited = item.valid_from == null && item.section_valid_from != null;
  const untilInherited = item.valid_until == null && item.section_valid_until != null;
  return {
    from: item.valid_from ?? item.section_valid_from ?? null,
    until: item.valid_until ?? item.section_valid_until ?? null,
    fromInherited,
    untilInherited,
  };
}

/** Weekday, date and HH:MM of a wall string, read as written; '' for anything else. */
export function formatWall(wall, locale) {
  const m = WALL_RE.exec(wall || '');
  if (!m) return '';
  const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const date = day.toLocaleDateString(locale, { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
  return `${date} ${m[4]}`;
}
