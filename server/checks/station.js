import { db } from '../db.js';

/** `{ stationId }` for a station of the event (or none given), else `{ error: 'STATION_INVALID' }`. */
export function resolveStation(stationId, eventId) {
  if (stationId == null) return { stationId: null };
  if (!Number.isInteger(stationId)) return { error: 'STATION_INVALID' };
  const row = db.prepare('SELECT id FROM stations WHERE id = ? AND event_id = ?').get(stationId, eventId);
  return row ? { stationId: row.id } : { error: 'STATION_INVALID' };
}
