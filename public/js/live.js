import { activeToken } from './session.js';

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
const MAX_BACKOFF_MS = 30_000;
const CHANGE_INTERVAL_MS = 1000;
// the server sends a heartbeat every 25 s; this long without a byte means the connection is dead
const SILENCE_MS = 60_000;

/**
 * Splits server-sent-event text into the parsed `data:` JSON of each complete message; comment lines
 * are skipped, and an unfinished message at the end comes back as `rest` for the next chunk.
 */
export function parseSse(text) {
  const blocks = text.split('\n\n');
  const rest = blocks.pop();
  const events = [];
  for (const block of blocks) {
    const data = block.split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try { events.push(JSON.parse(data)); } catch { /* not ours to understand */ }
  }
  return { events, rest };
}

/** Wait before reconnect attempt `failures` (0-based). */
export function backoffMs(failures) {
  return BACKOFF_MS[failures] ?? MAX_BACKOFF_MS;
}

/** Runs `fn` at once, then at most once per `ms`; calls in between collapse into one at the end of the wait. */
export function throttle(fn, ms) {
  let last = -Infinity;
  let timer = 0;
  const run = () => { timer = 0; last = Date.now(); fn(); };
  const call = () => {
    if (timer) return;
    const wait = last + ms - Date.now();
    if (wait <= 0) run();
    else timer = setTimeout(run, wait);
  };
  call.cancel = () => { clearTimeout(timer); timer = 0; };
  return call;
}

const streams = new Set();

/**
 * Watches the event's change stream. `onChange` (at most once per second) when data changed, `onDown`
 * when the stream is lost or cannot be opened, `onUp` when it is (re)connected. Returns `close()`.
 */
export function openStream(eventId, { onChange, onDown, onUp } = {}) {
  let closed = false;
  let controller = null;
  let retryTimer = 0;
  let silenceTimer = 0;
  let failures = 0;
  let up = null; // unknown until the first attempt ends either way
  const changed = throttle(() => onChange?.(), CHANGE_INTERVAL_MS);

  const setUp = () => { if (up !== true) { up = true; onUp?.(); } };
  const setDown = () => { if (up !== false) { up = false; onDown?.(); } };
  const watchSilence = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => controller?.abort(), SILENCE_MS);
  };

  async function connect() {
    controller = new AbortController();
    const token = activeToken();
    let retry = true;
    try {
      const res = await fetch(`/api/events/${eventId}/stream`, {
        headers: { Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        cache: 'no-store',
        signal: controller.signal,
      });
      // a refused stream (signed out, no access, event gone) will not open by retrying; too many open
      // streams (429) might
      if (!res.ok || !res.body) {
        retry = res.status === 429 || res.status >= 500;
      } else {
        failures = 0;
        setUp();
        watchSilence();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          watchSilence();
          const parsed = parseSse(buffer + value);
          buffer = parsed.rest;
          if (parsed.events.some(e => e.type === 'changed')) changed();
        }
      }
    } catch { /* network error or our own abort */ }
    clearTimeout(silenceTimer);
    if (closed) return;
    setDown();
    if (retry) retryTimer = setTimeout(connect, backoffMs(failures++));
  }

  const handle = {
    close() {
      if (closed) return;
      closed = true;
      streams.delete(handle);
      clearTimeout(retryTimer);
      clearTimeout(silenceTimer);
      changed.cancel();
      controller?.abort();
    },
  };
  streams.add(handle);
  connect();
  return handle.close;
}

/** Closes every open stream (logout, account switch): they carry the old account's token. */
export function closeAllStreams() {
  for (const stream of [...streams]) stream.close();
}
