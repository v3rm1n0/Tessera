import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../server/migrate.js';

const ROOT = new URL('..', import.meta.url).pathname;
const SCRIPTS = ['deploy/migrate.sh', 'deploy/update.sh'];
const MIGRATE = path.join(ROOT, 'deploy/migrate.sh');
const UPDATE = path.join(ROOT, 'deploy/update.sh');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-ops-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
const fresh = () => {
  const dir = path.join(tmp, `case-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

function run(script, args, { env = {}, cwd = ROOT, input = '' } = {}) {
  const result = spawnSync('bash', [script, ...args], {
    cwd, input, encoding: 'utf8', env: { ...process.env, ...env },
  });
  return { code: result.status, out: result.stdout + result.stderr };
}

/** A small executable shim on a PATH folder, e.g. a fake `systemctl` that logs its arguments. */
function shim(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return dir;
}

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A database migrated only up to 010, the state of an install before this release. */
function dbAt010(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'tessera.db'));
  db.exec(`CREATE TABLE schema_migrations (
    id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000))`);
  for (const migration of MIGRATIONS.slice(0, 10)) {
    migration.up(db);
    db.prepare('INSERT INTO schema_migrations (id) VALUES (?)').run(migration.id);
  }
  db.prepare("INSERT INTO events (name) VALUES ('Sommerfest')").run();
  db.close();
  return path.join(dataDir, 'tessera.db');
}

const appliedIds = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map(r => r.id);
  } finally {
    db.close();
  }
};

/** Environment that keeps migrate.sh away from /etc and /var/lib. */
function migrateEnv(dir) {
  const dataDir = path.join(dir, 'data');
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  return {
    dataDir, tmpDir,
    backupDir: path.join(dir, 'backups'),
    env: {
      TESSERA_ENV_FILE: '/dev/null',
      DATA_DIR: dataDir,
      BACKUP_DIR: path.join(dir, 'backups'),
      APP_DIR: ROOT,
      TMPDIR: tmpDir,
    },
  };
}

test('every script has an env shebang, strict mode, no absolute tool paths, and passes bash -n', () => {
  for (const name of SCRIPTS) {
    const file = path.join(ROOT, name);
    const [shebang, ...rest] = fs.readFileSync(file, 'utf8').split('\n');
    assert.equal(shebang, '#!/usr/bin/env bash', name);
    assert.ok(rest.includes('set -euo pipefail'), `${name} sets -euo pipefail`);
    const absolute = rest.find(line => /(^|[^\w./-])\/(usr\/)?(local\/)?s?bin\//.test(line));
    assert.equal(absolute, undefined, `${name} uses an absolute tool path`);
    assert.ok(fs.statSync(file).mode & 0o100, `${name} is executable`);
    const syntax = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
});

test('migrate.sh --check rehearses on a copy and leaves the real db untouched', () => {
  const { dataDir, backupDir, tmpDir, env } = migrateEnv(fresh());
  const dbFile = dbAt010(dataDir);
  const before = sha(dbFile);

  const { code, out } = run(MIGRATE, ['--check'], { env });
  assert.equal(code, 0, out);
  const backup = out.match(/^backup: (.+)$/m)?.[1];
  assert.ok(backup, `no backup line in:\n${out}`);
  assert.equal(path.dirname(backup), backupDir);
  assert.ok(fs.existsSync(backup));
  assert.match(out, /011-section-capacity/);
  assert.match(out, /013-stations-and-client-ids/);

  assert.ok(!appliedIds(dbFile).includes('011-section-capacity'));
  assert.equal(sha(dbFile), before);
  assert.ok(!appliedIds(backup).includes('011-section-capacity'), 'the backup itself is not migrated');
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'the rehearsal folder is cleaned up');
});

test('migrate.sh migrates for real without --check', () => {
  const { dataDir, backupDir, env } = migrateEnv(fresh());
  const dbFile = dbAt010(dataDir);

  const { code, out } = run(MIGRATE, [], { env });
  assert.equal(code, 0, out);
  const ids = appliedIds(dbFile);
  for (const id of ['011-section-capacity', '012-validity-windows', '013-stations-and-client-ids']) {
    assert.ok(ids.includes(id), `${id} applied`);
  }
  assert.equal(fs.readdirSync(backupDir).filter(f => /^tessera-\d{8}-\d{6}\.db$/.test(f)).length, 1);

  const again = run(MIGRATE, [], { env });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /^backup: /m);
  assert.match(again.out, /no pending migrations/i);
});

test('migrate.sh restores the backup when the real run fails', () => {
  const dir = fresh();
  const { dataDir, env } = migrateEnv(dir);
  const dbFile = dbAt010(dataDir);

  // an app copy whose migration passes the rehearsal but breaks the real database, then fails
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'package.json'), '{ "type": "module" }\n');
  fs.copyFileSync(path.join(ROOT, 'server/backup.js'), path.join(appDir, 'server/backup.js'));
  fs.writeFileSync(path.join(appDir, 'server/migrate.js'), `
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
export const MIGRATIONS = [{ id: '999-breaks-for-real' }];
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = path.join(process.env.DATA_DIR, 'tessera.db');
  if (process.env.DATA_DIR === process.env.FAIL_IN) {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE half_done (x)');
    db.close();
    fs.writeFileSync(file + '-wal', 'junk');
    console.error('Migration 999-breaks-for-real failed: boom');
    process.exit(1);
  }
  console.log('Applied 1 migration:\\n  ✓ 999-breaks-for-real');
}
`);
  const log = path.join(dir, 'systemctl.log');
  const bin = shim(path.join(dir, 'bin'), 'systemctl', `echo "$*" >> ${JSON.stringify(log)}`);

  const { code, out } = run(MIGRATE, [], {
    env: { ...env, APP_DIR: appDir, FAIL_IN: dataDir, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(code, 1, out);
  const backup = out.match(/^backup: (.+)$/m)?.[1];
  assert.ok(backup, out);
  assert.ok(fs.existsSync(log), `systemctl was not called:\n${out}`);
  assert.match(fs.readFileSync(log, 'utf8'), /^stop tessera$/m);
  assert.equal(sha(dbFile), sha(backup), 'the backup is back in place');
  assert.ok(!fs.existsSync(`${dbFile}-wal`) && !fs.existsSync(`${dbFile}-shm`));
});

test('migrate.sh rejects an unknown option', () => {
  const { env } = migrateEnv(fresh());
  const { code, out } = run(MIGRATE, ['--bogus'], { env });
  assert.equal(code, 2);
  assert.match(out, /usage/i);
});

/** PATH with a `curl` that only records being called, so a test can never reach the network. */
function offlinePath(dir) {
  const log = path.join(dir, 'curl.log');
  const bin = shim(path.join(dir, 'bin'), 'curl', `echo "$*" >> ${JSON.stringify(log)}; exit 22`);
  return { log, PATH: `${bin}:${process.env.PATH}` };
}

test('update.sh --help works without root', () => {
  const dir = fresh();
  const { log, PATH } = offlinePath(dir);
  const { code, out } = run(UPDATE, ['--help'], { env: { PATH, INSTALL_DIR: path.join(dir, 'opt') } });
  assert.equal(code, 0, out);
  assert.match(out, /usage: deploy\/update\.sh/i);
  assert.match(out, /--rollback/);
  assert.ok(!fs.existsSync(log), 'no download');
});

test('update.sh refuses to run without root', { skip: process.getuid?.() === 0 && 'running as root' }, () => {
  const dir = fresh();
  const { log, PATH } = offlinePath(dir);
  const { code, out } = run(UPDATE, ['v9.9.9'], { env: { PATH, INSTALL_DIR: path.join(dir, 'opt') } });
  assert.notEqual(code, 0);
  assert.match(out, /root/);
  assert.ok(!fs.existsSync(log), 'no download');
  assert.deepEqual(fs.readdirSync(dir), ['bin']);
});

test('update.sh refuses a malformed tag before using it', () => {
  const dir = fresh();
  const { log, PATH } = offlinePath(dir);
  for (const tag of ['v1.2', '1.2.3', 'v1.2.3-rc1', 'v1.2.3/../../x', 'v1.2.3;id']) {
    const { code, out } = run(UPDATE, [tag], { env: { PATH, INSTALL_DIR: path.join(dir, 'opt') } });
    assert.equal(code, 2, `${tag}: ${out}`);
    assert.match(out, /vX\.Y\.Z/, tag);
  }
  const both = run(UPDATE, ['--rollback', 'v1.2.3'], { env: { PATH } });
  assert.equal(both.code, 2, both.out);
  assert.ok(!fs.existsSync(log), 'no download');
});
