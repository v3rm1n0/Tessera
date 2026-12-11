/** The localStorage key of the station chosen on this device for an event. */
export function stationKey(eventId) {
  return `tessera_station_${eventId}`;
}

/** The station id remembered for the event, unchecked; null when none (or nothing usable) is stored. */
export function rememberedStation(storage, eventId) {
  const id = Number(storage.getItem(stationKey(eventId)) ?? NaN);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The remembered station id of the event if it is still one of `stations`, else null (and the stale value is dropped). */
export function readStation(storage, eventId, stations) {
  const id = rememberedStation(storage, eventId);
  if (id != null && stations.some(station => station.id === id)) return id;
  storage.removeItem(stationKey(eventId));
  return null;
}

/** Remembers the chosen station of the event; null forgets the choice. */
export function rememberStation(storage, eventId, stationId) {
  if (stationId == null) storage.removeItem(stationKey(eventId));
  else storage.setItem(stationKey(eventId), String(stationId));
}
