import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { ADMIN_PERMISSION_POINTS, ADMIN_ROLE_PRESETS, PERMISSION_SPLIT_AUDIT_ACTION } from "../server/admin-accounts-store.mjs";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";

const source = fs.readFileSync(new URL("../src/pages/admin.astro", import.meta.url), "utf8");
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "the management script is present");
const adminServerSource = fs.readFileSync(new URL("../server/admin-server.mjs", import.meta.url), "utf8");
const ast = ts.createSourceFile("admin.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const helperSource = fs.readFileSync(new URL("../src/lib/admin-types.ts", import.meta.url), "utf8");

// Execute the page's real functions/bindings with a small DOM that implements only
// the browser behavior used here, including select options being erased by textContent.
class SyntheticElement {
  id = "";
  className = "";
  dataset = {};
  disabled = false;
  children = [];
  parent = null;
  listeners = new Map();
  text = "";

  get textContent() { return this.text; }
  set textContent(value) { this.text = String(value ?? ""); this.children = []; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    const nodes = this.children.flatMap((child) => [child, ...child.descendants()]);
    return nodes.filter((node) => {
      if (selector.startsWith("#")) return node.id === selector.slice(1);
      const match = selector.match(/^\.([\w-]+)(?::not\(\.([\w-]+)\))?$/);
      const classes = node.className.split(/\s+/);
      return match && classes.includes(match[1]) && (!match[2] || !classes.includes(match[2]));
    });
  }
  descendants() { return this.children.flatMap((child) => [child, ...child.descendants()]); }
  closest(selector) {
    for (let node = this; node; node = node.parent) if (node.className.split(/\s+/).includes(selector.slice(1))) return node;
    return null;
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  async trigger(type) { for (const listener of this.listeners.get(type) ?? []) await listener({ target: this }); }
  click() { void this.trigger("click"); }
}
class SyntheticInput extends SyntheticElement { value = ""; checked = false; }
class SyntheticSelect extends SyntheticElement { value = "all"; }
class SyntheticButton extends SyntheticElement {}

function makeNode(tag, attributes, content = "") {
  const Constructor = tag === "input" ? SyntheticInput : tag === "select" ? SyntheticSelect : tag === "button" ? SyntheticButton : SyntheticElement;
  const node = new Constructor();
  node.id = attributes.match(/\bid="([^"]+)"/)?.[1] ?? "";
  node.className = attributes.match(/\bclass="([^"]+)"/)?.[1] ?? "";
  node.textContent = content.replace(/<[^>]+>/g, "").trim();
  for (const match of attributes.matchAll(/\bdata-([\w-]+)="([^"]+)"/g)) node.dataset[match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = match[2];
  if (tag === "select") for (const option of content.matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>([^<]*)<\/option>/g)) {
    const child = new SyntheticElement(); child.value = option[1]; child.textContent = option[2]; node.append(child);
  }
  return node;
}

function donationDom() {
  const root = new SyntheticElement();
  const markup = source.slice(0, source.indexOf("<script>"));
  // Keep DOM order: duplicate IDs therefore reproduce the browser's first-match behavior.
  for (const match of markup.matchAll(/<(input|select|span)\b([^>]*\bid="donate-stats-[^"]+"[^>]*)(?:\/>|>([\s\S]*?)<\/\1>)/g)) root.append(makeNode(match[1], match[2], match[3]));
  return root;
}

function executableStatements(names = [], includeCleanup = false, expressionPrefixes = []) {
  const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text)
    || includeCleanup && ts.isExpressionStatement(node) && node.getText(ast).startsWith('adminElements(".clean-images",')
    || expressionPrefixes.some((prefix) => ts.isExpressionStatement(node) && node.getText(ast).startsWith(prefix)));
  assert.equal(selected.length, names.length + Number(includeCleanup) + expressionPrefixes.length);
  return ts.transpileModule(selected.map((node) => node.getText(ast)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}

function harness(document, statements, globals = {}) {
  const context = vm.createContext({
    document, HTMLElement: SyntheticElement, HTMLInputElement: SyntheticInput,
    HTMLSelectElement: SyntheticSelect, HTMLButtonElement: SyntheticButton,
    exports: {}, Error, ...globals,
  });
  const helperJs = ts.transpileModule(helperSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInContext(helperJs, context);
  Object.assign(context, context.exports);
  vm.runInContext(statements, context);
  return context;
}

/** 取出页面脚本里一个常量（对象、数组或箭头函数）的真实源码并转成可执行代码，供测试直接执行（不在测试里另抄一份）。 */
function pageConst(name) {
  // \b 防止 auditActionLabel 匹配到 auditActionLabels；常量以 4 个空格缩进的 }; 或 ]; 结束。
  const match = script.match(new RegExp(`const ${name}\\b[^=]*=\\s*([\\s\\S]*?\\n    [\\]}];)`));
  assert.ok(match, `${name} is present`);
  return ts.transpileModule(match[0], { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

/** 执行几个页面常量并取出其中一个的值（const 声明不会自动成为上下文的属性）。 */
function pageValue(name, statements) {
  return harness(new SyntheticElement(), `${statements}\nexports["${name}"] = ${name};`).exports[name];
}

const donationRows = () => [
  { created_at: Date.now(), amount_total: 100, source: "jsapi", status: "paid", out_trade_no: "first" },
  { created_at: Date.now(), amount_total: 200, source: "native", status: "paid", out_trade_no: "second" },
  { created_at: Date.now(), amount_total: 300, source: "jsapi", status: "pending", out_trade_no: "third" },
];

test("donation statistics loading preserves filter options and applies selected status/source", async () => {
  const document = donationDom();
  const statusFilter = document.querySelector("#donate-stats-status");
  const sourceFilter = document.querySelector("#donate-stats-source");
  assert.ok(statusFilter instanceof SyntheticSelect);
  assert.ok(sourceFilter instanceof SyntheticSelect);
  const options = statusFilter.children.map((option) => option.value);
  statusFilter.value = "paid";
  sourceFilter.value = "jsapi";
  const renders = [];
  const summary = { paid_count: 2, paid_total_fen: 300, pending_count: 1, by_source: {} };
  const context = harness(document, executableStatements(["loadDonateStats", "donateStatsFiltered"]), {
    donateStatsRows: [], donateStatsPage: 9, donateOrderSummaryCache: null,
    api: async (endpoint) => { assert.equal(endpoint, "/donate-stats"); return { data: { summary, recent: donationRows() } }; },
    renderDonateStats: (data) => renders.push(data),
  });
  await context.loadDonateStats();
  assert.deepEqual(statusFilter.children.map((option) => option.value), options);
  assert.ok(options.length >= 3, "the original filters remain selectable after loading");
  assert.equal(statusFilter.value, "paid");
  assert.equal(document.querySelector("#donate-stats-message").textContent, "");
  assert.equal(context.donateStatsPage, 1);
  assert.deepEqual(renders, [summary]);
  assert.deepEqual(Array.from(context.donateStatsFiltered(), (row) => row.out_trade_no), ["first"]);
});

test("a donation statistics load failure remains visible without erasing filter options", async () => {
  const document = donationDom();
  const statusFilter = document.querySelector("#donate-stats-status");
  const options = statusFilter.children.map((option) => option.value);
  const context = harness(document, executableStatements(["loadDonateStats"]), {
    donateStatsRows: [], donateStatsPage: 1, donateOrderSummaryCache: null,
    api: async () => { throw new Error("statistics unavailable"); },
    renderDonateStats: () => assert.fail("a failed response cannot render successful statistics"),
  });
  await context.loadDonateStats();
  assert.equal(document.querySelector("#donate-stats-message").textContent, "statistics unavailable");
  assert.deepEqual(statusFilter.children.map((option) => option.value), options);
});

test("donation statistics offer a closed filter that selects only closed orders", () => {
  const document = donationDom();
  const statusFilter = document.querySelector("#donate-stats-status");
  const labels = statusFilter.children.map((option) => option.textContent);
  assert.ok(labels.includes("已关闭"), "closed orders can be filtered by their visible label");
  statusFilter.value = "closed";
  const context = harness(document, executableStatements(["donateStatsFiltered"]), {
    donateStatsRows: [
      ...donationRows(),
      { created_at: Date.now(), amount_total: 400, source: "native", status: "closed", out_trade_no: "fourth", close_reason: "timeout", closed_at: Date.now() },
    ],
    donateStatsPage: 1,
  });
  assert.deepEqual(Array.from(context.donateStatsFiltered(), (row) => row.out_trade_no), ["fourth"]);
});

test("donation order status text names closed orders with their reason and Beijing close time", () => {
  const context = harness(donationDom(), executableStatements(["donationStatusText"]));
  const statusText = (row) => context.donationStatusText(row);
  assert.equal(statusText({ status: "paid" }), "已支付");
  assert.equal(statusText({ status: "pending" }), "待支付");
  assert.equal(statusText({ status: "other" }), "待支付", "未知状态沿用原有保守文案");
  // UTC 06:30 → 北京时间 14:30
  assert.equal(statusText({ status: "closed", close_reason: "timeout", closed_at: Date.UTC(2026, 11, 3, 6, 30) }), "已关闭（超时未支付 · 2026-12-03 14:30）");
  assert.equal(statusText({ status: "closed", closed_at: Date.UTC(2026, 11, 3, 6, 30) }), "已关闭（2026-12-03 14:30）", "缺少原因时仍显示关闭时间");
  assert.equal(statusText({ status: "closed", close_reason: "manual" }), "已关闭（manual）", "未知原因原样显示，便于排查");
  assert.equal(statusText({ status: "closed" }), "已关闭");
});

test("donation statistics table lists closed orders with reason and time, and the summary counts them", () => {
  const body = new SyntheticElement();
  const closedAt = Date.UTC(2026, 11, 3, 6, 30);
  const rows = [...donationRows(), { created_at: Date.UTC(2026, 11, 3), amount_total: 400, source: "native", status: "closed", out_trade_no: "fourth", close_reason: "timeout", closed_at: closedAt }];
  const render = (summary) => harness(donationDom(), executableStatements(["renderDonateStats", "donateStatsFiltered", "donationStatusText"]), {
    donateStatsRows: rows, donateStatsPage: 1, donateOrderSummaryCache: null, DONATE_STATS_PAGE_SIZE: 50, donateStatsBody: body,
  }).renderDonateStats(summary);

  render({ paid_count: 2, paid_total_fen: 300, pending_count: 1, closed_count: 1, by_source: {} });
  const summaryLine = () => body.innerHTML.match(/<p[^>]*>([\s\S]*?)<\/p>/)[1];
  assert.match(summaryLine(), /已关闭 1 笔/);
  assert.match(body.innerHTML, /<td>已关闭（超时未支付 · 2026-12-03 14:30）<\/td>/);
  assert.match(body.innerHTML, /<td>已支付<\/td>/);
  assert.match(body.innerHTML, /<td>待支付<\/td>/);

  // 旧版服务端的响应没有 closed_count：汇总行不能出现 undefined 或凭空的关闭计数，但订单自身的关闭状态照常显示
  render({ paid_count: 2, paid_total_fen: 300, pending_count: 1, by_source: {} });
  assert.doesNotMatch(summaryLine(), /undefined|已关闭/);
  assert.match(body.innerHTML, /<td>已关闭（超时未支付 · 2026-12-03 14:30）<\/td>/);
});

function cleanupDom() {
  const document = new SyntheticElement();
  const markup = source.slice(0, source.indexOf("<script>"));
  const match = Array.from(markup.matchAll(/<button\b([^>]*\bclass="[^"]*clean-images[^"]*"[^>]*)>([^<]*)<\/button>/g)).find((match) => match[1].includes('data-owner="reviews"'));
  assert.ok(match, "the review image cleanup control exists");
  const row = new SyntheticElement(); row.className = "filter-row";
  const button = makeNode("button", match[1], match[2]);
  const status = new SyntheticElement(); status.className = "muted";
  row.append(button, status); document.append(row);
  return { document, button, status };
}

test("image cleanup shows nested server counts and restores the action after success", async () => {
  const { document, button, status } = cleanupDom();
  const requests = [];
  const original = button.textContent;
  harness(document, executableStatements([], true), {
    confirm: () => true,
    alert: () => assert.fail("a successful cleanup must not alert an error"),
    api: async (endpoint, options) => {
      requests.push({ endpoint, body: JSON.parse(options.body) });
      assert.equal(button.disabled, true);
      return { ok: true, data: { scanned: 9, removed: 4, kept: 5 } };
    },
  });
  await button.trigger("click");
  assert.deepEqual(requests, [{ endpoint: "/content-images/cleanup", body: { owner: "reviews" } }]);
  assert.equal(status.textContent, "清理完成：扫描 9 张，删除 4 张，保留引用中 5 张");
  assert.equal(button.textContent, original);
  assert.equal(button.disabled, false);
});

test("image cleanup failure preserves the action and displays the failure", async () => {
  const { document, button, status } = cleanupDom();
  const alerts = [];
  const original = button.textContent;
  harness(document, executableStatements([], true), {
    confirm: () => true, alert: (message) => alerts.push(message),
    api: async () => { throw new Error("cleanup unavailable"); },
  });
  await button.trigger("click");
  assert.deepEqual(alerts, ["cleanup unavailable"]);
  assert.equal(status.textContent, "");
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, original);
});

test("declining image cleanup does not send a request or disable the control", async () => {
  const { document, button } = cleanupDom();
  harness(document, executableStatements([], true), { confirm: () => false, api: () => assert.fail("a declined action must not write") });
  await button.trigger("click");
  assert.equal(button.disabled, false);
});

test("DOM helpers distinguish required nodes, optional nodes, and the expected element type", () => {
  const document = donationDom();
  const context = harness(document, "");
  const input = document.querySelector("#donate-stats-search");
  assert.equal(context.requireAdminElement("#donate-stats-search", SyntheticInput), input);
  assert.equal(context.findAdminElement("#missing", SyntheticInput), null);
  assert.equal(context.findAdminElement("#donate-stats-status", SyntheticInput), null);
  assert.throws(() => context.requireAdminElement("#missing", SyntheticInput), /管理页面缺少预期元素/);
  assert.throws(() => context.requireAdminElement("#donate-stats-status", SyntheticInput), /管理页面缺少预期元素/);
  assert.deepEqual(Array.from(context.adminElements("#donate-stats-status", SyntheticSelect)), [document.querySelector("#donate-stats-status")]);
});

test("review moderation offers a confirmed 不计入均分 draft switch saved through the single-item PATCH", () => {
  const functionSource = (name) => {
    const node = ast.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
    assert.ok(node, `${name} is defined`);
    return node.getText(ast).replace(/\s+/g, " ");
  };
  assert.match(script, /reviews: createModerationDraftStore\(\{ fields: \["hidden", "publicationDecision", "scoreExcluded"\] \}\)/, "the review draft store accepts the new field");
  const row = functionSource("renderModerationRow");
  assert.ok(row.includes('if (kind === "reviews") { // 「不计入均分」'), "only review rows carry the switch");
  assert.ok(row.includes('checkboxField("不计入均分（评价仍公开展示，但不参与均分、评分分布与评价数）", value.scoreExcluded === true'), "the switch shows the saved or drafted state");
  assert.ok(row.includes('if (!confirmScoreExclusion(next)) { requireAdminElement("input", HTMLInputElement, scoreExcluded).checked = value.scoreExcluded === true; return; } change("scoreExcluded", next);'), "a declined prompt leaves the draft untouched");
  assert.ok(row.includes('kind === "reviews" && saved.scoreExcluded === true ? `<span class="pill">${scoreExcludedLabels.saved}</span>` : ""'), "the saved state stays visible outside the collapsed editor");
  assert.match(functionSource("saveModerationItem"), /api\(`\/\$\{kind\}\/\$\{encodeURIComponent\(id\)\}`, \{ method: "PATCH"/, "the switch is saved by the existing single-item PATCH");

  const prompts = [];
  const replies = [false, true];
  const context = harness(new SyntheticElement(), executableStatements(["confirmScoreExclusion"]), { confirm: (message) => { prompts.push(message); return replies[prompts.length - 1]; } });
  assert.equal(context.confirmScoreExclusion(true), false, "declining the exclusion prompt cancels");
  assert.equal(context.confirmScoreExclusion(false), true);
  assert.deepEqual(prompts, [
    "将这条评价标记为「不计入均分」？评价仍公开展示，但不再参与均分、评分分布与评价数。点击「保存本条」后生效。",
    "恢复这条评价计入均分？保存后全站均分、评分分布与评价数会重新包含它。",
  ]);
});

test("initial navigation prefers allowed tabs and retains the all-locked and empty-list fallbacks", () => {
  for (const scenario of ["allowed", "all-locked", "empty"]) {
    const document = new SyntheticElement();
    const clicked = [];
    if (scenario !== "empty") {
      const locked = new SyntheticButton(); locked.className = "admin-nav-item admin-nav-item--locked";
      locked.addEventListener("click", () => clicked.push("locked")); document.append(locked);
      if (scenario === "allowed") {
        const allowed = new SyntheticButton(); allowed.className = "admin-nav-item";
        allowed.addEventListener("click", () => clicked.push("allowed")); document.append(allowed);
      }
    }
    const loginPanel = { hidden: false };
    const adminApp = { hidden: true };
    const context = harness(document, executableStatements(["showFirstAllowedTab"]), { loginPanel, adminApp });
    context.showFirstAllowedTab();
    assert.deepEqual(clicked, scenario === "empty" ? [] : [scenario === "allowed" ? "allowed" : "locked"]);
    if (scenario === "empty") { assert.equal(loginPanel.hidden, true); assert.equal(adminApp.hidden, false); }
  }
});

test("the campus network panel is a campus-network-managed tab linked to the network check page", () => {
  const markup = source.slice(0, source.indexOf("<script>"));
  for (const id of ["campus-network-admin-panel", "campus-network-summary", "campus-network-warnings", "campus-network-editor", "campus-network-status", "save-campus-network", "reload-campus-network"]) {
    assert.match(markup, new RegExp(`id="${id}"`), `${id} is part of the page markup`);
  }
  assert.match(markup, /href="\/network\/"/, "administrators can open the visitor-facing check page");
  assert.match(script, /\["campus-network", "校园网下载"\]/, "the tab is listed in the navigation");
  assert.match(script, /"campus-network": "campus-network\.manage"/, "the tab requires the campus-network.manage permission point");
  assert.doesNotMatch(script, /"campus-network": "storage\.manage"/, "R2 sync operators no longer get the campus network tab");
  assert.match(script, /campusNetworkAdminPanel\.hidden = tab !== "campus-network"/);
});

test("campus network settings save sends the loaded revision and only the editable fields", async () => {
  const calls = [];
  const renders = [];
  const stored = { mode: "enforced", cidrs: ["221.238.245.0/25"], title: "仅校园网可下", message: "仅校园网", updated: "2026-12-03T00:00:00.000Z" };
  const context = harness(new SyntheticElement(), executableStatements(["campusNetworkDraftFrom", "saveCampusNetworkAdmin"]), {
    campusNetworkView: { ok: true, data: { mode: "off", cidrs: [], title: "", message: "" }, revision: "rev-1", privateDownloads: { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" }, warnings: [] },
    campusNetworkDraft: { mode: "enforced", cidrs: ["221.238.245.0/25", "", "221.238.245.0/25"], title: "仅校园网可下", message: "仅校园网" },
    // 空行与重复网段原样交给服务端归一化，页面不做静默改写。
    renderCampusNetworkAdmin: () => renders.push(1),
    api: async (path, options) => { calls.push({ path, options }); return { ok: true, data: stored, revision: "rev-2", privateDownloads: { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" }, unenforced: true, warnings: ["demo"] }; },
  });
  await context.saveCampusNetworkAdmin();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/campus-network");
  assert.equal(calls[0].options.method, "PUT");
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    data: { mode: "enforced", cidrs: ["221.238.245.0/25", "", "221.238.245.0/25"], title: "仅校园网可下", message: "仅校园网" },
    expectedRevision: "rev-1",
  });
  assert.equal(context.campusNetworkView.revision, "rev-2", "the next save must use the revision returned by the server");
  assert.deepEqual({ ...context.campusNetworkDraft, cidrs: Array.from(context.campusNetworkDraft.cidrs) }, { mode: "enforced", cidrs: ["221.238.245.0/25"], title: "仅校园网可下", message: "仅校园网" });
  assert.equal(renders.length, 1);
});

test("enabling the campus network gate asks for confirmation and a conflicting save keeps the draft", async () => {
  const saveHandler = (document, globals) => harness(document, executableStatements([], false, ['requireAdminElement("#save-campus-network"']), globals);
  const newDom = () => {
    const document = new SyntheticElement();
    const save = new SyntheticButton(); save.id = "save-campus-network";
    const status = new SyntheticElement(); status.id = "campus-network-status";
    document.append(save, status);
    return { document, save, status };
  };
  const draft = { mode: "enforced", cidrs: ["221.238.245.0/25"], message: "" };
  const view = { ok: true, data: { mode: "off", cidrs: [], message: "" }, revision: "rev-1", privateDownloads: { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" }, warnings: [] };

  // 演示模式下开启：必须确认，文案要说明资源直链仍然公开。
  const prompts = [];
  const declined = newDom();
  let writes = 0;
  saveHandler(declined.document, {
    campusNetworkView: view, campusNetworkDraft: draft,
    window: { confirm: (message) => { prompts.push(message); return false; } },
    saveCampusNetworkAdmin: async () => { writes += 1; },
  });
  await declined.save.trigger("click");
  assert.equal(writes, 0, "a declined confirmation must not write");
  assert.equal(declined.status.textContent, "");
  assert.match(prompts[0], /演示模式/);

  // 确认后 409：说明被其他管理员改过，不能显示成功。
  const conflicted = newDom();
  saveHandler(conflicted.document, {
    campusNetworkView: view, campusNetworkDraft: draft,
    window: { confirm: () => true },
    saveCampusNetworkAdmin: async () => { throw Object.assign(new Error("conflict"), { status: 409, currentRevision: "rev-9" }); },
  });
  await conflicted.save.trigger("click");
  assert.match(conflicted.status.textContent, /其他管理员修改/);
  assert.doesNotMatch(conflicted.status.textContent, /已保存/);

  // 已经是开启状态时再保存：不再弹确认；保存成功后提示立即生效。
  const enabled = newDom();
  saveHandler(enabled.document, {
    campusNetworkView: { ...view, data: { ...view.data, mode: "enforced" } }, campusNetworkDraft: draft,
    window: { confirm: () => assert.fail("saving an already enabled gate must not prompt again") },
    saveCampusNetworkAdmin: async () => {},
  });
  await enabled.save.trigger("click");
  assert.equal(enabled.status.textContent, "已保存，立即生效。");

  // 尚未加载成功时点保存：提示先重新加载，不发起写入。
  const unloaded = newDom();
  saveHandler(unloaded.document, { campusNetworkView: null, campusNetworkDraft: draft, saveCampusNetworkAdmin: async () => assert.fail("nothing may be written before the settings loaded") });
  await unloaded.save.trigger("click");
  assert.match(unloaded.status.textContent, /重新加载/);
});

test("campus network summary names the signing backend and explains every not-ready reason", () => {
  // 原因表是页面脚本里的常量：从真实源码里取出来执行，不在测试里另抄一份。
  const declaration = script.match(/const PRIVATE_DOWNLOAD_REASONS[\s\S]*?\n\s*\};/)?.[0];
  assert.ok(declaration, "the reason table is present");
  const reasons = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = harness(new SyntheticElement(), reasons + executableStatements(["campusNetworkSignatureText"]));
  const text = context.campusNetworkSignatureText;
  assert.equal(text({ ready: true, reason: "", mode: "forwarded", linkOrigin: "https://resources.nkustudy.top" }), "已就绪：本站域名转发（https://resources.nkustudy.top），由该域名前的 Worker 校验签名");
  assert.equal(text({ ready: true, reason: "", mode: "forwarded" }), "已就绪：本站域名转发（已配置的域名），由该域名前的 Worker 校验签名", "响应没带域名时也不显示 undefined");
  assert.equal(text({ ready: true, reason: "" }), "已就绪：R2 预签名", "旧版响应不带 mode 时按 R2 预签名显示");
  assert.equal(text({ ready: false, reason: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" }), "未就绪（DOWNLOAD_LINK_ORIGIN 与 DOWNLOAD_LINK_SECRET 需要同时配置）");
  assert.equal(text({ ready: false, reason: "DOWNLOAD_LINK_SECRET_WEAK" }), "未就绪（DOWNLOAD_LINK_SECRET 至少 32 位）");
  assert.equal(text({ ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" }), "未就绪（服务器未设置 R2_PRIVATE_DOWNLOADS=1）");
  assert.equal(text({ ready: false, reason: "R2_CREDENTIALS_INCOMPLETE" }), "未就绪（R2 凭据不完整）");
  assert.equal(text({ ready: false, reason: "SOMETHING_NEW" }), "未就绪（SOMETHING_NEW）", "未知原因原样显示，便于排查");
  assert.equal(text({ ready: false, reason: "" }), "未就绪（原因未知）");
  assert.equal(text(undefined), "未就绪（原因未知）");
  // 汇总行必须用这个函数，避免两处文案各说各话。
  assert.match(source, /\["下载链接签名", campusNetworkSignatureText\(view\.privateDownloads\)\]/);
});

test("enabling the gate with forwarded signing says the Worker must switch to enforce", async () => {
  const document = new SyntheticElement();
  const save = new SyntheticButton(); save.id = "save-campus-network";
  const status = new SyntheticElement(); status.id = "campus-network-status";
  document.append(save, status);
  const prompts = [];
  const context = harness(document, executableStatements([], false, ['requireAdminElement("#save-campus-network"']), {
    campusNetworkView: { ok: true, data: { mode: "off" }, revision: "rev-1", privateDownloads: { ready: true, reason: "", mode: "forwarded", linkOrigin: "https://resources.nkustudy.top" }, warnings: [] },
    campusNetworkDraft: { mode: "enforced", cidrs: ["221.238.245.0/25"], message: "" },
    window: { confirm: (message) => { prompts.push(message); return false; } },
    saveCampusNetworkAdmin: async () => assert.fail("a declined confirmation must not write"),
  });
  await save.trigger("click");
  assert.match(prompts[0], /GATE_MODE=enforce/);
  assert.doesNotMatch(prompts[0], /演示模式|R2 桶改为私有/);
  assert.equal(status.textContent, "");
});

test("every permission point has a readable name and every admin tab maps to a real permission", () => {
  const permissionStatements = pageConst("permissionLabels") + pageConst("tabPermissions");
  const labels = pageValue("permissionLabels", permissionStatements);
  const tabs = pageValue("tabPermissions", permissionStatements);
  assert.deepEqual(Object.keys(labels).sort(), [...ADMIN_PERMISSION_POINTS].sort(), "权限点与名称一一对应，不多不少");
  for (const [key, label] of Object.entries(labels)) {
    assert.equal(typeof label === "string" && label.length > 0 && !label.includes("."), true, `${key} 的名称是可读的中文`);
  }
  // 「校园网下载限制」与「R2 同步」是两个独立的权限点，名称各自说清楚。
  assert.equal(labels["storage.manage"], "R2 同步");
  assert.equal(labels["campus-network.manage"], "校园网下载限制");
  for (const [tab, permission] of Object.entries(tabs)) assert.ok(permission === null || ADMIN_PERMISSION_POINTS.includes(permission), `${tab} → ${permission}`);
  assert.equal(tabs["campus-network"], "campus-network.manage", "与路由注册表一致");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["PUT /admin-api/campus-network"], tabs["campus-network"]);
  assert.equal(tabs.audit, "audit.read");
});

test("the fallback role presets match the server's presets", () => {
  const presets = pageValue("rolePresetFallback", pageConst("rolePresetFallback"));
  const sorted = (value) => Object.fromEntries(Object.entries(value).map(([role, list]) => [role, [...list].sort()]));
  assert.deepEqual(sorted(presets), sorted(ADMIN_ROLE_PRESETS));
});

test("every registered admin action has a readable name in the audit log", () => {
  const label = pageValue("auditActionLabel", pageConst("auditActionLabels") + pageConst("auditActionLabel"));
  const keys = pageValue("auditActionLabels", pageConst("auditActionLabels")).map(([key]) => key);
  // 路由代码里自定义的动作名（login.success、campus-network.updated 等）。
  const customActions = [...adminServerSource.matchAll(/__audit\.action = "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(customActions.includes("campus-network.updated") && customActions.includes("login.success"));
  const registered = Object.keys(ADMIN_ROUTE_PERMISSIONS)
    .filter((key) => ADMIN_ROUTE_PERMISSIONS[key] !== "__disabled__")
    .map((key) => key.replace(/:[A-Za-z]+/g, "abc123"));
  const actions = [...new Set([...registered, ...customActions, "content.create", "content.update", "content.delete"])];
  const unlabeled = actions.filter((action) => label(action) === action);
  assert.deepEqual(unlabeled, [], "these actions would show up as raw paths in the audit log");
  assert.equal(actions.every((action) => /[\u4e00-\u9fff]/.test(label(action))), true, "名称都是中文");
  assert.equal(label("campus-network.updated"), "修改校园网下载限制");
  assert.equal(label(PERMISSION_SPLIT_AUDIT_ACTION), "拆分权限时自动补上权限", "升级时自动补权限的审计记录也有名称");
  assert.equal(label("GET /admin-api/campus-network"), "读取校园网下载设置");
  assert.equal(label("content.update"), "修改评价或反馈");
  assert.equal(label("GET /admin-api/reviews/abc123"), "读取评价详情");
  assert.equal(label("PATCH /admin-api/feedback/settings"), "修改反馈设置");
  assert.equal(label("GET /admin-api/something-new"), "GET /admin-api/something-new", "未登记的动作原样显示，便于排查");
  assert.equal(new Set(keys).size, keys.length, "名称表里没有重复的键");
});

test("the audit log shows a campus network change as one readable sentence", () => {
  const context = harness(new SyntheticElement(), executableStatements(["campusNetworkAuditText"]));
  const text = context.campusNetworkAuditText;
  assert.equal(text("campus-network.updated", JSON.stringify({ outcome: "ok", mode: { before: "off", after: "enforced" }, cidrCount: 5, cidrsChanged: false, signing: "forwarded" })), "模式：off → enforced；网段 5 条（未改）；签名：本站域名转发");
  assert.equal(text("campus-network.updated", JSON.stringify({ mode: { before: "enforced", after: "off" }, cidrCount: 6, cidrsChanged: true, signing: "presigned" })), "模式：enforced → off；网段 6 条（有改动）；签名：R2 预签名");
  assert.equal(text("campus-network.updated", JSON.stringify({ mode: { after: "off" }, cidrCount: 5, cidrsChanged: null, signing: "unenforced" })), "模式：未知 → off；网段 5 条；签名：尚未就绪");
  // 其它动作、旧格式摘要和无法解析的内容都不显示这句话，原始摘要仍在「对象与变化」里。
  assert.equal(text("PUT /admin-api/campus-network", JSON.stringify({ mode: "off", cidrCount: 1 })), "");
  assert.equal(text("campus-network.updated", JSON.stringify({ mode: "off", cidrCount: 1 })), "", "旧格式的摘要是字符串而不是对象");
  assert.equal(text("campus-network.updated", "not json"), "");
  assert.equal(text("POST /admin-api/home", "{}"), "");
  assert.match(source, /campusNetworkAuditText\(item\.action, item\.detail \|\| ""\)/, "审计列表使用这个函数");
});

test("the admin layout keeps panels beside the navigation under a wrapping row", () => {
  // #admin-app 允许换行是为了让顶部的提示横幅独占一行；面板的基准宽度必须取 0，
  // 否则面板会按内容宽度被挤到导航下方（2026-12-03 在预览环境实测到的回归）。
  const style = source.match(/<style>([\s\S]*)<\/style>/)?.[1] || "";
  assert.match(style, /#admin-app > div\[id\$="-admin-panel"\],\s*#admin-app > section\[id\$="-admin-panel"\] \{\s*flex: 1 1 0;/);
  assert.match(style, /@media \(max-width: 900px\) \{\s*#admin-app > div\[id\$="-admin-panel"\],\s*#admin-app > section\[id\$="-admin-panel"\] \{\s*flex-basis: auto;/);
  // 草稿提示在 DOM 里排在导航之后：靠 order 提前，否则面板会被它挤到下一行。
  assert.match(style, /#must-change-banner,\s*#moderation-drafts-notice \{\s*flex: 1 0 100%;\s*order: -1;\s*width: 100%;/);
  const global = fs.readFileSync(new URL("../src/styles/global.css", import.meta.url), "utf8");
  assert.match(global, /#admin-app \{ display: flex; flex-wrap: wrap;/);
});
