import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { AdminAccountsStore, ADMIN_PERMISSION_POINTS, PERMISSION_SPLIT_AUDIT_ACTION, hasAdminPermission, normalizeAdminPermissions } from "../server/admin-accounts-store.mjs";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-accounts-"));
  const store = new AdminAccountsStore({ dbPath: path.join(dir, "accounts.sqlite") });
  return { store, dir };
}

test("create and verify accounts with scrypt hashes", () => {
  const { store } = tempStore();
  const account = store.create({ username: "Shview", password: "super-password-123", permissions: ADMIN_PERMISSION_POINTS });
  assert.equal(account.username, "Shview");
  assert.equal(account.enabled, true);
  assert.deepEqual(account.permissions, ADMIN_PERMISSION_POINTS);
  assert.equal(store.verify("Shview", "wrong-password-1"), null);
  const verified = store.verify("Shview", "super-password-123");
  assert.equal(verified.username, "Shview");
  assert.equal(typeof verified.lastLoginAt, "number", "verify must stamp last_login_at");
  assert.equal(verified.lastLoginAt > 0, true);
  assert.equal(store.list().length, 1);
  assert.equal(JSON.stringify(store.list()).includes("super-password-123"), false, "plaintext passwords must never be returned");
});

test("disabled accounts fail verification but keep their row", () => {
  const { store } = tempStore();
  store.create({ username: "editor1", password: "editor-password-1", permissions: ["content.read"] });
  store.updateSettings(1, { enabled: false });
  assert.equal(store.verify("editor1", "editor-password-1"), null);
  assert.equal(store.getById(1).enabled, false);
});

test("last accounts.manage holder cannot be disabled, demoted, or removed", () => {
  const { store } = tempStore();
  const superAdmin = store.create({ username: "Shview", password: "super-password-123", permissions: ADMIN_PERMISSION_POINTS });
  store.create({ username: "helper", password: "helper-password-12", permissions: ["content.read"] });
  assert.throws(() => store.updateSettings(superAdmin.id, { permissions: ["content.read"] }), /最后一个/);
  assert.throws(() => store.updateSettings(superAdmin.id, { enabled: false }), /最后一个/);
  assert.throws(() => store.remove(superAdmin.id, { actorUsername: "helper" }), /最后一个/);
  store.updateSettings(2, { permissions: ADMIN_PERMISSION_POINTS });
  assert.doesNotThrow(() => store.updateSettings(superAdmin.id, { enabled: false }), "protection lifts once another holder exists");
});

test("self deletion is rejected", () => {
  const { store } = tempStore();
  const account = store.create({ username: "Shview", password: "super-password-123", permissions: ADMIN_PERMISSION_POINTS });
  store.create({ username: "helper", password: "helper-password-12", permissions: ADMIN_PERMISSION_POINTS });
  assert.throws(() => store.remove(account.id, { actorUsername: "Shview" }), /自己/);
});

test("password policy and username policy are enforced", () => {
  const { store } = tempStore();
  assert.throws(() => store.create({ username: "a", password: "long-enough-password", permissions: ["content.read"] }), /用户名/);
  assert.throws(() => store.create({ username: "valid_user", password: "short", permissions: ["content.read"] }), /密码/);
  assert.throws(() => store.create({ username: "valid_user", password: "long-enough-password", permissions: ["not-a-permission"] }), /权限/);
});

test("setPassword clears or forces the must-change notice", () => {
  const { store } = tempStore();
  const account = store.create({ username: "editor1", password: "initial-password-1", permissions: ["content.read"], mustChangePassword: true });
  assert.equal(store.getById(account.id).mustChangePassword, true);
  store.setPassword(account.id, "replaced-password-1");
  assert.equal(store.getById(account.id).mustChangePassword, false);
  store.setPassword(account.id, "reset-password-123", { forceChangeNextLogin: true });
  assert.equal(store.getById(account.id).mustChangePassword, true);
  assert.equal(store.verify("editor1", "reset-password-123").username, "editor1");
});

test("audit entries are recorded, filtered, and trimmed", () => {
  const { store } = tempStore();
  store.audit({ username: "Shview", action: "POST /admin-api/manifest", method: "POST", path: "/admin-api/manifest", status: 200, ip: "127.0.0.1" });
  store.audit({ username: "viewer1", action: "login.failed", method: "POST", path: "/admin-api/login", status: 403, ip: "127.0.0.1" });
  const all = store.queryAudit({ page: 1, pageSize: 10 });
  assert.equal(all.total, 2);
  assert.equal(all.items[0].username, "viewer1", "newest first");
  const filtered = store.queryAudit({ username: "Shview" });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].action, "POST /admin-api/manifest");
});

test("backup export and restore round-trip accounts without passwords", () => {
  const { store, dir } = tempStore();
  store.create({ username: "Shview", password: "super-password-123", permissions: ADMIN_PERMISSION_POINTS });
  const exported = store.exportForBackup();
  assert.equal(exported.accounts.length, 1);
  assert.equal(exported.accounts[0].password_hash.startsWith("scrypt$"), true);

  const restored = new AdminAccountsStore({ dbPath: path.join(dir, "accounts-restored.sqlite") });
  restored.restoreFromBackup(exported);
  assert.equal(restored.verify("Shview", "super-password-123").username, "Shview", "hashes survive the round-trip");
});

test("normalizeAdminPermissions drops unknown points and hasAdminPermission respects enabled state", () => {
  assert.deepEqual(normalizeAdminPermissions(["content.read", "bogus", "content.read"]), ["content.read"]);
  const { store } = tempStore();
  const account = store.create({ username: "viewer1", password: "viewer-password-123", permissions: ["content.read"] });
  assert.equal(hasAdminPermission(account, "content.read"), true);
  assert.equal(hasAdminPermission(account, "content.edit"), false);
  store.updateSettings(account.id, { enabled: false });
  assert.equal(hasAdminPermission(store.getById(account.id), "content.read"), false, "disabled accounts hold no permissions");
});

test("audit batches archive only at threshold and keeps the newest rows", () => {
  const { store } = tempStore();
  store.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-accounts-batch-"));
  const archiveDir = path.join(dir, "archive");
  let archiveCalls = 0;
  const batched = new AdminAccountsStore({ dbPath: path.join(dir, "b.sqlite"), keepAuditRows: 3, archiveThreshold: 6, archiveDir, onArchive: () => { archiveCalls += 1; } });
  for (let index = 1; index <= 5; index += 1) {
    batched.audit({ username: `u${index}`, action: `act-${index}`, now: 1787000000000 + index });
  }
  assert.equal(batched.queryAudit({ pageSize: 50 }).total, 5, "below threshold nothing is archived");
  assert.equal(fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir).length : 0, 0);
  assert.equal(archiveCalls, 0);
  batched.audit({ username: "u6", action: "act-6", now: 1787000006000 });
  const remaining = batched.queryAudit({ pageSize: 50 });
  assert.equal(remaining.total, 3, "threshold keeps only the newest rows");
  assert.equal(remaining.items[0].action, "act-6");
  const files = fs.readdirSync(archiveDir);
  assert.equal(files.length, 1, "one batch file per threshold crossing");
  const payload = JSON.parse(fs.readFileSync(path.join(archiveDir, files[0]), "utf8"));
  assert.equal(payload.rows.length, 3);
  assert.deepEqual(payload.rows.map((row) => row.action), ["act-1", "act-2", "act-3"], "oldest batch is archived");
  assert.equal(archiveCalls, 1, "archive callback fires once per batch");
  batched.close();
  store.close();
});

test("opening a pre-split database carries storage.manage over to campus-network.manage exactly once and records it in the audit log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-accounts-split-"));
  const dbPath = path.join(dir, "accounts.sqlite");
  // 拆分之前的数据库：账号只认识合并权限，也没有版本记号。
  const before = new AdminAccountsStore({ dbPath });
  const legacy = ADMIN_PERMISSION_POINTS.filter((item) => item !== "campus-network.manage");
  const owner = before.create({ username: "Shview", password: "super-password-123", permissions: legacy });
  const operator = before.create({ username: "r2ops", password: "operator-password-1", permissions: ["storage.manage"] });
  const paused = before.create({ username: "pausedops", password: "operator-password-2", permissions: ["storage.manage"] });
  before.updateSettings(paused.id, { enabled: false });
  before.create({ username: "editor1", password: "editor-password-1", permissions: ["content.read", "content.edit"] });
  before.create({ username: "viewer1", password: "viewer-password-123", permissions: ["content.read"] });
  before.close();
  const raw = new Database(dbPath);
  raw.pragma("user_version = 0");
  raw.close();

  const reopened = new AdminAccountsStore({ dbPath });
  try {
    assert.deepEqual(reopened.getById(owner.id).permissions, ADMIN_PERMISSION_POINTS, "原来的全权限管理员仍然拥有全部权限点");
    assert.deepEqual(reopened.getById(operator.id).permissions, ["campus-network.manage", "storage.manage"], "只有 R2 同步权限的账号补上下载限制，不多得别的");
    assert.equal(reopened.getById(paused.id).enabled, false, "停用状态不变");
    assert.deepEqual(reopened.getById(paused.id).permissions, ["campus-network.manage", "storage.manage"]);
    assert.deepEqual(reopened.getById(4).permissions, ["content.edit", "content.read"], "与两个权限都无关的账号不动");
    assert.deepEqual(reopened.getById(5).permissions, ["content.read"]);

    const entries = reopened.queryAudit({ action: PERMISSION_SPLIT_AUDIT_ACTION, actionExact: true, pageSize: 50 });
    assert.equal(entries.total, 3, "每个被补上权限的账号各有一条审计记录");
    assert.deepEqual(entries.items.map((row) => row.target).sort(), ["Shview", "pausedops", "r2ops"]);
    for (const row of entries.items) {
      assert.equal(row.username, "system");
      const detail = JSON.parse(row.detail);
      assert.deepEqual(detail.added, ["campus-network.manage"]);
      assert.equal(detail.before.includes("campus-network.manage"), false);
      assert.equal(detail.before.includes("storage.manage"), true);
      assert.equal(row.detail.includes("password"), false, "审计记录里没有任何口令材料");
    }

    // 平移只做一次：主管理员收回之后，重启不会又补回来。
    reopened.updateSettings(operator.id, { permissions: ["storage.manage"] });
  } finally {
    reopened.close();
  }
  const again = new AdminAccountsStore({ dbPath });
  try {
    assert.deepEqual(again.getById(operator.id).permissions, ["storage.manage"], "被收回的权限不会在重启后重新出现");
    assert.equal(again.getById(owner.id).permissions.includes("campus-network.manage"), true);
    assert.equal(again.queryAudit({ action: PERMISSION_SPLIT_AUDIT_ACTION, actionExact: true }).total, 3, "不重复记录");
  } finally {
    again.close();
  }
});

test("databases created after the split store permissions exactly as requested and need no carry-over", () => {
  const { store } = tempStore();
  const operator = store.create({ username: "r2ops", password: "operator-password-1", permissions: ["storage.manage"] });
  assert.deepEqual(operator.permissions, ["storage.manage"], "新建的账号不会自动带上下载限制权限");
  assert.equal(store.queryAudit({ action: PERMISSION_SPLIT_AUDIT_ACTION, actionExact: true }).total, 0, "没有账号需要平移时不写审计");
});

test("a corrupt permissions row never blocks startup; the other accounts are still carried over", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-accounts-split-"));
  const dbPath = path.join(dir, "accounts.sqlite");
  const before = new AdminAccountsStore({ dbPath });
  before.create({ username: "r2ops", password: "operator-password-1", permissions: ["storage.manage"] });
  before.close();
  const raw = new Database(dbPath);
  raw.pragma("user_version = 0");
  raw.prepare("INSERT INTO admin_accounts(username, password_hash, permissions, created_at) VALUES ('broken', 'x', 'not json', 1)").run();
  raw.close();

  const reopened = new AdminAccountsStore({ dbPath });
  try {
    assert.deepEqual(reopened.getByUsername("r2ops").permissions, ["campus-network.manage", "storage.manage"]);
  } finally {
    reopened.close();
  }
});
