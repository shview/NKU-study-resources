import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { ADMIN_GUIDE_GENERAL, ADMIN_GUIDE_GROUPS, ADMIN_GUIDE_TAB_LINK_PREFIX } from "../src/lib/admin-guide.js";

const ADMIN_TAB_LINK = ADMIN_GUIDE_TAB_LINK_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const source = fs.readFileSync(new URL("../src/pages/admin.astro", import.meta.url), "utf8");
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "the management script is present");
const markup = source.slice(0, source.indexOf("<script>"));

/** 侧边栏配置是字面量数组，直接求值，不在测试里另抄一份。 */
function navConfig() {
  const match = script.match(/const ADMIN_NAV_CONFIG = (\[[\s\S]*?\n    \]);/);
  assert.ok(match, "ADMIN_NAV_CONFIG is present");
  return Function(`return ${match[1]}`)();
}

const entries = ADMIN_GUIDE_GROUPS.flatMap((group) => group.entries);
const isText = (value) => typeof value === "string" && value.trim().length > 0 && value === value.trim();

test("the guide covers every sidebar item, grouped and ordered exactly like the sidebar", () => {
  // 「使用说明」自己不需要一条说明。
  const sidebar = navConfig()
    .map((group) => [group.label, group.items.filter(([tab]) => tab !== "guide").map(([tab, label]) => [tab, label])])
    .filter(([, items]) => items.length > 0);
  const guide = ADMIN_GUIDE_GROUPS.map((group) => [group.label, group.entries.map((entry) => [entry.tab, entry.title])]);
  assert.deepEqual(guide, sidebar, "新增或改名侧边栏页签时，使用说明要同步");
});

test("every guide entry says what the tab does and how to use it", () => {
  for (const entry of entries) {
    assert.ok(isText(entry.purpose), `${entry.tab}: purpose`);
    assert.ok(Array.isArray(entry.steps) && entry.steps.length >= 1, `${entry.tab}: steps`);
    assert.ok([...entry.steps, ...(entry.notes || [])].every(isText), `${entry.tab}: steps and notes are non-empty trimmed strings`);
    assert.equal(entry.steps.join("").includes("undefined"), false, `${entry.tab}: no placeholder text`);
  }
});

test("the guide tab itself needs no permission and has a panel wired to the tab switcher", () => {
  assert.match(script, /^\s*guide: null,$/m, "使用说明对全部管理员可见");
  assert.ok(markup.includes('<div id="guide-admin-panel" hidden>'), "the panel exists and starts hidden like the others");
  assert.match(script, /const guideAdminPanel = requireAdminElement\("#guide-admin-panel", HTMLElement\);/);
  assert.match(script, /^\s*guideAdminPanel\.hidden = tab !== "guide";$/m);
  assert.match(script, /"guide", "使用说明"/, "the sidebar lists it");
  assert.match(script, /guide: NAV_ICON\(/, "it has its own icon");
});

test("使用说明 is the first item in the sidebar", () => {
  // 2026-12-05：负责人要求把「使用说明」放在侧边栏最上面。
  const [first] = navConfig();
  assert.equal(first.label, "帮助");
  assert.deepEqual(first.items, [["guide", "使用说明"]]);
});

test("the guide panel shows the saved Markdown, or the built-in guide when nothing is saved", () => {
  // 2026-12-05 起内容可以编辑：面板不再在构建时写死，而是打开时读取接口并在浏览器里渲染。
  assert.match(script, /import \{ ADMIN_GUIDE_GROUPS, ADMIN_GUIDE_TAB_LINK_PREFIX, defaultGuideMarkdown \} from "\.\.\/lib\/admin-guide\.js";/);
  assert.match(script, /import \{ markdownToHtml \} from "\.\.\/lib\/markdown";/);
  assert.match(markup, /<div class="admin-guide-view markdown-body" id="guide-admin-view">/);
  assert.match(markup, /<div class="admin-guide-edit" id="guide-admin-edit" hidden>/);
  for (const id of ["edit-admin-guide", "reload-admin-guide", "save-admin-guide", "cancel-admin-guide", "reset-admin-guide", "guide-admin-editor", "guide-admin-tabs"]) {
    assert.ok(markup.includes(`id="${id}"`), id);
  }
  assert.match(script, /guideAdminView\.innerHTML = markdownToHtml\(content\.trim\(\) \? content : defaultGuideMarkdown\(\)\);/, "empty saved content falls back to the built-in guide");
  assert.match(script, /guideAdminEditButton\.hidden = guideEditing \|\| !hasPerm\("content\.edit"\);/, "only administrators who can edit content get the 编辑 button");
  assert.match(script, /owner: "admin-guide", height: 560/, "the editor uploads images under the admin-guide owner");
  assert.match(script, /body: JSON\.stringify\(\{ data: \{ content \}, expectedRevision: contentRevisions\.get\("admin-guide"\) \}\)/, "saving uses the revision CAS like the other content");
  // 正文里的 `[文字](#admin-tab:页签)` 变成按钮后，与内置说明里的按钮走同一条绑定。
  assert.match(script, /button\.className = "button secondary admin-guide-open";/);
  const view = script.match(/\n {4}function renderGuideView\(content: string\) \{[\s\S]*?\n {4}\}\n/);
  assert.ok(view, "renderGuideView is present");
  assert.match(view[0], /\n {6}bindGuideLinks\(\);\n {4}\}\n$/, "the rendered view binds its open-tab buttons");
  assert.match(script, /if \(tab === "guide" && !guideState\) \{/, "the guide is loaded the first time its tab opens");
});

test("the built-in guide as Markdown keeps every entry in sidebar order, each with a button that opens its tab", async () => {
  const { defaultGuideMarkdown } = await import("../src/lib/admin-guide.js");
  const { default: MarkdownIt } = await import("markdown-it");
  const markdown = defaultGuideMarkdown();
  for (const item of ADMIN_GUIDE_GENERAL) assert.ok(markdown.includes(`- **${item.title}**：${item.body}`), `general note: ${item.title}`);
  for (const entry of entries) {
    assert.ok(markdown.includes(`### ${entry.title}\n`), `${entry.tab}: heading`);
    assert.ok(markdown.includes(`1. ${entry.steps[0]}`), `${entry.tab}: steps are a numbered list`);
    assert.ok(markdown.includes(`[打开「${entry.title}」](#admin-tab:${entry.tab})`), `${entry.tab}: link that becomes an open-tab button`);
  }
  // 说明文字里的符号不能把结构打乱：渲染后的标题数、分组数、打开链接数都与数据一致。
  const html = new MarkdownIt({ html: false, linkify: true, breaks: true }).render(markdown);
  assert.equal((html.match(/<h2>/g) || []).length, ADMIN_GUIDE_GROUPS.length + 1);
  assert.equal((html.match(/<h3>/g) || []).length, entries.length);
  assert.equal((html.match(/<h1/g) || []).length, 0, "the page title is not part of the content");
  assert.equal((html.match(new RegExp(`href="${ADMIN_TAB_LINK}[^"]+"`, "g")) || []).length, entries.length);
  assert.equal((html.match(/<ol>/g) || []).length, entries.length, "every entry has its steps as an ordered list");
});

test("general notes cover the things every administrator should know", () => {
  assert.ok(ADMIN_GUIDE_GENERAL.length >= 5);
  assert.ok(ADMIN_GUIDE_GENERAL.every((item) => isText(item.title) && isText(item.body)));
  for (const topic of ["登录与会话", "权限", "生效", "服务器内容已变化", "未保存"]) {
    assert.ok(ADMIN_GUIDE_GENERAL.some((item) => item.title.includes(topic) || item.body.includes(topic)), `通用说明缺少「${topic}」`);
  }
});

test("each 「打开」 button opens its tab by clicking the sidebar item, and binding twice binds once", () => {
  const match = script.match(/\n {4}function bindGuideLinks\(\) \{[\s\S]*?\n {4}\}\n/);
  assert.ok(match, "bindGuideLinks is present");
  class Node {
    constructor(dataset) { this.dataset = dataset; this.listeners = new Map(); this.clicks = 0; }
    addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), listener]); }
    click() { this.clicks += 1; for (const listener of this.listeners.get("click") || []) listener({ target: this }); }
  }
  const navItems = navConfig().flatMap((group) => group.items).map(([tab]) => new Node({ adminTab: tab }));
  const buttons = entries.map((entry) => new Node({ guideTab: entry.tab }));
  const context = vm.createContext({
    HTMLElement: class {}, exports: {},
    adminElements: (selector) => ({ "[data-guide-tab]": buttons, ".admin-nav-item": navItems })[selector] || [],
  });
  vm.runInContext(ts.transpileModule(match[0], { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + "\nexports.bindGuideLinks = bindGuideLinks;", context);
  context.exports.bindGuideLinks();
  context.exports.bindGuideLinks();
  buttons.find((button) => button.dataset.guideTab === "backup").click();
  for (const item of navItems) assert.equal(item.clicks, item.dataset.adminTab === "backup" ? 1 : 0, `sidebar item ${item.dataset.adminTab}`);
});

// 公告标签的快捷按钮由代码用 `+ ${tag}` 在运行时拼出来，页面源码里没有逐字出现。
const RUNTIME_LABELS = new Set(["+ 公告", "+ 更新日志", "+ 活动"]);

test("interface names quoted in the guide exist on the page (buttons are not renamed silently)", () => {
  // 说明里也会提到访客看到的页面名称（如「课程评价」）和服务端返回的提示语，所以把其他页面和服务端一并纳入核对范围。
  const pages = fs.readdirSync(new URL("../src/pages/", import.meta.url)).filter((name) => name.endsWith(".astro"));
  const corpus = [source, fs.readFileSync(new URL("../server/admin-server.mjs", import.meta.url), "utf8"),
    ...pages.map((name) => fs.readFileSync(new URL(`../src/pages/${name}`, import.meta.url), "utf8"))].join("\n");
  const quoted = new Set();
  for (const text of [...entries.flatMap((entry) => [entry.purpose, ...entry.steps, ...(entry.notes || [])]), ...ADMIN_GUIDE_GENERAL.map((item) => item.body)]) {
    for (const [, label] of text.matchAll(/「([^」]+)」/g)) quoted.add(label);
  }
  const missing = [...quoted].filter((label) => !RUNTIME_LABELS.has(label) && !corpus.includes(label));
  assert.deepEqual(missing, [], "these quoted names no longer appear in admin.astro; update the guide or the page");
});
