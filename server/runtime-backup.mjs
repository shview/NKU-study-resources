import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { Transform } from 'node:stream';
import Database from 'better-sqlite3';
import { digest, durableWrite, privateDir, syncDir } from './durable-log.mjs';
import { DeletionLedger, DELETION_LEDGER_FORMAT, DELETION_LEDGER_FILENAME, assertIndependentLedgerDirectory,
  readRuntimeDeletionBinding, validateDeletionLedgerHead } from './deletion-ledger.mjs';

export class SnapshotGate {
  constructor() { this.active = 0; this.locked = false; this.waiters = new Set(); }
  enter() {
    if (this.locked) throw Object.assign(new Error('正在制作一致性备份，请稍后重试。'), { statusCode: 503, code: 'BACKUP_BUSY' });
    this.active++;
    let done = false;
    return () => { if (done) return; done = true; this.active--; for (const wake of this.waiters) wake(); };
  }
  async capture(operation, timeoutMs = 30000) {
    if (this.locked) throw Object.assign(new Error('Backup is already running'), { statusCode: 409, code: 'BACKUP_BUSY' });
    this.locked = true;
    try {
      if (this.active) await new Promise((resolve, reject) => {
        const wake = () => { if (!this.active) { clearTimeout(timer); this.waiters.delete(wake); resolve(); } };
        const timer = setTimeout(() => { this.waiters.delete(wake); reject(new Error('Snapshot drain timed out')); }, timeoutMs);
        this.waiters.add(wake); wake();
      });
      return await operation();
    } finally { this.locked = false; }
  }
}

function safeName(name) {
  if (typeof name !== 'string' || !name || name.startsWith('/') || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe backup entry');
  return name;
}
function fileEntry(name, bytes) { return { name: safeName(name), bytes: bytes.length, sha256: digest(bytes), base64: bytes.toString('base64') }; }
function refuseRecoveryArtifact(name, bytes) {
  const base = path.posix.basename(name).normalize('NFC').toLowerCase();
  if (base === DELETION_LEDGER_FILENAME) throw Object.assign(new Error('Snapshot cannot contain an authoritative deletion ledger'), { code: 'BACKUP_CONTAINS_DELETION_LEDGER' });
  if (['restore-result.json', 'restore-deletion-proof.json', 'restore-deletion-replay-jobs.json', '.restore-quarantine'].includes(base)) {
    throw Object.assign(new Error('Snapshot cannot supply recovery evidence or quarantine markers'), { code: 'BACKUP_CONTAINS_RECOVERY_ARTIFACT' });
  }
  let json;
  if (name.toLowerCase().endsWith('.json')) json = JSON.parse(bytes.toString('utf8'));
  else if (name !== 'state.sqlite') {
    try { json = JSON.parse(bytes.toString('utf8')); } catch { /* Plain private configuration need not be JSON. */ }
  }
  if (json?.format === DELETION_LEDGER_FORMAT) throw Object.assign(new Error('Snapshot cannot contain an authoritative deletion ledger'), { code: 'BACKUP_CONTAINS_DELETION_LEDGER' });
}
function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT COUNT(*) n FROM "${name.replaceAll('"', '""')}"`).get().n]));
}
function validateDatabase(bytes, counts, checkpoint) {
  // A serialized WAL-mode database cannot be deserialized as an in-memory DB
  // by SQLite. Validate on private disk, without copying the live main file.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nku-backup-check-'));
  const file = path.join(directory, 'state.sqlite');
  let restored;
  try {
    durableWrite(file, bytes);
    restored = new Database(file);
    if (restored.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('SQLite integrity check failed');
    if (JSON.stringify(tableCounts(restored)) !== JSON.stringify(counts)) throw new Error('SQLite table counts differ');
    const binding = readRuntimeDeletionBinding(restored);
    if (binding && !checkpoint) throw Object.assign(new Error('Bound runtime backup requires a deletion ledger checkpoint'), { code: 'BACKUP_LEDGER_HEAD_REQUIRED' });
    if (checkpoint && (!binding || binding.lineage !== checkpoint.lineage)) throw Object.assign(new Error('Backup deletion ledger lineage differs from SQLite binding'), { code: 'BACKUP_LEDGER_LINEAGE_MISMATCH' });
  } finally { restored?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
}

// Called with the process request gate held and JSON mutation queues drained.
// Synchronous serialization sees committed WAL contents and cannot interleave with
// other JavaScript work. Production must retain the existing single-process setup.
export function captureRuntime({ db, dataDir, deletionLedger, extraFiles = {}, requiredFiles = [], fault = () => {} }) {
  const binding = readRuntimeDeletionBinding(db);
  let checkpoint = null;
  if (binding || deletionLedger) {
    if (!(deletionLedger instanceof DeletionLedger)) throw Object.assign(new Error('Independent deletion ledger is required for this bound runtime'), { code: 'DELETION_LEDGER_REQUIRED' });
    assertIndependentLedgerDirectory({ directory: deletionLedger.directory, dataDir });
    checkpoint = deletionLedger.head();
    if (!binding || binding.lineage !== checkpoint.lineage) throw Object.assign(new Error('Runtime deletion ledger binding differs'), { code: 'RUNTIME_LEDGER_LINEAGE_MISMATCH' });
  }
  for (const name of requiredFiles) if (!fs.existsSync(path.join(dataDir, name))) throw new Error(`Required runtime file missing: ${name}`);
  for (const directory of ['.publish-journal', '.manifest-journal']) {
    if (fs.existsSync(path.join(dataDir, directory)) && fs.readdirSync(path.join(dataDir, directory)).length) throw new Error('Unresolved publication journal; backup incomplete');
  }
  const files = [];
  const walk = (directory, relative = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const relativeName = relative ? `${relative}/${name}` : name;
      if (['private-backups', '.restore-quarantine'].includes(relativeName)) continue;
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('Symlink in runtime data; backup refused');
      if (stat.isDirectory()) walk(file, relativeName);
      else if (name.toLowerCase().endsWith('.json') || name === '.nkustudy-data-root') {
        const bytes = fs.readFileSync(file);
        refuseRecoveryArtifact(`data/${relativeName}`, bytes);
        files.push(fileEntry(`data/${relativeName}`, bytes));
      }
    }
  };
  const counts = tableCounts(db);
  const sqlite = db.serialize();
  validateDatabase(sqlite, counts, checkpoint);
  files.push(fileEntry('state.sqlite', sqlite));
  fault('afterSqlite');
  walk(dataDir);
  for (const name of requiredFiles) {
    if (!files.some(entry => entry.name === `data/${name}`)) throw Object.assign(new Error('Required runtime file was not captured with its exact name'), { code: 'BACKUP_REQUIRED_FILE_NOT_CAPTURED' });
  }
  for (const [name, file] of Object.entries(extraFiles)) {
    if (deletionLedger && path.resolve(file) === deletionLedger.filePath) throw Object.assign(new Error('Deletion ledger must remain outside backup configuration'), { code: 'BACKUP_CONTAINS_DELETION_LEDGER' });
    files.push(fileEntry(`config/${safeName(name)}`, fs.readFileSync(file)));
  }
  if (new Set(files.map(file => file.name)).size !== files.length) throw new Error('Duplicate backup file');
  const snapshot = { format: 'nkustudy-runtime-v2', createdAt: new Date().toISOString(), complete: true,
    scope: 'SQLite and runtime JSON, private configuration, local audit archives and replay queues',
    externalAssetsIncluded: false, tables: counts, files, deletionLedgerHead: checkpoint };
  if (checkpoint && JSON.stringify(deletionLedger.head()) !== JSON.stringify(checkpoint)) throw Object.assign(new Error('Deletion ledger changed during snapshot capture'), { code: 'LEDGER_CHANGED_DURING_CAPTURE' });
  verifySnapshot(snapshot);
  return snapshot;
}
export function verifySnapshot(snapshot) {
  if (snapshot?.format !== 'nkustudy-runtime-v2' || snapshot.complete !== true || !Array.isArray(snapshot.files)) throw new Error('Incomplete or unsupported backup');
  const seen = new Set();
  const portablePaths = new Map();
  const checkpoint = snapshot.deletionLedgerHead == null ? null : validateDeletionLedgerHead(snapshot.deletionLedgerHead);
  for (const entry of snapshot.files) {
    safeName(entry.name);
    if (entry.name !== 'state.sqlite' && !entry.name.startsWith('data/') && !entry.name.startsWith('config/')) throw Object.assign(new Error('Backup entry is outside runtime scope'), { code: 'BACKUP_ENTRY_OUTSIDE_SCOPE' });
    if (seen.has(entry.name)) throw new Error('Duplicate backup entry'); seen.add(entry.name);
    // A snapshot must not change meaning on a case-insensitive or Unicode-
    // normalizing filesystem. Check every ancestor as well as the final file.
    const parts = entry.name.split('/');
    for (let index = 1; index <= parts.length; index++) {
      const raw = parts.slice(0, index).join('/');
      const folded = raw.normalize('NFC').toLowerCase();
      const file = index === parts.length;
      const previous = portablePaths.get(folded);
      if (previous && (previous.raw !== raw || previous.file !== file)) throw Object.assign(new Error('Backup paths collide on a portable filesystem'), { code: 'BACKUP_PATH_COLLISION' });
      portablePaths.set(folded, { raw, file });
    }
    const bytes = Buffer.from(entry.base64, 'base64');
    if (bytes.length !== entry.bytes || digest(bytes) !== entry.sha256) throw new Error('Backup checksum mismatch');
    refuseRecoveryArtifact(entry.name, bytes);
  }
  const state = snapshot.files.find(file => file.name === 'state.sqlite');
  if (!state) throw new Error('Missing SQLite snapshot');
  validateDatabase(Buffer.from(state.base64, 'base64'), snapshot.tables, checkpoint);
  return snapshot;
}
export function encryptSnapshot(snapshot, password) {
  if (typeof password !== 'string' || password.length < 16) throw new Error('备份加密口令至少需要16个字符；未配置时不生成完整备份。');
  verifySnapshot(snapshot);
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', scryptSync(password, salt, 32), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot)), cipher.final()]);
  return Buffer.from(JSON.stringify({ format: 'nkustudy-encrypted-v2', kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }));
}
export function decryptSnapshot(bytes, password) {
  const value = JSON.parse(bytes);
  if (value.format !== 'nkustudy-encrypted-v2' || value.kdf !== 'scrypt') throw new Error('Unsupported encrypted backup');
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(password, Buffer.from(value.salt, 'base64'), 32), Buffer.from(value.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  return verifySnapshot(JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.ciphertext, 'base64')), decipher.final()])));
}
export function pruneEncryptedBackups({ directory, password, now = Date.now(), keepDays = 400 }) {
  if (keepDays < 400) throw new Error('S2 backup retention cannot be shortened before the retention decision');
  let removed = 0;
  for (const name of fs.readdirSync(directory).filter(name => /^runtime-.*\.json\.enc$/.test(name))) {
    const file = path.join(directory, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('Unsafe backup archive');
    const snapshot = decryptSnapshot(fs.readFileSync(file), password);
    const created = Date.parse(snapshot.createdAt);
    if (!Number.isFinite(created)) throw new Error('Invalid backup timestamp');
    if (created < now - keepDays * 86400000) { fs.unlinkSync(file); syncDir(directory); removed++; }
  }
  return removed;
}

export const ENCRYPTED_BACKUP_NAME = /^runtime-[a-zA-Z0-9._-]+\.json\.enc$/;

// 只在内存里加密。要不要在服务器本地留一份，由调用方在异地副本验证之后决定。
export function encryptBackup(snapshot, password) {
  const bytes = encryptSnapshot(snapshot, password);
  return { name: `runtime-${snapshot.createdAt.replaceAll(':', '-')}-${randomBytes(4).toString('hex')}.json.enc`, bytes, sha256: digest(bytes), complete: true };
}

// 把已在内存里的加密备份写到本地目录，并从磁盘读回验证。name 只接受加密备份的固定命名。
export function writeEncryptedBackup({ name, bytes, password, directory, fault }) {
  if (typeof name !== 'string' || !ENCRYPTED_BACKUP_NAME.test(name)) throw new Error('Unsafe backup archive name');
  privateDir(directory);
  const file = path.join(directory, name);
  durableWrite(file, bytes, fault);
  decryptSnapshot(fs.readFileSync(file), password);
  return { file, bytes, sha256: digest(bytes), complete: true };
}

export function saveEncryptedBackup({ snapshot, password, directory, fault }) {
  const archive = encryptBackup(snapshot, password);
  return writeEncryptedBackup({ ...archive, password, directory, fault });
}

// 传输时限按字节数估算。主站服务器的出口带宽很小（2026-12-06 实测到 123 云盘约 0.4MB/s），
// 固定 30 秒连一份日常备份都传不完；按 0.2MB/s 的下限留出时间，再加 30 秒余量，单次传输最长 60 分钟。
export const TRANSFER_FLOOR_BYTES_PER_SECOND = 200000;
export function transferTimeoutMs(bytes, { minimum = 30000, maximum = 60 * 60 * 1000 } = {}) {
  const size = Number(bytes) > 0 ? Number(bytes) : 0;
  return Math.min(maximum, Math.max(minimum, Math.ceil(size / TRANSFER_FLOOR_BYTES_PER_SECOND) * 1000 + 30000));
}

// 边流动边算 SHA-256 和字节数，连续 idleMs 没有数据经过就报停顿。来源出错时输出流随之出错，不会悬着等超时。
export function meterStream(source, { idleMs = 60000 } = {}) {
  const hash = createHash('sha256');
  let length = 0;
  const meter = new Transform({
    transform(chunk, encoding, callback) { length += chunk.length; hash.update(chunk); timer.refresh(); callback(null, chunk); },
    flush(callback) { clearTimeout(timer); callback(); },
  });
  const timer = setTimeout(() => meter.destroy(Object.assign(new Error('Transfer stalled'), { code: 'BACKUP_TRANSFER_STALLED' })), idleMs);
  // 输出流提前关掉时把来源也关掉，不给对象存储的连接留着不放。
  meter.once('close', () => { clearTimeout(timer); source.destroy?.(); });
  source.once('error', error => meter.destroy(error));
  source.pipe(meter);
  return { stream: meter, digest: () => hash.digest('hex'), length: () => length };
}

// 大文件传输用 http 模块而不是 fetch：带明确的 Content-Length 流式发送，整个文件不进内存。
// 连续 idleMs 没有数据、总用时超过 timeoutMs、或来源的字节数与 byteLength 对不上，都中断。
// 解析为响应对象，由调用方读完正文；出错时只带固定的错误码，不带地址或凭据。
export function openTransfer(url, { method = 'GET', headers = {}, byteLength, source, timeoutMs, idleMs = 60000 }) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) return Promise.reject(Object.assign(new Error('Unsupported transfer protocol'), { code: 'BACKUP_TRANSFER_PROTOCOL' }));
  const transport = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(target, { method, headers: byteLength == null ? headers : { ...headers, 'content-length': String(byteLength) } });
    // 我们这边主动中断连接的原因。连接断开时响应流上抛出的是通用的 aborted，把它挂到 cause 上，看得出是停顿还是超时。
    let failure = null;
    const abort = code => { failure = Object.assign(new Error(code), { code }); request.destroy(failure); };
    const overall = setTimeout(() => abort('BACKUP_TRANSFER_TIMEOUT'), timeoutMs);
    const settle = () => { clearTimeout(overall); request.setTimeout(0); };
    request.setTimeout(idleMs, () => abort('BACKUP_TRANSFER_STALLED'));
    request.on('error', error => { settle(); source?.destroy(); reject(error); });
    request.once('response', response => {
      response.once('end', settle); response.once('close', settle);
      response.on('error', error => { if (failure && error !== failure) error.cause = failure; });
      source?.destroy();
      resolve(response);
    });
    if (!source) { request.end(); return; }
    let sent = 0;
    source.on('data', chunk => { sent += chunk.length; if (!request.write(chunk)) source.pause(); });
    request.on('drain', () => source.resume());
    source.once('end', () => { if (sent === byteLength) request.end(); else abort('BACKUP_TRANSFER_SIZE_MISMATCH'); });
    source.once('error', error => request.destroy(error));
  });
}

// 大对象不整体放进内存：来源流一边流向 put 一边算摘要，put 完成后再从 get 读回流算摘要，两边一致才算通过。
// 读回阶段不管因为什么断了（停顿、超时、对端提前关闭），都按“读回失败”报，原因挂在 cause 上。
export async function verifiedUploadStream({ source, put, get }) {
  const sent = meterStream(source);
  try {
    await put(sent.stream);
  } catch (error) {
    // 上传没成功：把来源关掉，不给对象存储的连接留着不放。
    sent.stream.destroy();
    throw error;
  }
  const sha256 = sent.digest();
  const received = meterStream(await get());
  try {
    for await (const chunk of received.stream) { /* 读到底 */ }
  } catch (error) {
    throw Object.assign(new Error('Remote backup readback failed'), { code: 'BACKUP_READBACK_FAILED', cause: error.cause && typeof error.cause === 'object' ? error.cause : error });
  }
  if (received.length() !== sent.length() || received.digest() !== sha256) throw new Error('Remote backup readback checksum mismatch');
  return { verified: true, sha256 };
}

// 地址是不是本机或内网：IPv4 的未指定、私有、环回、链路本地、运营商级 NAT、组播段，IPv6 的未指定、环回、
// 唯一本地、链路本地，以及嵌在 IPv6 里的上述 IPv4 地址。认不出的格式一律当作不安全。
export function isPrivateAddress(address) {
  const value = String(address ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(value)) {
    const [first, second] = value.split('.').map(Number);
    return first === 0 || first === 10 || first === 127 || first >= 224 || (first === 169 && second === 254)
      || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127);
  }
  if (net.isIPv6(value)) {
    if (value === '::' || value === '::1') return true;
    const embedded = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (embedded) return isPrivateAddress(embedded[1]);
    const first = parseInt(value.split(':')[0], 16) || 0;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return true;
}

// Recovery never overwrites a live data directory. Restored credentials/sessions
// cannot go live until the operator reconciles post-snapshot account changes.
export function restoreSnapshot({ snapshot, destination, fault = () => {} }) {
  verifySnapshot(snapshot);
  if (fs.existsSync(destination)) throw new Error('Restore destination must not exist');
  privateDir(destination);
  durableWrite(path.join(destination, '.restore-quarantine'), 'Offline recovery only. Reconcile post-snapshot deletions/account status before production activation.\n');
  try {
    for (const entry of snapshot.files) { fault('beforeFile'); durableWrite(path.join(destination, entry.name), Buffer.from(entry.base64, 'base64')); }
    const db = new Database(path.join(destination, 'state.sqlite'));
    try {
      db.pragma('journal_mode = DELETE');
      const tables = new Set(Object.keys(snapshot.tables));
      for (const table of ['admin_sessions', 'mp_auth_tokens', 'web_login_tickets']) if (tables.has(table)) db.exec(`DELETE FROM ${table}`);
      if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Restored SQLite failed integrity check');
    } finally { db.close(); }
    // Both common DATA_DIR layouts fail closed until deliberate reconciliation.
    if (fs.existsSync(path.join(destination, 'data'))) durableWrite(path.join(destination, 'data', '.restore-quarantine'), 'Recovery reconciliation required\n');
    const result = { restored: true, quarantined: true, files: snapshot.files.length, originalTables: snapshot.tables, sessionsRevoked: true,
      snapshotCreatedAt: snapshot.createdAt, backupDeletionLedgerHead: snapshot.deletionLedgerHead ?? null,
      deletionReplayVerified: false, externalFreshnessVerified: false };
    durableWrite(path.join(destination, 'restore-result.json'), JSON.stringify(result, null, 2));
    syncDir(destination);
    return result;
  } catch (error) { throw Object.assign(error, { restoreIncomplete: true }); }
}

export async function verifiedUpload(bytes, { put, get }) {
  await put(bytes);
  const received = await get();
  if (!Buffer.isBuffer(received) || digest(received) !== digest(bytes)) throw new Error('Remote backup readback checksum mismatch');
  return { verified: true, sha256: digest(bytes) };
}
