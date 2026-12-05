import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// 课程页的「打包下载选中」：把页面脚本里的真实函数放到一个按脚本应答的网络环境里运行。
// 打包要在浏览器里跨域读取 resources.nkustudy.top 上的文件，资源域名不返回允许跨域读取的响应头时，
// 这里得到的就是 Failed to fetch（2026-12-04 到 12-05 主站上发生过）。
const source = fs.readFileSync(new URL("../src/pages/courses/[id].astro", import.meta.url), "utf8");
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "the course page script is present");
const ast = ts.createSourceFile("course.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const FUNCTIONS = ["downloadSelectedAsZip", "safeZipName", "resolveDownloadUrl"];
const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && FUNCTIONS.includes(node.name?.text));
assert.equal(selected.length, FUNCTIONS.length, "the zip download functions are top-level declarations");
const zipJs = ts.transpileModule(selected.map((node) => node.getText(ast)).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

const DIRECT = "https://resources.nkustudy.top/resources/2026/a/file.pdf";
const SIGNED = `${DIRECT}?nk_exp=1764723600&nk_sig=${"a".repeat(64)}`;
const READ_OPTIONS = { mode: "cors", credentials: "omit", cache: "no-store" };
const FALLBACK_HINT = "\n\n可以先点每个文件右侧的「下载」逐个下载。\n打包需要浏览器跨域读取 resources.nkustudy.top 上的文件；如果一直失败，需要检查这个域名返回的跨域响应头（CORS）。";
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

/**
 * 运行页面的打包函数。resourceFetch 应答对资源文件的读取；mode 是校园网下载限制的状态，campus 是当前网络在不在校园网内。
 * failure 是读取文件时抛出的错误；"fetch" 表示浏览器读不到文件时抛的 TypeError（在脚本的运行环境里创建，instanceof 才成立）。
 */
async function run({ resourceFetch, failure = null, mode = "off", campus = true } = {}) {
  const check = { checked: true, dataset: { fetchUrl: DIRECT, url: DIRECT, name: "file.pdf", folder: "板块/小组" } };
  const button = { disabled: false, textContent: "打包下载选中" };
  const state = { alerts: [], calls: [], files: [], clicks: 0, notices: 0 };
  class FakeZip {
    file(name, blob) { state.files.push([name, blob]); }
    async generateAsync(options, onUpdate) {
      assert.equal(options.type, "blob");
      onUpdate({ percent: 100 });
      return new Blob(["ZIP"]);
    }
  }
  const fetch = async (url, options) => {
    state.calls.push({ url, options });
    if (url === "/api/v1/network/access") return json(200, { code: 0, data: { campus, mode, ip: "203.0.113.9" } });
    if (url.startsWith("https://resources.nkustudy.top/")) {
      if (failure) throw failure === "fetch" ? vm.runInContext('new TypeError("Failed to fetch")', context) : failure;
      return resourceFetch(url, options);
    }
    assert.ok(url.startsWith("/api/v1/resources/download-url?"), `unexpected request ${url}`);
    return json(200, { code: 0, data: { url: SIGNED, expiresInSeconds: 600 } });
  };
  const link = { href: "", download: "", hidden: true, textContent: "" };
  const context = vm.createContext({
    checks: [check], access: { state: "unknown" }, courseUid: "uid-1", courseTitle: "大学物理（伯苓）", DEFAULT_GATE_MESSAGE: "仅校园网",
    fetch, URLSearchParams, JSZip: FakeZip, URL: { createObjectURL: () => "blob:zip" },
    alert: (text) => state.alerts.push(text), errorMessage: (error, fallback) => error.message || fallback,
    saveZipLink: link, selectedCount: { textContent: "" }, downloadSelected: button,
    document: { body: { append() {} }, createElement: () => ({ click() { state.clicks += 1; }, remove() {} }) },
    fetchNetworkAccess: async () => { context.access = campus ? { state: "allowed", mode } : { state: "locked" }; },
    // 与页面的 updateSelectionState 相同的启用条件：有选中的文件且没被限制。
    updateSelectionState() { button.disabled = context.checks.filter((item) => item.checked).length === 0 || context.access.state === "locked"; },
    clearPreparedZip() {}, showGateNotice() { state.notices += 1; },
  });
  vm.runInContext(zipJs, context);
  await context.downloadSelectedAsZip();
  return { state, button, link };
}

const resourceCalls = (calls) => calls.filter((call) => call.url.startsWith("https://resources.nkustudy.top/"));

test("限制未开启：按跨域方式读取页面上的公开直链，不带凭据、不走缓存，文件放进各自的板块目录后开始下载", async () => {
  const { state, button, link } = await run({ resourceFetch: async () => new Response("PDF-BYTES", { status: 200 }) });
  assert.equal(state.alerts.length, 0);
  assert.deepEqual(state.files.map(([name]) => name), ["板块_小组/file.pdf"], "目录名里的斜杠换成下划线");
  assert.equal(await state.files[0][1].text(), "PDF-BYTES");
  assert.deepEqual(resourceCalls(state.calls).map((call) => [call.url, { ...call.options }]), [[DIRECT, READ_OPTIONS]], "读取不依赖跨域预检，但响应必须带允许跨域读取的头");
  assert.equal(state.clicks, 1, "打包完成后自动开始下载");
  assert.equal(link.download, "NKUStudy-大学物理（伯苓）-资源.zip");
  assert.equal(link.hidden, false);
  assert.equal(button.textContent, "打包下载选中", "按钮文字复原");
});

test("限制已开启且在校园网内：读取的是服务器换来的签名地址", async () => {
  const { state } = await run({ mode: "enforced", campus: true, resourceFetch: async () => new Response("PDF-BYTES", { status: 200 }) });
  assert.equal(state.alerts.length, 0);
  assert.deepEqual(resourceCalls(state.calls).map((call) => call.url), [SIGNED]);
  assert.deepEqual({ ...resourceCalls(state.calls)[0].options }, READ_OPTIONS);
});

test("限制已开启且不在校园网内：直接提示，不读取文件", async () => {
  const { state, button } = await run({ mode: "enforced", campus: false, resourceFetch: async () => assert.fail("被限制的网络不能读取文件") });
  assert.equal(state.notices, 1, "显示「当前网络无法下载文件」");
  assert.equal(state.alerts.length, 0);
  assert.equal(resourceCalls(state.calls).length, 0);
  assert.equal(button.textContent, "打包下载选中");
});

test("浏览器读不到资源域名上的文件时：说明可以逐个下载，并指出要查资源域名的跨域响应头；按钮能再次点击", async () => {
  const { state, button, link } = await run({ failure: "fetch" });
  assert.equal(state.files.length, 0, "没有取到文件，不生成压缩包");
  assert.equal(state.clicks, 0, "不触发下载");
  assert.deepEqual(state.alerts, ["Failed to fetch" + FALLBACK_HINT]);
  assert.equal(button.textContent, "打包下载选中", "出错后按钮文字复原");
  assert.equal(button.disabled, false, "出错后按钮能再次点击");
  assert.equal(link.hidden, true);
});

test("文件本身有问题时（错误响应能被脚本读到），只提示是哪个文件，不提跨域", async () => {
  const { state, button } = await run({ resourceFetch: async () => new Response("Not found.", { status: 404 }) });
  assert.deepEqual(state.alerts, ["下载失败：file.pdf"]);
  assert.equal(button.disabled, false);
});

test("读取文件时的其它错误（不是浏览器拒绝跨域读取）：只显示错误本身，不提逐个下载", async () => {
  const { state } = await run({ resourceFetch: async () => new Response("PDF-BYTES", { status: 200 }), failure: new Error("Corrupted zip: missing 42 bytes") });
  assert.deepEqual(state.alerts, ["Corrupted zip: missing 42 bytes"]);
});
