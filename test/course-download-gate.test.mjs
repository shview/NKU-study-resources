import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/pages/courses/[id].astro", import.meta.url), "utf8");
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "the course page script is present");
const ast = ts.createSourceFile("course.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const GATE_FUNCTIONS = ["showGateNotice", "applyDownloadAccess", "fetchNetworkAccess", "resolveDownloadUrl"];
const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && GATE_FUNCTIONS.includes(node.name?.text));
assert.equal(selected.length, GATE_FUNCTIONS.length, "the download gate functions are top-level declarations");
const gateJs = ts.transpileModule(selected.map((node) => node.getText(ast)).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

const DIRECT = "https://resources.nkustudy.top/resources/2026/a/file.pdf";
const SIGNED = "https://account.r2.cloudflarestorage.com/bucket/resources/2026/a/file.pdf?X-Amz-Signature=abc";
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

class Element {
  constructor(id = "", className = "") {
    this.id = id; this.className = className; this.hidden = true; this.textContent = ""; this.title = ""; this.scrolls = 0;
    this.attributes = new Map();
    this.classList = {
      toggle: (name, force) => {
        const classes = new Set(this.className.split(/\s+/).filter(Boolean));
        if (force) classes.add(name); else classes.delete(name);
        this.className = [...classes].join(" ");
      },
    };
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  scrollIntoView() { this.scrolls += 1; }
}

/**
 * Runs the page's real gate functions against a scripted network.
 * `access` is read on every access check, so a test can flip its fields to simulate a network change.
 */
function gate({ access, download, accessFailure = null }) {
  const links = [new Element("", "button file-download"), new Element("", "button file-download")];
  const notice = new Element("download-gate-notice");
  const message = new Element("download-gate-message");
  const document = {
    querySelectorAll: (selector) => (selector === ".file-download" ? links : []),
    querySelector: (selector) => (selector === "#download-gate-notice" ? notice : selector === "#download-gate-message" ? message : null),
  };
  const calls = [];
  const alerts = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (url === "/api/v1/network/access") {
      if (accessFailure) throw accessFailure;
      return json(200, { code: 0, data: { campus: access.campus, mode: access.mode, ip: "203.0.113.9", ...(access.mode === "enforced" ? { message: access.message } : {}) } });
    }
    assert.ok(url.startsWith("/api/v1/resources/download-url?"), `unexpected request ${url}`);
    return download(url);
  };
  const context = vm.createContext({
    document, fetch, URLSearchParams, alert: (text) => alerts.push(text), errorMessage: (error, fallback) => error.message || fallback,
    // Page-level constants that the extracted functions close over.
    DEFAULT_GATE_MESSAGE: "文件下载仅限校园网环境，请连接校园网后再试。", courseUid: "uid-1", gateNotice: notice, gateMessage: message,
    updateSelectionState: () => {},
  });
  vm.runInContext(gateJs, context);
  return { context, calls, alerts, notice, message, links };
}

const count = (calls, prefix) => calls.filter((call) => call.url.startsWith(prefix)).length;
const ALLOWED_ENFORCED = { state: "allowed", mode: "enforced" };

test("with the gate off downloads keep using the page's direct link without an extra request", async () => {
  const { context, calls, notice, links } = gate({ access: { campus: false, mode: "off" }, download: () => assert.fail("download-url must not be called while the gate is off") });
  await context.fetchNetworkAccess();
  assert.equal(context.access.state, "allowed");
  assert.equal(context.access.mode, "off");
  assert.equal(notice.hidden, true);
  assert.equal(links[0].attributes.get("aria-disabled"), "false");
  assert.equal(await context.resolveDownloadUrl(DIRECT), "");
  assert.equal(count(calls, "/api/v1/resources/download-url"), 0);
  assert.equal(count(calls, "/api/v1/network/access"), 1);
  assert.deepEqual({ ...calls[0].options }, { cache: "no-store", credentials: "same-origin" }, "the verdict depends on the caller, so it must never come from a cache");
});

test("an enforced gate hands campus users the server-provided address for the exact visible file", async () => {
  const { context, calls } = gate({
    access: { campus: true, mode: "enforced", message: "仅校园网" },
    download: () => json(200, { code: 0, data: { url: SIGNED, expiresInSeconds: 600 } }),
  });
  await context.fetchNetworkAccess();
  assert.equal(await context.resolveDownloadUrl(DIRECT), SIGNED);
  assert.equal(count(calls, "/api/v1/resources/download-url"), 1);
  const query = new URLSearchParams(calls.at(-1).url.slice(calls.at(-1).url.indexOf("?")));
  assert.deepEqual(Object.fromEntries(query), { course: "uid-1", path: DIRECT });
});

test("non-campus visitors are locked out with the configured message and get a re-check on click", async () => {
  const { context, calls, notice, message, links } = gate({
    access: { campus: false, mode: "enforced", message: "请连校园网" },
    download: () => assert.fail("a locked visitor must not reach download-url"),
  });
  await context.fetchNetworkAccess();
  assert.equal(context.access.state, "locked");
  assert.equal(notice.hidden, false);
  assert.equal(message.textContent, "请连校园网");
  assert.equal(links[1].attributes.get("aria-disabled"), "true");
  assert.equal(await context.resolveDownloadUrl(DIRECT), null);
  assert.equal(count(calls, "/api/v1/network/access"), 2, "clicking while locked checks again in case the network changed");
  assert.equal(notice.scrolls, 1);
  assert.equal(count(calls, "/api/v1/resources/download-url"), 0);
});

test("a visitor who joins the campus network after being locked can download on the next click", async () => {
  const access = { campus: false, mode: "enforced", message: "请连校园网" };
  const { context, notice } = gate({ access, download: () => json(200, { code: 0, data: { url: SIGNED, expiresInSeconds: 600 } }) });
  await context.fetchNetworkAccess();
  assert.equal(context.access.state, "locked");
  access.campus = true;
  assert.equal(await context.resolveDownloadUrl(DIRECT), SIGNED);
  assert.equal(context.access.state, "allowed");
  assert.equal(notice.hidden, true, "the notice disappears once the visitor is allowed again");
});

test("a 403 from download-url locks the page and wins over an earlier allowed check", async () => {
  const { context, notice, message } = gate({
    access: { campus: true, mode: "enforced" },
    download: () => json(403, { code: "CAMPUS_NETWORK_REQUIRED", message: "网络已切换" }),
  });
  await context.fetchNetworkAccess();
  assert.equal(await context.resolveDownloadUrl(DIRECT), null);
  assert.equal(context.access.state, "locked");
  assert.equal(message.textContent, "网络已切换");
  assert.equal(notice.hidden, false);
});

test("server outages fall back to the direct link silently; a missing file asks for a reload", async () => {
  let status = 200;
  const { context, alerts } = gate({
    access: { campus: true, mode: "enforced" },
    download: () => (status === 200
      ? json(200, { code: 0, data: { url: DIRECT, unenforced: true } })
      : json(status, { code: "ERROR", message: "x" })),
  });
  await context.fetchNetworkAccess();
  assert.equal(await context.resolveDownloadUrl(DIRECT), "", "unenforced means the public link is still valid");
  for (const outage of [429, 500, 503]) {
    status = outage;
    context.access = { ...ALLOWED_ENFORCED };
    assert.equal(await context.resolveDownloadUrl(DIRECT), "", `HTTP ${outage} keeps downloads working through the public link`);
  }
  assert.equal(alerts.length, 1, "only rate limiting is reported");
  assert.match(alerts[0], /稍等/);
  status = 404;
  context.access = { ...ALLOWED_ENFORCED };
  assert.equal(await context.resolveDownloadUrl(DIRECT), "");
  assert.match(alerts.at(-1), /刷新页面/);
});

test("when the access check itself fails the page is not locked and demo mode keeps the direct link", async () => {
  const { context, notice, alerts } = gate({
    accessFailure: new Error("network down"),
    access: { campus: false, mode: "enforced" },
    download: () => json(200, { code: 0, data: { url: DIRECT, unenforced: true } }),
  });
  await context.fetchNetworkAccess();
  assert.equal(context.access.state, "unknown", "a failed check must not lock the page by itself");
  assert.equal(notice.hidden, true);
  assert.equal(await context.resolveDownloadUrl(DIRECT), "");
  assert.deepEqual(alerts, []);
});
