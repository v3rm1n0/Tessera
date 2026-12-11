import { Router } from 'express';
import { requireRole, requireEventAccess, findSession, canAccessEvent } from '../auth.js';
import { HttpError } from '../errors.js';
import { subscribe } from '../live.js';

/** Interval of the keep-alive comment, which is also when the session and event access are checked again. */
export const HEARTBEAT_MS = Number(process.env.LIVE_HEARTBEAT_MS) || 25_000;
export const MAX_STREAMS_PER_USER = 10;

/** Open streams per user id. */
const openStreams = new Map();

export const liveRouter = Router();
const eventRoles = requireRole('EVENT_ADMIN', 'SCANNER');

liveRouter.get('/events/:eventId/stream', eventRoles, requireEventAccess, (req, res) => {
  const userId = req.user.id;
  const count = openStreams.get(userId) || 0;
  if (count >= MAX_STREAMS_PER_USER) throw new HttpError(429, 'STREAM_LIMIT');
  openStreams.set(userId, count + 1);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  // an idle stream is normal here, and every ping should leave at once
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  res.flushHeaders();
  res.write(': connected\n\n');

  const unsubscribe = subscribe(req.event.id, () => {
    if (!res.writableEnded) res.write('data: {"type":"changed"}\n\n');
  });
  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    const session = findSession(req.sessionToken);
    if (!session || !canAccessEvent(session, req.event.id)) return res.end();
    res.write(': hb\n\n');
  }, HEARTBEAT_MS);
  heartbeat.unref();

  let stopped = false;
  res.on('close', () => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    unsubscribe();
    const left = (openStreams.get(userId) || 1) - 1;
    if (left > 0) openStreams.set(userId, left);
    else openStreams.delete(userId);
  });
});
