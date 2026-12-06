import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decryptSnapshot } from '../server/runtime-backup.mjs';

// 2026-12-06 负责人决定：备份之后不在服务器本地保留，异地要 R2 和 123 云盘。
// 主站的实际情况：出口带宽约 0.4MB/s；123 云盘把读回 302 到另一台下载主机。这里用合成的 WebDAV 服务端和
// 合成的下载主机把后一种情形摆出来，跑真实的管理服务进程（Node 与 HTTP 都是真的，只有对象存储的传输是替身）。

const root = path.resolve(import.meta.dirname, '..');
const password = 'synthetic-offsite-admin-password';
const encryptionPassword = 'synthetic-offsite-backup-password';
const older = 'runtime-2026-01-01T00-00-00-00.000Z-deadbeef.json.enc';
const olderContent = 'an older local backup that predates the decision';

test('off-site backups: no local copy once a remote copy verifies, safe readback redirects, resumable course-file sync', { timeout: 120000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nku-backup-offsite-'));
  const app = path.join(dir, 'app'), dataDir = path.join(dir, 'data'), r2Dir = path.join(dir, 'r2'), r2Log = path.join(dir, 'r2.jsonl');
  for (const folder of [app, dataDir, r2Dir]) await fs.mkdir(folder);
  await fs.cp(path.join(root, 'server'), path.join(app, 'server'), { recursive: true });
  await fs.symlink(path.join(root, 'node_modules'), path.join(app, 'node_modules'));
  await fs.writeFile(path.join(app, 'package.json'), '{"type":"module"}');
  for (const name of ['about', 'feedback', 'footer', 'guides', 'home', 'links', 'manifest', 'participate', 'reviews']) {
    await fs.copyFile(path.join(root, 'src/data/fixtures', `${name}.json`), path.join(dataDir, `${name}.json`));
  }
  await fs.writeFile(path.join(dataDir, 'notify-settings.json'), '{"enabled":false}');
  await fs.writeFile(path.join(dataDir, 'backup-settings.json'), '{"autoEnabled":false,"r2DataBackup":false,"webdavEnabled":false}');
  // 对象存储的替身：只替换这一个进程里的 S3 传输，不向 Cloudflare 发请求。
  const preload = path.join(app, 'synthetic-object-storage.mjs');
  await fs.writeFile(preload, `import fs from 'node:fs';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
const directory = process.env.OFFSITE_R2_DIR, file = (key) => directory + '/' + Buffer.from(key).toString('base64url') + '.bin';
S3Client.prototype.send = async function(command) {
  const name = command.constructor.name;
  if (name === 'ListObjectsV2Command') {
    const index = JSON.parse(fs.readFileSync(directory + '/index.json', 'utf8'));
    return { Contents: index.map(item => ({ Key: item.key, Size: item.size, ETag: '"' + item.etag + '"' })), IsTruncated: false };
  }
  if (name === 'GetObjectCommand') {
    fs.appendFileSync(process.env.OFFSITE_R2_LOG, JSON.stringify({ command: name, key: command.input.Key }) + '\\n');
    return { Body: Readable.from([fs.readFileSync(file(command.input.Key))]) };
  }
  throw new Error('Unexpected synthetic S3 command');
};
`);

  // 合成的 WebDAV 服务端。state.readback 决定怎么回应读回：直接给内容，或 302 到另一台下载主机（另一个源）。
  const objects = new Map(), log = [], servers = [];
  const state = { readback: 'direct', corrupt: false, failKey: '' };
  const authorization = `Basic ${Buffer.from('synthetic-operator:synthetic-webdav-password').toString('base64')}`;
  const cdn = http.createServer((req, res) => {
    log.push({ server: 'cdn', method: req.method, url: req.url, authorization: req.headers.authorization || '' });
    const body = objects.get(req.url.slice('/download'.length));
    if (!body) { res.writeHead(404); res.end(); return; }
    res.end(state.corrupt ? Buffer.concat([body.subarray(0, 16), Buffer.from('corrupted-by-the-download-host')]) : body);
  });
  const dav = http.createServer((req, res) => {
    log.push({ server: 'dav', method: req.method, url: req.url, authorization: req.headers.authorization || '' });
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
    if (req.method === 'PUT') {
      const chunks = []; req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        if (state.failKey && decodeURIComponent(req.url).includes(state.failKey)) { res.writeHead(500); res.end(); return; }
        objects.set(req.url, Buffer.concat(chunks)); res.writeHead(201); res.end();
      });
      return;
    }
    if (req.method === 'GET') {
      if (!objects.has(req.url)) { res.writeHead(404); res.end(); return; }
      if (state.readback === 'redirect') { res.writeHead(302, { location: `http://127.0.0.1:${cdn.address().port}/download${req.url}` }); res.end(); return; }
      res.end(objects.get(req.url));
      return;
    }
    res.writeHead(405); res.end();
  });
  servers.push(cdn, dav);
  for (const server of servers) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const reserve = http.createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NODE_ENV: 'test', DATA_DIR: dataDir, STATE_DB_PATH: path.join(dir, 'state.sqlite'),
    ADMIN_HOST: '127.0.0.1', ADMIN_PORT: String(port), ADMIN_ORIGIN: base, ADMIN_INITIAL_PASSWORD: password,
    ADMIN_SECRET_FILE: path.join(dir, 'admin-secret'), BACKUP_SECRET_FILE: path.join(dir, 'backup-secrets.json'),
    PUBLIC_DIR: path.join(dir, 'public/current'), PUBLIC_RELEASES_DIR: path.join(dir, 'public/releases') };
  let child, output = '';
  async function start() {
    output = ''; child = spawn(process.execPath, ['server/admin-server.mjs'], { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(output)), 15000);
      const collect = chunk => { output += chunk; if (output.includes('NKUStudy admin API listening')) { clearTimeout(timer); resolve(); } };
      child.stdout.on('data', collect); child.stderr.on('data', collect); child.once('exit', () => { clearTimeout(timer); reject(new Error(output)); }); });
  }
  async function stop() { if (child?.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } }
  t.after(async () => { await stop(); for (const server of servers) await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); });
  await start();
  let cookie = '';
  async function request(route, { method = 'GET', body, status = 200, binary = false } = {}) {
    const response = await fetch(base + route, { method, headers: { cookie, origin: base, 'content-type': 'application/json', 'x-nkustudy-admin-request': '1' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, `${route}: ${binary ? bytes.length : bytes.toString()}\n${output}`);
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return binary ? bytes : JSON.parse(bytes);
  }
  const settings = (data) => request('/admin-api/backup-settings', { method: 'POST', body: { data } });
  const run = (parts, status = 200) => request('/admin-api/backup-run', { method: 'POST', body: { parts }, status });
  const localDir = path.join(dataDir, 'private-backups');
  const localFiles = async () => (await fs.readdir(localDir).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))).filter(name => name.endsWith('.json.enc')).sort();
  const davUrl = `http://127.0.0.1:${dav.address().port}/private/`;
  const destination = { id: 'dav', url: davUrl, username: 'synthetic-operator', password: 'synthetic-webdav-password', enabled: true };
  const remoteRuntime = () => [...objects.entries()].filter(([key]) => key.includes('runtime-'));
  const full = { siteData: true, serverConfig: true, courseFiles: false };

  await request('/admin-api/login', { method: 'POST', body: { username: 'Shview', password } });
  await settings({ encryptionPassword, r2DataBackup: false, webdavEnabled: true, includeCourseFiles: false, keepLocalCopy: false, destinations: [destination] });
  const saved = await settings({ keepLocalCopy: false });
  assert.equal(saved.data.keepLocalCopy, false);
  assert.equal(Object.hasOwn(saved.data, 'r2BackupPrefix'), false, 'the unused legacy prefix is no longer reported');
  assert.equal(JSON.stringify(saved).includes('synthetic-webdav-password'), false);

  await t.test('no local copy is kept once a remote copy passed readback; the readback follows a cross-origin redirect without sending credentials there', async () => {
    state.readback = 'redirect'; log.length = 0;
    const result = await run(full);
    assert.equal(result.complete, true); assert.equal(result.localSkipped, true); assert.equal(result.local, null);
    assert.equal(result.webdav[0].verified, true);
    assert.deepEqual(await localFiles(), [], 'nothing is written to the server disk');
    assert.equal(remoteRuntime().length, 1);
    assert.equal(decryptSnapshot(remoteRuntime()[0][1], encryptionPassword).complete, true);
    assert.equal(log.find(entry => entry.server === 'dav' && entry.method === 'PUT').authorization, authorization, 'the WebDAV server itself receives the credentials');
    assert.equal(log.find(entry => entry.server === 'dav' && entry.method === 'GET').authorization, authorization);
    const redirected = log.filter(entry => entry.server === 'cdn');
    assert.ok(redirected.length >= 1, 'the readback went through the download host');
    for (const entry of redirected) assert.equal(entry.authorization, '', 'credentials never travel to another origin');
    assert.equal(JSON.stringify(result).includes(davUrl), false);
    assert.equal(JSON.stringify(result).includes('synthetic-webdav-password'), false);
  });

  await t.test('downloading the complete backup does not leave a file on the server either', async () => {
    const bytes = await request('/admin-api/backup?scope=all', { binary: true });
    assert.equal(decryptSnapshot(bytes, encryptionPassword).complete, true);
    assert.deepEqual(await localFiles(), []);
  });

  await t.test('when no remote copy verifies, the copy is kept locally and recorded as such', async () => {
    state.corrupt = true;
    const failed = await run(full, 409);
    assert.equal(failed.complete, false); assert.equal(failed.webdav[0].verified, false); assert.equal(failed.localSkipped, undefined);
    assert.equal(failed.local.retainedBecause, 'no off-site copy verified'); assert.equal(failed.local.verified, true);
    assert.deepEqual(await localFiles(), [failed.local.filename]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(localDir, '.offline-retained.json'), 'utf8')), { version: 1, files: [failed.local.filename] });
    state.corrupt = false;
  });

  await t.test('the next verified remote copy removes that fallback copy and nothing else', async () => {
    const [fallback] = await localFiles();
    await fs.writeFile(path.join(localDir, older), olderContent);
    const result = await run(full);
    assert.equal(result.complete, true); assert.equal(result.localSkipped, true); assert.equal(result.offlineRetainedRemoved, 1);
    await assert.rejects(fs.stat(path.join(localDir, fallback)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(localDir, older), 'utf8'), olderContent, 'backups kept before the decision are not touched');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(localDir, '.offline-retained.json'), 'utf8')), { version: 1, files: [] });
  });

  await t.test('with the default setting the local copy is still kept', async () => {
    await settings({ keepLocalCopy: true });
    const result = await run(full);
    assert.equal(result.complete, true); assert.equal(result.local.retainedBecause, undefined); assert.equal(result.localSkipped, undefined);
    assert.ok((await localFiles()).includes(result.local.filename));
    await fs.unlink(path.join(localDir, result.local.filename));
    await fs.unlink(path.join(localDir, older));
    await settings({ keepLocalCopy: false });
  });

  // ---- 课程文件同步 ----
  const stored = [
    { key: 'resources/课程A/讲义/01.pdf', bytes: Buffer.alloc(300000, 7) },
    { key: 'resources/课程A/试题/02.pdf', bytes: Buffer.alloc(200000, 9) },
    { key: 'resources/课程B/讲义/01.pdf', bytes: Buffer.alloc(100000, 5) },
    { key: 'resources/课程A/.openlist', bytes: Buffer.alloc(0) },
  ];
  const [first, second, third] = stored;
  async function writeStorage() {
    const index = [];
    for (const item of stored) {
      await fs.writeFile(path.join(r2Dir, `${Buffer.from(item.key).toString('base64url')}.bin`), item.bytes);
      index.push({ key: item.key, size: item.bytes.length, etag: `${item.bytes[0] || 0}-${item.bytes.length}` });
    }
    await fs.writeFile(path.join(r2Dir, 'index.json'), JSON.stringify(index));
  }
  const ledger = async () => JSON.parse(await fs.readFile(path.join(dataDir, 'course-file-sync.json'), 'utf8'));
  const remoteKey = (key) => `/private/course-files/${key.split('/').map(encodeURIComponent).join('/')}`;
  const davRequests = (method, text = '') => log.filter(entry => entry.server === 'dav' && entry.method === method && decodeURIComponent(entry.url).includes(text));
  const courseOnly = { siteData: false, courseFiles: true };

  await t.test('course files stream through the redirecting readback; one failing object does not stop the rest and progress is recorded right away', async () => {
    await writeStorage();
    Object.assign(env, { NODE_OPTIONS: `--import=${preload}`, OFFSITE_R2_DIR: r2Dir, OFFSITE_R2_LOG: r2Log,
      R2_ACCOUNT_ID: 'b'.repeat(32), R2_BUCKET: 'synthetic-public-resources', R2_ACCESS_KEY_ID: 'synthetic-resource-key', R2_SECRET_ACCESS_KEY: 'synthetic-resource-secret' });
    await stop(); await start();
    await settings({ keepLocalCopy: false, includeCourseFiles: true });
    state.failKey = '02.pdf'; state.readback = 'redirect'; log.length = 0;
    const result = await run({ siteData: true, serverConfig: true, courseFiles: true });
    assert.equal(result.complete, true, 'a single object that cannot be uploaded shows up in the counts; it is not a failed backup');
    assert.equal(result.localSkipped, true);
    assert.deepEqual(result.webdav[0].courseFiles, { total: 3, uploaded: 2, skipped: 0, failed: 1, deferred: 0, abandoned: 0 });
    assert.equal(objects.get(remoteKey(first.key)).equals(first.bytes), true, 'the remote copy equals the object in storage');
    assert.equal(objects.get(remoteKey(third.key)).equals(third.bytes), true);
    assert.equal(objects.has(remoteKey(stored[3].key)), false, 'OpenList placeholders are not objects');
    assert.equal(davRequests('MKCOL').filter(entry => entry.url === '/private/course-files').length, 1, 'a directory is created once per sync');
    // runtime-backups 一个，加上三个对象路径上的七个目录，各建一次。
    assert.equal(davRequests('MKCOL').length, 8);
    assert.equal(log.filter(entry => entry.server === 'cdn').some(entry => entry.authorization), false);
    const recorded = await ledger();
    assert.deepEqual(Object.keys(recorded.destinations.dav).sort(), [first.key, third.key]);
    assert.equal(recorded.failures.dav[second.key].attempts, 1);
  });

  await t.test('unchanged objects are skipped; a failing one is retried on later runs and then left alone until it changes', async () => {
    for (const expected of [2, 3]) {
      const result = await run(courseOnly);
      assert.equal(result.complete, true); assert.equal(result.webdav[0].verified, true);
      assert.deepEqual(result.webdav[0].courseFiles, { total: 3, uploaded: 0, skipped: 2, failed: 1, deferred: 0, abandoned: 0 });
      assert.equal((await ledger()).failures.dav[second.key].attempts, expected);
    }
    assert.equal(davRequests('PUT', '02.pdf').length, 3);
    const result = await run(courseOnly);
    assert.deepEqual(result.webdav[0].courseFiles, { total: 3, uploaded: 0, skipped: 2, failed: 0, deferred: 0, abandoned: 1 });
    assert.equal(davRequests('PUT', '02.pdf').length, 3, 'no further upload is attempted for the unchanged object');
    // 文件变了：重新开始计数并重试。
    second.bytes = Buffer.alloc(210000, 4);
    await writeStorage();
    const changed = await run(courseOnly);
    assert.deepEqual(changed.webdav[0].courseFiles, { total: 3, uploaded: 0, skipped: 2, failed: 1, deferred: 0, abandoned: 0 });
    assert.equal(davRequests('PUT', '02.pdf').length, 4); assert.equal((await ledger()).failures.dav[second.key].attempts, 1);
    // 远端恢复正常：传上去，并从失败记录里去掉。
    state.failKey = '';
    const recovered = await run(courseOnly);
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.webdav[0].courseFiles, { total: 3, uploaded: 1, skipped: 2, failed: 0, deferred: 0, abandoned: 0 });
    assert.equal(objects.get(remoteKey(second.key)).equals(second.bytes), true);
    assert.deepEqual((await ledger()).failures.dav, {});
    assert.deepEqual(Object.keys((await ledger()).destinations.dav).sort(), [first.key, second.key, third.key]);
  });

  await t.test('the ordinary settings file holds the new switch and drops the unused legacy field on save', async () => {
    const storedSettings = JSON.parse(await fs.readFile(path.join(dataDir, 'backup-settings.json'), 'utf8'));
    assert.equal(storedSettings.keepLocalCopy, false);
    assert.equal(Object.hasOwn(storedSettings, 'r2BackupPrefix'), false);
    assert.equal(JSON.stringify(storedSettings).includes('synthetic-webdav-password'), false);
  });
});
