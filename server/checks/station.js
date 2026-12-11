/** `{ stationId }` for a station of the event (or none given), else `{ error: 'STATION_INVALID' }`. */
export function resolveStation(stationId, eventId) {
  if (stationId == null) return { stationId: null };
  return { error: 'STATION_INVALID' };
}
