import express from 'express';
import compression from 'compression';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, seedOwner, ownerBanner } from './db.js';
import { runMigrations } from './migrate.js';
import { sessionMiddleware, purgeExpiredSessions } from './auth.js';
import { HttpError, errorHandler } from './errors.js';
import { authRouter } from './routes/auth.js';
import { adminRouter } from './routes/admin.js';
import { eventsRouter } from './routes/events.js';
import { ticketsRouter } from './routes/tickets.js';
import { dashboardRouter } from './routes/dashboard.js';
import { historyRouter } from './routes/history.js';
import { reportsRouter } from './routes/reports.js';
import { scanRouter } from './routes/scan.js';
import { stationsRouter } from './routes/stations.js';
import { liveRouter } from './routes/live.js';
import { codesImportRouter } from './routes/codes-import.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// Fonts and vendored scripts only change with a release, so browsers may keep them; the app's own files
// are revalidated on every load (cheap: they come back as 304 when unchanged).
const STATIC_MAX_AGE = { fonts: 7 * 24 * 3600, vendor: 24 * 3600 };
const { version: VERSION } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

// bring the schema up to date before the app (or any test) touches the db
runMigrations(db);

// Self-hosted app: everything loads from same origin. Inline style attributes
// are used throughout the UI, so style-src keeps 'unsafe-inline'; scripts do not.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

/**
 * TRUST_PROXY takes what Express's "trust proxy" setting takes: true/false, a hop count, or a
 * subnet list such as "loopback, 10.0.0.0/8". Unset leaves proxies untrusted.
 */
export function parseTrustProxy(value) {
  const v = String(value ?? '').trim();
  if (v === '') return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/** PORT (default 3000) and HOST (default: all interfaces). */
export function resolveListen(env = process.env) {
  return { port: Number(env.PORT || 3000), host: env.HOST || undefined };
}

/**
 * `healthCheck` throws when the app cannot do its job; the default asks the database a question, so a
 * database that is gone, locked or corrupt shows up in the probe.
 */
export { ownerBanner };

export function createApp({ healthCheck = () => db.prepare('SELECT 1').get() } = {}) {
  const app = express();
  app.disable('x-powered-by');
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
  app.use(securityHeaders);

  // for load balancers and uptime monitors: no login, and ahead of the session lookup so the probe
  // cannot be broken by anything it is supposed to detect
  app.get('/healthz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      healthCheck();
    } catch {
      return res.status(503).json({ status: 'error' });
    }
    res.json({ status: 'ok', version: VERSION, uptime: Math.round(process.uptime()) });
  });

  // gzip text-like answers above 1 KB (scripts, styles, the JSON lists); xlsx, png and woff2 are already
  // compressed and are skipped by their media type. The live stream is never compressed: gzip would hold
  // each small ping back in its buffer.
  app.use(compression({
    filter: (req, res) => !/^text\/event-stream/i.test(String(res.getHeader('Content-Type') || ''))
      && compression.filter(req, res),
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(sessionMiddleware);

  app.use('/api', authRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api', eventsRouter);
  app.use('/api', ticketsRouter);
  app.use('/api', dashboardRouter);
  app.use('/api', historyRouter);
  app.use('/api', reportsRouter);
  app.use('/api', scanRouter);
  app.use('/api', stationsRouter);
  app.use('/api', liveRouter);
  app.use('/api', codesImportRouter);
  // whatever is left under /api is a JSON 404, never the app shell
  app.use('/api', (req, res, next) => next(new HttpError(404, 'NOT_FOUND')));

  // folder contracts for agents live next to the code but are not part of the app
  app.use((req, res, next) => (path.basename(req.path) === 'CONTEXT.md' ? res.status(404).type('text/plain').send('Not found') : next()));

  app.use(express.static(PUBLIC_DIR, {
    setHeaders(res, file) {
      const folder = path.relative(PUBLIC_DIR, file).split(path.sep)[0];
      if (path.basename(file) === 'sw.js') {
        // browsers must always look for a new service worker (and take it, not an old cached copy)
        res.setHeader('Cache-Control', 'no-cache');
      } else if (Object.hasOwn(STATIC_MAX_AGE, folder)) {
        res.setHeader('Cache-Control', `public, max-age=${STATIC_MAX_AGE[folder]}`);
      }
    },
  }));
  // SPA fallback for client-side routes; a path with a file extension is a missing asset, not a route
  app.get(/^\/(?!api(?:\/|$)).*/, (req, res, next) => {
    if (path.extname(req.path)) return next();
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });
  app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

  app.use(errorHandler);
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const seeded = seedOwner();
  if (seeded) {
    console.log(ownerBanner(seeded));
  }
  purgeExpiredSessions();
  setInterval(purgeExpiredSessions, 60 * 60 * 1000).unref();
  const { port, host } = resolveListen();
  createApp().listen(port, host, () => {
    console.log(`Tessera is running on http://${host || 'localhost'}:${port}`);
    console.log('Note: Camera access in browser requires HTTPS or localhost.');
  });
}
