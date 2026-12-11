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
const SCRIPTS = ['deploy/migrate.sh', 'deploy/update.sh', 'scripts/release.sh'];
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

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repo on main, in sync with a local bare "origin", holding a copy of release.sh and a `bun` shim. */
function releaseRepo() {
  const dir = fresh();
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', repo);
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts/release.sh'), path.join(repo, 'scripts/release.sh'));
  fs.writeFileSync(path.join(repo, 'package.json'),
    '{\n  "name": "fixture",\n  "version": "1.5.0",\n  "scripts": {\n    "test": "true"\n  }\n}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'chore: initial');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  const bunLog = path.join(dir, 'bun.log');
  const bin = shim(path.join(dir, 'bin'), 'bun', `echo "$*" >> ${JSON.stringify(bunLog)}`);
  const release = (args, input = '') => run(path.join(repo, 'scripts/release.sh'), args, {
    cwd: repo, input, env: { ...GIT_ENV, PATH: `${bin}:${process.env.PATH}` },
  });
  return { repo, origin, bunLog, release };
}

test('release.sh refuses off main', () => {
  const { repo, bunLog, release } = releaseRepo();
  git(repo, 'switch', '-q', '-c', 'feature');
  const { code, out } = release(['patch']);
  assert.notEqual(code, 0);
  assert.match(out, /on main/);
  assert.ok(!fs.existsSync(bunLog), 'no install or tests ran');
});

test('release.sh refuses a dirty tree, an unpushed main, and an existing tag', () => {
  const { repo, release } = releaseRepo();

  fs.writeFileSync(path.join(repo, 'stray.txt'), 'x');
  let result = release(['patch']);
  assert.notEqual(result.code, 0);
  assert.match(result.out, /not clean/);
  fs.rmSync(path.join(repo, 'stray.txt'));

  git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: local only');
  result = release(['patch']);
  assert.notEqual(result.code, 0);
  assert.match(result.out, /origin\/main/);
  git(repo, 'push', '-q', 'origin', 'main');

  git(repo, 'tag', 'v1.5.1');
  result = release(['patch']);
  assert.notEqual(result.code, 0);
  assert.match(result.out, /v1\.5\.1 already exists/);
});

test('release.sh refuses a bad version argument', () => {
  const { release } = releaseRepo();
  for (const arg of ['feature', '1.6', '1.6.0.1', 'v1.6.0', '01.6.0']) {
    const { code, out } = release([arg]);
    assert.equal(code, 2, `${arg}: ${out}`);
  }
  assert.equal(release([]).code, 2);
  for (const arg of ['1.5.0', '1.4.9']) {
    const { code, out } = release([arg]);
    assert.notEqual(code, 0, arg);
    assert.match(out, /greater than 1\.5\.0/, arg);
  }
});

test('release.sh --dry-run installs and tests but changes nothing', () => {
  const { repo, origin, bunLog, release } = releaseRepo();
  const head = git(repo, 'rev-parse', 'HEAD');
  const packageJson = fs.readFileSync(path.join(repo, 'package.json'), 'utf8');

  const { code, out } = release(['--dry-run', 'minor']);
  assert.equal(code, 0, out);
  assert.match(out, /1\.5\.0 -> 1\.6\.0/);
  assert.match(out, /chore: bump version to 1\.6\.0/);
  assert.deepEqual(fs.readFileSync(bunLog, 'utf8').trim().split('\n'), ['install --frozen-lockfile', 'run test']);

  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), packageJson);
  assert.equal(git(repo, 'tag', '--list'), '');
  assert.equal(git(origin, 'rev-parse', 'main'), head);
  assert.equal(git(origin, 'tag', '--list'), '');
});

/** The env-file parser as written in a script, from its name to the closing brace. */
const envParser = file => fs.readFileSync(path.join(ROOT, file), 'utf8').match(/^env_file_value\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];

test('migrate.sh reads a systemd env file without running it', () => {
  const dir = fresh();
  const { dataDir, backupDir, env } = migrateEnv(dir);
  dbAt010(dataDir);
  const envFile = path.join(dir, 'env');
  fs.writeFileSync(envFile, [
    '# Tessera settings',
    '; also a comment',
    '',
    'OWNER_PASSWORD=ab$cd',
    'OTHER=two words',
    `DATA_DIR=${path.join(dir, 'not-this-one')}`,
    `  DATA_DIR = "${dataDir}"  `,
    `BACKUP_DIR='${backupDir}'`,
  ].join('\n'));

  const { code, out } = run(MIGRATE, ['--check'], {
    env: { ...env, TESSERA_ENV_FILE: envFile, DATA_DIR: path.join(dir, 'caller'), BACKUP_DIR: path.join(dir, 'caller') },
  });
  assert.equal(code, 0, out);
  assert.equal(path.dirname(out.match(/^backup: (.+)$/m)?.[1] ?? ''), backupDir, out);
  assert.match(out, new RegExp(`backing up ${dataDir}/tessera\\.db`));
});

test('migrate.sh fails loudly on an env file it cannot read', { skip: process.getuid?.() === 0 && 'running as root' }, () => {
  const dir = fresh();
  const { dataDir, env } = migrateEnv(dir);
  dbAt010(dataDir);
  const envFile = path.join(dir, 'env');
  fs.writeFileSync(envFile, `DATA_DIR=${dataDir}\n`, { mode: 0o000 });
  const { code, out } = run(MIGRATE, ['--check'], { env: { ...env, TESSERA_ENV_FILE: envFile } });
  assert.equal(code, 1, out);
  assert.match(out, /cannot read/);
});

test('migrate.sh and update.sh parse the env file with the same function', () => {
  const parser = envParser('deploy/migrate.sh');
  assert.ok(parser, 'migrate.sh has env_file_value');
  assert.equal(envParser('deploy/update.sh'), parser);

  const envFile = path.join(fresh(), 'env');
  fs.writeFileSync(envFile, '#DATA_DIR=/commented\nDATA_DIR=/first\nPORT = "3100"\nHOST=\'10.0.0.5\'\nPASSWORD=$(touch x) `id`\nDATA_DIR=/last dir');
  const value = key => {
    const result = spawnSync('bash', ['-c', `set -euo pipefail\n${parser}\nenv_file_value "$1" "$2"`, 'bash', envFile, key], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(value('DATA_DIR'), '/last dir');
  assert.equal(value('PORT'), '3100');
  assert.equal(value('HOST'), '10.0.0.5');
  assert.equal(value('PASSWORD'), '$(touch x) `id`');
  assert.equal(value('BACKUP_DIR'), '');
});
