import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import Database from 'better-sqlite3';
import { ENCRYPTED_BACKUP_NAME, captureRuntime, decryptSnapshot, encryptBackup, isPrivateAddress, openTransfer, transferTimeoutMs, verifiedUploadStream, writeEncryptedBackup } from '../server/runtime-backup.mjs';
import { COURSE_SYNC_TIME_BUDGET_MS, SCHEDULED_BACKUP_RETRY_WINDOW_MS, courseSyncDeadlines, scheduledBackupShouldRetry } from '../server/backup-schedule.mjs';

function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-offsite-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('transfer timeouts grow with the size of the transfer and stay within bounds', () => {
  // 2026-12-06 实测主站到 123 云盘约 0.4MB/s：固定 30 秒连一份 46MB 的日常备份都传不完。
  assert.equal(transferTimeoutMs(0), 30000);
  assert.equal(transferTimeoutMs(-5), 30000);
  assert.equal(transferTimeoutMs('not a size'), 30000);
  assert.equal(transferTimeoutMs(46 * 1048576), Math.ceil(46 * 1048576 / 200000) * 1000 + 30000);
  assert.ok(transferTimeoutMs(46 * 1048576) > 115000, 'a 46MB backup at the measured 0.4MB/s takes about 115 seconds');
  assert.ok(transferTimeoutMs(367 * 1048576) > 15 * 60000, 'the largest course file needs about 15 minutes');
  assert.equal(transferTimeoutMs(8 * 1024 ** 3), 60 * 60 * 1000, 'a single transfer is capped at one hour');
  assert.ok(transferTimeoutMs(1024) < transferTimeoutMs(1048576) && transferTimeoutMs(1048576) < transferTimeoutMs(104857600));
});

test('an archive is encrypted in memory and reaches the local disk only when the caller decides to write it', t => {
  const dir = temporary(t), dataDir = path.join(dir, 'data'); fs.mkdirSync(dataDir);
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE mp_users(id INTEGER PRIMARY KEY, nickname TEXT); INSERT INTO mp_users VALUES (1, \'synthetic\');');
  fs.writeFileSync(path.join(dataDir, 'feedback.json'), JSON.stringify({ items: [{ id: 'synthetic-complaint', private: true }] }));
  const snapshot = captureRuntime({ db, dataDir, requiredFiles: ['feedback.json'] });
  const password = 'synthetic-backup-passphrase';
  const archive = encryptBackup(snapshot, password);
  assert.match(archive.name, ENCRYPTED_BACKUP_NAME);
  assert.equal(archive.sha256, sha256(archive.bytes));
  assert.equal(archive.file, undefined);
  assert.equal(fs.existsSync(path.join(dataDir, 'private-backups')), false, 'encrypting alone must not create the local backup directory');
  assert.equal(decryptSnapshot(archive.bytes, password).complete, true);

  const directory = path.join(dir, 'local');
  const saved = writeEncryptedBackup({ ...archive, password, directory });
  assert.equal(saved.file, path.join(directory, archive.name));
  assert.equal(fs.statSync(saved.file).mode & 0o777, 0o600);
  assert.equal(sha256(fs.readFileSync(saved.file)), archive.sha256);
  // 只有固定命名的加密备份才能写进去：清单里记下的文件名不可能指向目录之外。
  for (const name of ['../escape.json.enc', '/tmp/runtime-x.json.enc', 'runtime-a/b.json.enc', 'runtime-x.json.enc\\..', 'notes.txt', 'runtime-x.json.enc\x00.txt', '', undefined]) {
    assert.throws(() => writeEncryptedBackup({ ...archive, name, password, directory }), /Unsafe backup archive name/, String(name));
  }
  assert.deepEqual(fs.readdirSync(directory), [archive.name]);
});

test('streaming transfers send exactly the announced bytes, verify the readback, and refuse truncated, corrupt or stalled transfers', async t => {
  const store = new Map();
  const state = { mode: 'ok', hold: false };
  const hanging = new Set();
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'PUT') {
        if (state.hold) { hanging.add(res); res.on('close', () => hanging.delete(res)); return; }
        store.set(req.url, Buffer.concat(chunks)); res.writeHead(201); res.end(); return;
      }
      const body = store.get(req.url);
      if (!body) { res.writeHead(404); res.end(); return; }
      if (state.mode === 'corrupt') { res.end(Buffer.concat([body.subarray(0, 10), Buffer.from('corrupted')])); return; }
      if (state.mode === 'truncate') { res.end(body.subarray(0, body.length - 1)); return; }
      if (state.mode === 'hold') { hanging.add(res); res.on('close', () => hanging.delete(res)); res.write(body.subarray(0, 10)); return; }
      res.end(body);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const res of hanging) res.end(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/object.bin`;
  const payload = randomBytes(3 * 1048576 + 123);
  const source = () => {
    const parts = []; for (let offset = 0; offset < payload.length; offset += 65536) parts.push(payload.subarray(offset, offset + 65536));
    return Readable.from(parts);
  };
  const settle = async (response) => { response.resume(); await new Promise(resolve => { response.once('end', resolve); response.once('close', resolve); response.once('error', resolve); }); return response; };
  const put = (stream, byteLength = payload.length, options = {}) => openTransfer(url, { method: 'PUT', byteLength, source: stream, timeoutMs: 10000, idleMs: 2000, ...options }).then(settle);
  const get = (options = {}) => openTransfer(url, { timeoutMs: 10000, idleMs: 2000, ...options });
  const code = (expected) => (error) => error.code === expected;

  const result = await verifiedUploadStream({ source: source(), put, get });
  assert.deepEqual(result, { verified: true, sha256: sha256(payload) });
  assert.equal(sha256(store.get('/object.bin')), sha256(payload), 'the server received the announced bytes, not a chunked approximation');

  state.mode = 'corrupt'; await assert.rejects(verifiedUploadStream({ source: source(), put, get }), /checksum/); state.mode = 'ok';
  state.mode = 'truncate'; await assert.rejects(verifiedUploadStream({ source: source(), put, get }), /checksum/); state.mode = 'ok';
  // 来源的字节数与声明的不一致：不发结尾，直接中断，不会挂在那里等对端超时。
  await assert.rejects(put(Readable.from([payload.subarray(0, 1024)]), payload.length), code('BACKUP_TRANSFER_SIZE_MISMATCH'));
  // 对端收完之后不回应：连接上连续一段时间没有数据就中断。
  state.hold = true;
  await assert.rejects(put(source(), payload.length, { idleMs: 300 }), code('BACKUP_TRANSFER_STALLED'));
  await assert.rejects(put(source(), payload.length, { timeoutMs: 200, idleMs: 5000 }), code('BACKUP_TRANSFER_TIMEOUT'));
  state.hold = false;
  // 读回时对端发了一半不再发：不会一直等下去，按读回失败报，原因挂在 cause 上。
  state.mode = 'hold';
  await assert.rejects(verifiedUploadStream({ source: source(), put, get: () => get({ idleMs: 300 }) }), (error) => {
    assert.equal(error.code, 'BACKUP_READBACK_FAILED'); assert.equal(error.cause?.code, 'BACKUP_TRANSFER_STALLED'); return true;
  });
  state.mode = 'ok';
  // 传输出的错误只带固定的错误码，不带地址。
  await assert.rejects(openTransfer('ftp://synthetic.invalid/file', {}), code('BACKUP_TRANSFER_PROTOCOL'));
  assert.equal(JSON.stringify(result).includes(url), false);
});

test('private, loopback and unrecognised addresses are refused as redirect targets; public ones are not', () => {
  for (const address of ['127.0.0.1', '127.8.8.8', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fc00::1', 'fd12:3456::1', 'fe80::1', '[::1]', '', 'not-an-address', null, undefined]) {
    assert.equal(isPrivateAddress(address), true, String(address));
  }
  for (const address of ['1.1.1.1', '8.8.8.8', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '11.0.0.1', '223.255.255.255',
    '2606:4700::1', '::ffff:8.8.8.8', '2001:db8::1']) {
    assert.equal(isPrivateAddress(address), false, String(address));
  }
});

test('scheduled rules: course sync budgets, per-destination deadlines and the retry window', () => {
  assert.equal(COURSE_SYNC_TIME_BUDGET_MS.scheduled, 3 * 60 * 60 * 1000);
  assert.equal(COURSE_SYNC_TIME_BUDGET_MS.manual, 30 * 60 * 1000);
  const hour = 60 * 60 * 1000;
  assert.deepEqual(courseSyncDeadlines(2, { now: 1000 }), [1000 + 1.5 * hour, 1000 + 3 * hour], 'two destinations split the budget in order');
  assert.deepEqual(courseSyncDeadlines(1, { manual: true, now: 0 }), [30 * 60 * 1000]);
  assert.deepEqual(courseSyncDeadlines(0, { now: 5 }), []);
  assert.deepEqual(courseSyncDeadlines(-1, { now: 5 }), []);

  assert.equal(scheduledBackupShouldRetry({ firstFailure: null }), true, 'a day without any failure runs at the scheduled time');
  assert.equal(scheduledBackupShouldRetry({ firstFailure: 1000, now: 1000 }), true);
  assert.equal(scheduledBackupShouldRetry({ firstFailure: 1000, now: 1000 + SCHEDULED_BACKUP_RETRY_WINDOW_MS - 1 }), true);
  assert.equal(scheduledBackupShouldRetry({ firstFailure: 1000, now: 1000 + SCHEDULED_BACKUP_RETRY_WINDOW_MS }), false, 'after the window the next attempt waits for tomorrow');
  assert.equal(SCHEDULED_BACKUP_RETRY_WINDOW_MS, 5 * 60 * 60 * 1000);
});
