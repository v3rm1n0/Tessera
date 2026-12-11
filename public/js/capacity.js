const HIGH_SHARE = 0.9;

/** How close a section is to its cap: 'none' without a cap, else 'ok', 'high' (at 90 %) or 'full'. */
export function capacityState(admitted, capacity) {
  if (capacity == null) return 'none';
  if (admitted >= capacity) return 'full';
  return admitted >= capacity * HIGH_SHARE ? 'high' : 'ok';
}

/** Filled share of the capacity bar in whole percent, 0 to 100. */
export function capacityPercent(admitted, capacity) {
  if (!capacity) return 0;
  return Math.min(100, Math.max(0, Math.round((admitted / capacity) * 100)));
}

/**
 * The `capacity` value to send for what was typed in the section form: empty clears the cap, a
 * number is sent as a number, and anything else is sent as typed so the server rejects it with
 * CAPACITY_INVALID instead of JSON turning it into null (which would clear the cap).
 */
export function capacityInput(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : text;
}
