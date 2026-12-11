import { EventEmitter } from 'node:events';

// one listener per open dashboard stream, so no cap on listeners
const bus = new EventEmitter();
bus.setMaxListeners(0);

/** Tells everyone watching the event that its data changed. */
export function notifyEvent(eventId) {
  bus.emit(String(eventId));
}

/** Calls `listener` on every change of the event; returns the function that stops it. */
export function subscribe(eventId, listener) {
  const name = String(eventId);
  bus.on(name, listener);
  return () => bus.off(name, listener);
}
