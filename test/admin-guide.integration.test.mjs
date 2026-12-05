import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

// 真正起一个管理服务，走 HTTP 核对使用说明的整条链路。2026-12-05 的实机核对发现：数据目录里还没有
// admin-guide.json（从没保存过）时读取接口直接报错，「编辑」按钮出不来——只看源码的测试覆盖不到这种情况。
const projectRoot = path.resolve(import.meta.dirname, "..");
const fixtureDir = path.join(projectRoot, "src", "data", "fixtures");
const password = "isolated-admin-guide-password";

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

test("the admin guide can be read before it is ever saved, and saving it only writes the file", { timeout: 90000 }, async (t) => {
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const dataDir = await fs.mkdtemp(path.join(temporaryRoot, "nkustudy-admin-guide-"));
  const publicRoot = await fs.mkdtemp(path.join(temporaryRoot, "nkustudy-admin-guide-public-"));
  for (const name of ["about.json", "feedback.json", "footer.json", "home.json", "links.json", "manifest.json", "participate.json", "reviews.json"]) {
    await fs.copyFile(path.join(fixtureDir, name), path.join(dataDir, name));
  }
  await fs.writeFile(path.join(dataDir, "catalog.json"), JSON.stringify({
    version: 1, updated: "2026-08-22", sources: ["test"],
    courses: [{ id: "cat-test-1", name: "测试课程", aliases: [], categories: ["通识选修课"], modules: [], teachers: [], terms: ["2025-2026-1"] }],
  }), "utf8");
  const guidePath = path.join(dataDir, "admin-guide.json");
  await assert.rejects(fs.access(guidePath), "this data directory has never saved a guide");

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NODE_ENV: "test",
    DATA_DIR: dataDir, STATE_DB_PATH: path.join(dataDir, "state.sqlite"),
    ADMIN_SECRET_FILE: path.join(dataDir, "admin-secret"), BACKUP_SECRET_FILE: path.join(dataDir, "backup-secrets.json"),
    PUBLIC_DIR: path.join(publicRoot, "current"), PUBLIC_RELEASES_DIR: path.join(publicRoot, "releases"),
    ADMIN_HOST: "127.0.0.1", ADMIN_PORT: String(port), ADMIN_ORIGIN: base, ADMIN_INITIAL_PASSWORD: password, TRUSTED_PROXIES: "127.0.0.1/32",
  };
  let child;
  let db;
  let output = "";
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    db?.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await fs.rm(publicRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  child = spawn(process.execPath, [path.join(projectRoot, "server", "admin-server.mjs")], { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`admin server did not start:\n${output}`)), 20000);
    const collect = (chunk) => {
      output += chunk.toString();
      if (output.includes("NKUStudy admin API listening")) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`admin server exited early (${code}):\n${output}`)); });
  });
  db = new Database(env.STATE_DB_PATH);
  db.pragma("busy_timeout = 5000");

  const headers = (cookie = "") => ({ origin: base, "sec-fetch-site": "same-origin", "x-nkustudy-admin-request": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) });
  async function call(route, { method = "GET", cookie = "", body } = {}) {
    const response = await fetch(base + route, { method, headers: headers(cookie), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ...(await response.json()) };
  }
  async function login(username, userPassword) {
    const response = await fetch(`${base}/admin-api/login`, { method: "POST", headers: headers(), body: JSON.stringify({ username, password: userPassword }) });
    assert.equal(response.status, 200, `login as ${username}`);
    return response.headers.get("set-cookie").split(";", 1)[0];
  }
  const readGuide = () => JSON.parse(fsSync.readFileSync(guidePath, "utf8"));
  const audits = () => db.prepare("SELECT username, status FROM admin_audit_log WHERE action = 'admin-guide.updated' ORDER BY id").all();

  assert.equal((await call("/admin-api/admin-guide")).status, 401, "reading the guide needs a session");
  const cookie = await login("Shview", password);
  const first = await call("/admin-api/admin-guide", { cookie });
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(first.ok, true);
  assert.deepEqual(first.data, { content: "" }, "before the first save the guide is empty, which the page shows as the built-in guide");
  assert.equal(typeof first.revision, "string", "the page needs the revision to save against");
  assert.deepEqual(readGuide(), { content: "" }, "the file is created with the default content when the server starts");

  const created = await call("/admin-api/accounts", { method: "POST", cookie, body: { username: "viewer1", password: "viewer-password-123", permissions: ["content.read"] } });
  assert.equal(created.status, 200, JSON.stringify(created));
  const viewer = await login("viewer1", "viewer-password-123");
  const viewerRead = await call("/admin-api/admin-guide", { cookie: viewer });
  assert.equal(viewerRead.status, 200, "every administrator can open the guide tab, and so can read it");
  const viewerWrite = await call("/admin-api/admin-guide", { method: "POST", cookie: viewer, body: { data: { content: "x" }, expectedRevision: viewerRead.revision } });
  assert.equal(viewerWrite.status, 403, "changing the guide needs content.edit");

  const content = "# 使用说明\n\n正文。\n\n[打开「备份」](#admin-tab:backup)\n\n![图](https://resources.example/content/admin-guide/a.png)";
  const saved = await call("/admin-api/admin-guide", { method: "POST", cookie, body: { data: { content, extra: 1 }, expectedRevision: first.revision } });
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.deepEqual(saved.data, { content }, "only the Markdown is stored");
  assert.notEqual(saved.revision, first.revision);
  assert.equal(readGuide().content, content, "saving writes the file");
  assert.equal(audits().length, 1, "the save is audited once");
  assert.deepEqual(audits()[0], { username: "Shview", status: 200 });

  const stale = await call("/admin-api/admin-guide", { method: "POST", cookie, body: { data: { content: "后来的一次修改" }, expectedRevision: first.revision } });
  assert.equal(stale.status, 409, "saving against a revision that is no longer current is rejected");
  assert.equal(stale.currentRevision, saved.revision);
  assert.equal(readGuide().content, content, "a rejected save leaves the file alone");
  const reread = await call("/admin-api/admin-guide", { cookie: viewer });
  assert.equal(reread.data.content, content, "other administrators read what was saved");
  assert.equal(audits().length, 1, "rejected saves are not recorded as updates");

  const cleared = await call("/admin-api/admin-guide", { method: "POST", cookie, body: { data: { content: "" }, expectedRevision: saved.revision } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared));
  assert.deepEqual(cleared.data, { content: "" }, "「恢复内置说明」saves an empty guide");
  assert.deepEqual(await fs.readdir(env.PUBLIC_RELEASES_DIR).catch(() => []), [], "saving the guide does not build or publish the site");
});
