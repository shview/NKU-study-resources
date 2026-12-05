import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

// 学习指南针的列表页和详情页走站内其它页面同一套外观：目录页的搜索/筛选/卡片、详情页的面板和图标。
// 这里守住三件事：页面只用图标表里的图标、不用字符充当图标；卡片和图标组件把属性透传到根元素
// （父级作用域样式靠它生效）；列表页的目录样式与课程页保持一致。
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const require = createRequire(import.meta.url);

// 把一段 TypeScript 编译后在隔离环境里执行：用来直接调用页面 frontmatter 里的整理逻辑和 lib 里的纯函数。
function loadTypescript(relative, overrides = {}, { tail = "", source } = {}) {
  const text = source ?? readFileSync(new URL(relative, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(text + tail, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Error,
    require: (name) => Object.hasOwn(overrides, name) ? overrides[name] : require(name),
  }, { filename: relative });
  return module.exports;
}

// 页面模板：frontmatter 之后、样式和脚本之前。图标只应该出现在这里，以 <Icon> 的形式。
function template(source) {
  const start = source.indexOf("\n---", 3) + 4;
  const end = source.indexOf("<style>", start);
  assert.ok(start > 3 && end > start, "page is expected to have a frontmatter and a style block");
  return source.slice(start, end);
}

function iconNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/<Icon\s[^>]*?name=(?:"([a-z-]+)"|\{([^}]*)\})/g)) {
    if (match[1]) names.add(match[1]);
    else {
      // name={a === "x" ? "one" : "two"}：比较用的字面量不是图标名。
      for (const literal of match[2].replace(/[!=]==\s*"[^"]*"/g, "").matchAll(/"([a-z-]+)"/g)) names.add(literal[1]);
    }
  }
  for (const match of source.matchAll(/\bicon:\s*(?:[a-z=! ==]*\? ")?"([a-z-]+)"/g)) names.add(match[1]);
  for (const match of source.matchAll(/iconElement\("([a-z-]+)"\)/g)) names.add(match[1]);
  return [...names];
}

const listPage = read("../src/pages/guides/index.astro");
const detailPage = read("../src/pages/guides/[id].astro");
const card = read("../src/components/CatalogCard.astro");
const icon = read("../src/components/Icon.astro");
const coursesPage = read("../src/pages/courses/index.astro");
const { ICONS } = loadTypescript("../src/lib/icons.ts");

test("the icon table only holds inert line-art shapes", () => {
  const shapes = new Set(["circle", "rect", "path", "line", "polyline", "polygon", "ellipse"]);
  for (const [name, markup] of Object.entries(ICONS)) {
    assert.match(name, /^[a-z]+(-[a-z]+)*$/, `icon names are kebab-case: ${name}`);
    const tags = [...markup.matchAll(/<\/?([a-z]+)/g)].map((match) => match[1]);
    assert.ok(tags.length > 0, `${name} is not empty`);
    for (const tag of tags) assert.ok(shapes.has(tag), `${name} only draws with ${[...shapes].join("/")}, found <${tag}>`);
    assert.doesNotMatch(markup, /\son[a-z]+=|\shref=|\sstyle=|<script|javascript:/i, `${name} carries no behaviour`);
  }
  for (const name of ["search", "chevron-left", "chevron-right", "chevron-down", "arrow-left", "external-link", "file-text", "book-open", "info", "list"]) {
    assert.ok(ICONS[name], `the catalog and guide pages rely on the ${name} icon`);
  }
});

test("the icon component follows the text colour and forwards attributes to its root", () => {
  // 父组件的作用域样式（data-astro-cid-*）作为属性传进来，必须落到 <svg> 上才会生效。
  const markup = icon.slice(icon.indexOf("---", 4) + 3);
  assert.match(markup, /\n\s*\{\.\.\.rest\}\n\/>/, "extra attributes land on the <svg> root");
  assert.match(markup, /aria-hidden=\{label \? undefined : "true"\}/);
  assert.match(markup, /set:html=\{ICONS\[name\]\}/);
  assert.match(read("../src/styles/global.css"), /\.icon \{[^}]*fill: none;[^}]*stroke: currentColor;/);
});

test("every icon the guide pages and the shared card use exists in the icon table", () => {
  for (const [label, names] of [
    ["guides/index.astro", iconNames(listPage)],
    ["guides/[id].astro", iconNames(detailPage)],
    ["CatalogCard.astro", iconNames(card)],
  ]) {
    assert.ok(names.length > 0, `${label} uses icons`);
    for (const name of names) assert.ok(Object.hasOwn(ICONS, name), `${label}: unknown icon "${name}"`);
  }
  assert.ok(iconNames(card).includes("external-link") && iconNames(card).includes("chevron-right"), "the card arrow switches to an external-link icon");
});

test("the guide pages no longer use characters or single words as icons", () => {
  // 旧页面用汉字「指南」当标志、用 › ← ↗ 当箭头。模板里再出现这类符号就是退回去了。
  const glyphs = /[\u2190-\u21ff\u2460-\u24ff\u25a0-\u25ff\u2600-\u27bf\u2b00-\u2bff]|›|«|»/;
  for (const [label, source] of [["guides/index.astro", listPage], ["guides/[id].astro", detailPage]]) {
    const body = template(source);
    assert.doesNotMatch(body, glyphs, `${label} renders arrows and marks with the icon table`);
    assert.doesNotMatch(body, /aria-hidden="true">[^<{]*[\u4e00-\u9fff]+[^<{]*</, `${label} hides no decorative words from screen readers`);
  }
  // 控件都用元素拼出来；仅有的例外是清空容器，以及把图标表里的片段放进新建的 <svg>。
  assert.doesNotMatch(listPage, /\.innerHTML = (?!"";|ICONS\[)/, "list page builds its controls from elements instead of markup strings");
});

test("the guide list page is built from the same catalog parts as the courses page", () => {
  const body = template(listPage);
  for (const pattern of [
    /class="catalog-search" role="search"/,
    /<Icon name="search" \/>/,
    /id="guide-query"[^>]*type="search"/,
    /role="group" aria-label="按主题筛选"/,
    /role="group" aria-label="按内容类型筛选"/,
    /data-topic=\{topic\.id\} aria-pressed="false"/,
    /data-kind=\{kind\.id\} aria-pressed="false"/,
    /<Icon name=\{topic\.icon\} \/>/,
    /<Icon name=\{kind\.icon\} \/>/,
    /class="catalog-results-bar"/,
    /id="guide-count" role="status"/,
    /class="pagination" id="guide-pagination" hidden/,
    /class="empty catalog-empty" id="guide-empty" hidden/,
  ]) {
    assert.match(body, pattern);
  }
  assert.match(listPage, /import CatalogCard from "..\/..\/components\/CatalogCard\.astro";/);
  assert.doesNotMatch(body, /<a\s[^>]*class="[^"]*\b\w*card\b/, "every entry card comes from the shared card component");
  assert.match(listPage, /const pageSize = 10;/, "ten entries per page, like the courses page");
  assert.equal((body.match(/<CatalogCard\s/g) || []).length, 1, "a single card shape for guides, experiences and PDFs");
  for (const attribute of ["data-search", "data-topics", "data-kind"]) {
    assert.match(body, new RegExp(`${attribute}=\\{item\\.`), `cards carry ${attribute} for the filter script`);
  }
  // 脚本读取的属性与卡片输出一致。
  for (const dataset of ["dataset.search", "dataset.topics", "dataset.kind", "dataset.filtered"]) {
    assert.ok(listPage.includes(dataset), `filter script reads ${dataset}`);
  }
});

test("the shared card forwards attributes, keeps the course card contract and marks external links", () => {
  assert.match(card, /\n\s*\{\.\.\.rest\}\n>/, "extra attributes land on the card's root link");
  assert.match(card, /class:list=\{\["course-card", "catalog-card"/);
  assert.match(card, /target: "_blank", rel: "noopener"/);
  assert.match(card, /\.\.\.rest \} = Astro\.props;/);
  assert.match(card, /fact\.datetime \? <time datetime=\{fact\.datetime\}>/);

  // 课程页脚本靠这些找卡片、读标签：类名和 data 属性不能丢。
  const courseCard = read("../src/pages/courses/_CatalogCard.astro");
  assert.match(courseCard, /<CatalogCard\s*\{\.\.\.rest\}/);
  assert.match(courseCard, /data-search=\{course\.title\}/);
  assert.match(courseCard, /data-tags=\{tags\.join\("\|"\)\}/);
  assert.doesNotMatch(courseCard, /<style/, "the card's look lives in the shared component");
  const script = coursesPage.slice(coursesPage.indexOf("<script>"));
  assert.match(script, /querySelectorAll<HTMLElement>\("\.course-card"\)/);
  assert.match(script, /item\.dataset\.tags/);
  assert.match(script, /item\.dataset\.search/);
});

test("the guide list keeps the course catalog styles in sync", () => {
  // 指南列表页的第一段样式是课程页目录样式的逐字副本；课程页改了目录样式而这边没跟上时在这里报出来。
  const guidesStyles = [...listPage.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
  const coursesStyles = [...coursesPage.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
  assert.ok(guidesStyles.length >= 2 && coursesStyles.length >= 1);
  const copied = guidesStyles[0].replace(/^\s*\/\*[\s\S]*?\*\/\n/, "").trim();
  assert.ok(copied.length > 1000, "the copied catalog block is not empty");
  const kept = coursesStyles.some((style) => style.includes(copied));
  assert.ok(kept, "guides/index.astro must carry the same catalog style block as courses/index.astro");
});

test("markdown summaries become plain text for the cards", () => {
  const { markdownToPlainText } = loadTypescript("../src/lib/markdown.ts");
  assert.equal(markdownToPlainText("## 选课指南\n\n**步骤**：登录 [教务系统](https://example.invalid) 后操作"), "选课指南 步骤：登录 教务系统 后操作");
  assert.equal(markdownToPlainText("| 等级 | 绩点 |\n| --- | --- |\n| A | 4.0 |"), "等级 绩点 A 4.0");
  assert.equal(markdownToPlainText("1. 第一节\n2. 第二节"), "第一节 第二节");
  assert.equal(markdownToPlainText("> 引用 `code` ![图](https://example.invalid/a.png)"), "引用 code");
  assert.equal(markdownToPlainText("A &amp; B &lt;tag&gt; &quot;q&quot;"), "A & B <tag> \"q\"");
  assert.equal(markdownToPlainText("<img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>", "raw HTML stays visible text instead of markup");
  for (const empty of ["", "  \n ", "![only an image](https://example.invalid/a.png)"]) assert.equal(markdownToPlainText(empty), "");
});

test("every guide and document turns into a card that the filters can find", () => {
  const snapshot = JSON.parse(read("../server/data/learning-compass-snapshot.json"));
  const documents = JSON.parse(read("../content/guide-documents.json"));
  const { markdownToPlainText } = loadTypescript("../src/lib/markdown.ts");
  const frontmatter = listPage.slice(listPage.indexOf("---") + 3, listPage.indexOf("\n---", 3));
  const { items, topics, kinds } = loadTypescript("../src/pages/guides/index.astro", {
    "../../layouts/Layout.astro": {},
    "../../components/Icon.astro": {},
    "../../components/CatalogCard.astro": {},
    "../../../server/data/learning-compass-snapshot.json": snapshot,
    "../../../content/guide-documents.json": documents,
    "../../lib/markdown": { markdownToPlainText },
  }, { source: frontmatter, tail: "\nexport { items, topics, kinds };" });
  // 隔离环境里创建的对象原型不同，先过一遍 JSON 再做结构比较。
  const cards = JSON.parse(JSON.stringify(items));
  const topicIds = new Set(JSON.parse(JSON.stringify(topics)).map((topic) => topic.id));
  const kindIds = new Set(JSON.parse(JSON.stringify(kinds)).map((kind) => kind.id));

  assert.equal(cards.length, snapshot.guides.length + documents.length);
  assert.deepEqual(cards.slice(0, snapshot.guides.length).map((item) => item.url), snapshot.guides.map((guide) => `/guides/${guide.id}/`), "guides keep their snapshot order");
  const perTopic = new Map([...topicIds].map((id) => [id, 0]));
  const perKind = new Map([...kindIds].map((id) => [id, 0]));
  for (const item of cards) {
    assert.ok(item.topics.length > 0, `${item.title} belongs to at least one topic`);
    for (const id of item.topics) assert.ok(topicIds.has(id), `${item.title}: unknown topic ${id}`);
    assert.ok(kindIds.has(item.kind), `${item.title}: unknown kind ${item.kind}`);
    assert.ok(Object.hasOwn(ICONS, item.icon), `${item.title}: unknown icon ${item.icon}`);
    assert.ok(item.summary.length > 0 && !/[*#]|\]\(|<\/|\|/.test(item.summary), `${item.title}: the summary is plain text`);
    assert.ok(item.search.trim().length > 0 && item.search === item.search.toLowerCase(), `${item.title}: searchable`);
    assert.ok(item.tags.length > 0 && item.tags.every(Boolean), `${item.title}: tagged`);
    assert.equal(item.external, item.kind === "pdf", `${item.title}: only PDFs open in a new tab`);
    for (const id of item.topics) perTopic.set(id, perTopic.get(id) + 1);
    perKind.set(item.kind, perKind.get(item.kind) + 1);
  }
  for (const [id, count] of perTopic) assert.ok(count > 0, `topic ${id} has content`);
  for (const [id, count] of perKind) assert.ok(count > 0, `kind ${id} has content`);
  assert.equal(new Set(cards.map((item) => item.url)).size, cards.length, "cards are not listed twice");
});

test("the guide detail page uses the site's panel, pills and buttons", () => {
  const body = template(detailPage);
  for (const pattern of [
    /<nav class="panel guide-toc" aria-label="本篇目录">/,
    /<h2><Icon name="list" \/>本篇目录<\/h2>/,
    /<article class="panel guide-article">/,
    /class="course-meta guide-meta"/,
    /<span class="pill"><Icon name=\{experience \? "book-open" : "file-text"\} \/>/,
    /<span class="pill"><Icon name="calendar" \/>更新 \{updated\}<\/span>/,
    /<span class="pill"><Icon name="clock" \/>/,
    /class="header-actions guide-meta-actions"/,
    /category: "infringement"/,
    /<a class="button secondary meta-return" href="\/guides\/"><Icon name="arrow-left" \/>返回<\/a>/,
    /class="guide-notice" role="note"/,
    /<nav class="guide-pager" aria-label="上一篇和下一篇">/,
    /<Icon name="chevron-left" \/>/,
    /<Icon name="chevron-right" \/>/,
  ]) {
    assert.match(body, pattern, String(pattern));
  }
  assert.match(detailPage, /href=\{sourceUrl\(source\)\} target="_blank" rel="noopener"/, "source files open in a new tab");
  assert.match(detailPage, /source\.file_url \|\| source\.official_page_url \|\| \("url" in source \? source\.url : ""\)/, "the address falls back from file to official page to link");
  for (const match of detailPage.matchAll(/set:html=\{/g)) {
    assert.ok(detailPage.startsWith("set:html={markdownToHtml(", match.index), "guide text is rendered through the sanitising markdown renderer");
  }
  assert.match(read("../src/styles/skin.css"), /:root:root \.panel \.guide-section > h2 \{[^}]*font-size: 1\.25rem;/, "section titles stay above body text");
});

// 极简 DOM：和浏览器一样，按属性查找会返回所有带该属性的元素，不分标签。
// 用来在测试里直接运行页面的客户端脚本（卡片自己也带 data-kind / data-topics，
// 筛选按钮如果从整个页面里找，卡片就会被当成按钮——2026-12-03 预览环境实测到的回归）。
function fakeDocument() {
  const dash = (key) => String(key).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  const view = { scrollY: 0, innerHeight: 900 };
  class Element {
    constructor(tag, attrs = {}, text = "") {
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.children = [];
      this.parent = null;
      this.listeners = {};
      this.hidden = false;
      this.textContent = text;
      this.className = "";
      this.value = "";
      this.disabled = false;
      this.type = "";
      this.offsetTop = 0;
      this.offsetHeight = 0;
      this.scrollHeight = 0;
      this.dataset = new Proxy({}, {
        get: (_, key) => this.attrs[`data-${dash(key)}`],
        set: (_, key, value) => {
          this.attrs[`data-${dash(key)}`] = String(value);
          return true;
        },
      });
    }
    get id() { return this.attrs.id; }
    get hash() { return String(this.attrs.href || "").includes("#") ? String(this.attrs.href).slice(String(this.attrs.href).indexOf("#")) : ""; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
    removeAttribute(name) { delete this.attrs[name]; }
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
    dispatch(type) { for (const listener of this.listeners[type] || []) listener({}); }
    click() { this.dispatch("click"); }
    focus() { this.focused = true; }
    querySelectorAll(selector) { return queryAll(this, selector); }
    querySelector(selector) { return queryAll(this, selector)[0] ?? null; }
    getBoundingClientRect() { return { top: this.offsetTop - view.scrollY, height: this.offsetHeight }; }
    append(...nodes) {
      for (const node of nodes) {
        if (node instanceof Element) node.parent = this;
        this.children.push(node);
      }
    }
    set innerHTML(value) {
      this.children = [];
      this.markup = value;
    }
    matches(compound) {
      for (const [ , id, className, attribute] of compound.matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)\]/g)) {
        if (id && this.attrs.id !== id) return false;
        if (className && !String(this.attrs.class || this.className).split(/\s+/).includes(className)) return false;
        if (attribute && !Object.hasOwn(this.attrs, attribute)) return false;
      }
      return true;
    }
  }
  const queryAll = (root, selector) => {
    const ancestors = selector.trim().split(/\s+/);
    const compound = ancestors.pop();
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (!(child instanceof Element)) continue;
        const lineage = [...ancestors];
        for (let cursor = child.parent; cursor && lineage.length; cursor = cursor.parent) {
          if (cursor.matches(lineage[lineage.length - 1])) lineage.pop();
        }
        if (child.matches(compound) && lineage.length === 0) found.push(child);
        visit(child);
      }
    };
    visit(root);
    return found;
  };
  const root = new Element("document");
  const document = {
    documentElement: new Element("html"),
    querySelector: (selector) => queryAll(root, selector)[0] ?? null,
    querySelectorAll: (selector) => queryAll(root, selector),
    createElement: (tag) => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag),
  };
  return { document, root, Element, view };
}

// 取出 .astro 页面里的客户端脚本，编译后在隔离环境里运行。
function runPageScript(script, globals) {
  const { outputText } = ts.transpileModule(script, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { module, exports: module.exports, console, HTMLInputElement: class {}, HTMLElement: class {}, HTMLButtonElement: class {}, HTMLAnchorElement: class {}, ...globals });
}

test("the list page's filter script filters, searches and pages — and leaves cards alone when clicked", () => {
  const { document, root, Element } = fakeDocument();

  const input = new Element("input", { id: "guide-query" });
  const filters = new Element("div", { class: "guide-filters" });
  const topicButtons = ["", "freshman", "study", "life", "senior"].map((id) => new Element("button", { "data-topic": id, "aria-pressed": String(id === "") }));
  const kindButtons = ["", "guide", "experience", "pdf"].map((id) => new Element("button", { "data-kind": id, "aria-pressed": String(id === "") }));
  filters.append(...topicButtons, ...kindButtons);
  const rows = Array.from({ length: 103 }, (_, index) => {
    const kind = ["guide", "experience", "pdf"][index % 3];
    return {
      kind,
      topics: kind === "pdf" ? ["senior"] : kind === "experience" ? ["senior", "freshman"] : ["study", "freshman"],
      search: `条目 ${index} ${index % 5 === 0 ? "推免" : ""}`,
    };
  });
  const cards = rows.map((row) => new Element("a", { class: "course-card catalog-card", "data-kind": row.kind, "data-topics": row.topics.join(" "), "data-search": row.search }));
  const list = new Element("div", { id: "guide-list", class: "course-list" });
  list.append(...cards);
  const pagination = new Element("div", { id: "guide-pagination" });
  pagination.hidden = true;
  const empty = new Element("div", { id: "guide-empty" });
  empty.hidden = true;
  const resetEmpty = new Element("button", { id: "guide-reset-empty" });
  empty.append(resetEmpty);
  const count = new Element("p", { id: "guide-count" }, "103 项内容");
  const reset = new Element("button", { id: "guide-reset" });
  reset.hidden = true;
  const page = new Element("main");
  page.append(input, filters, count, list, pagination, empty, reset);
  root.append(page);

  runPageScript(listPage.match(/<script>([\s\S]*?)<\/script>/)?.[1] || "", {
    document,
    require: (name) => {
      if (name === "../../lib/browser-dom") {
        return { requireElement: (selector) => {
          const found = document.querySelector(selector);
          if (!found) throw new Error(`missing ${selector}`);
          return found;
        } };
      }
      if (name === "../../lib/icons") return { ICONS };
      throw new Error(`unexpected import ${name}`);
    },
  }, { filename: "guides-list-script.js" });

  const shown = () => cards.filter((card) => !card.hidden).length;
  const pressed = (buttons) => buttons.map((button) => button.getAttribute("aria-pressed")).join(",");
  const text = (node) => (node instanceof Element ? (node.children.length ? node.children.map(text).join("") : node.textContent) : String(node));
  const pageLabel = () => pagination.children.map(text).join("|");
  const expectRows = (predicate) => rows.filter(predicate).length;

  assert.equal(count.textContent, "103 项内容", "initial count");
  assert.equal(shown(), 10, "ten cards on the first page");
  assert.equal(pagination.hidden, false);
  assert.equal(pageLabel(), "上一页|第 1 / 11 页，共 103 项|下一页");
  const arrows = () => pagination.children.filter((node) => node instanceof Element && node.tagName === "BUTTON").map((button) => button.children.find((child) => child instanceof Element));
  assert.deepEqual(arrows().map((arrow) => arrow.markup), [ICONS["chevron-left"], ICONS["chevron-right"]], "pager buttons draw arrows from the icon table");
  assert.ok(arrows().every((arrow) => arrow.attrs.class === "icon" && arrow.attrs["aria-hidden"] === "true" && arrow.attrs.viewBox === "0 0 24 24"));
  assert.equal(pagination.children[0].disabled, true, "previous is disabled on the first page");

  topicButtons[1].click();
  assert.equal(count.textContent, `${expectRows((row) => row.topics.includes("freshman"))} 项内容`, "topic filter narrows the list");
  assert.equal(pressed(topicButtons), "false,true,false,false,false");
  // 命中的卡片按原顺序排，前 10 张显示。
  let rank = -1;
  const expectedHidden = rows.map((row) => !row.topics.includes("freshman") || (rank += 1, rank >= 10));
  assert.ok(cards.every((card, index) => card.hidden === expectedHidden[index]), "cards outside the topic or the first page are hidden");

  // 点卡片（例如按住 Ctrl 点开）不能改变筛选状态，卡片也不该被当成切换按钮。
  const before = count.textContent;
  cards[1].click();
  cards[4].click();
  assert.equal(count.textContent, before, "clicking a card does not filter");
  assert.equal(cards[1].getAttribute("aria-pressed"), null, "cards are not toggle buttons");
  assert.equal(Object.keys(cards[1].listeners).length, 0, "cards carry no filter listeners");

  kindButtons[2].click();
  assert.equal(count.textContent, `${expectRows((row) => row.topics.includes("freshman") && row.kind === "experience")} 项内容`, "kind filter combines with the topic");
  assert.equal(pressed(kindButtons), "false,false,true,false");

  input.value = "保研";
  input.dispatch("input");
  assert.equal(count.textContent, `${expectRows((row) => row.topics.includes("freshman") && row.kind === "experience" && row.search.includes("推免"))} 项内容`, "search matches synonyms");
  input.value = "不存在的词";
  input.dispatch("input");
  assert.equal(count.textContent, "0 项内容");
  assert.equal(empty.hidden, false, "empty state shows up");
  resetEmpty.click();
  assert.equal(count.textContent, "103 项内容", "empty-state reset restores the list");
  assert.equal(input.value, "");
  assert.equal(pressed(topicButtons), "true,false,false,false,false");
  assert.equal(pressed(kindButtons), "true,false,false,false");

  pagination.children[2].click();
  assert.equal(pageLabel(), "上一页|第 2 / 11 页，共 103 项|下一页");
  assert.equal(shown(), 10);
  assert.equal(cards[9].hidden, true, "the first page's last card is hidden on page two");
  assert.equal(cards[10].hidden, false, "page two starts at the eleventh card");
  assert.equal(pagination.children[0].disabled, false, "previous becomes available");
  reset.hidden = false;
  reset.click();
  assert.equal(pageLabel(), "上一页|第 1 / 11 页，共 103 项|下一页");
  assert.equal(input.focused, true, "resetting puts the cursor back in the search box");
});

test("the detail page's table of contents follows the scroll position", () => {
  // 高亮只取决于滚动位置：最后一个标题已到达阅读线的小节；点了目录里的某一项后，短时间内保持那一项。
  const { document, root, Element, view } = fakeDocument();
  const ids = ["section-0", "section-1", "section-2", "sources"];
  const tops = [0, 600, 1500, 2400];
  const nav = new Element("nav");
  const links = ids.map((id, index) => {
    const link = new Element("a", { class: "guide-toc-link", href: `#${id}` });
    if (index === 0) link.setAttribute("aria-current", "true");
    return link;
  });
  nav.append(...links);
  const article = new Element("article");
  const sections = ids.map((id, index) => {
    const section = new Element("section", { id });
    section.offsetTop = tops[index];
    return section;
  });
  article.append(...sections);
  root.append(nav, article);
  document.documentElement.scrollHeight = 3200;

  const listeners = {};
  const frames = [];
  const clock = { now: 0 };
  runPageScript(detailPage.match(/<script>([\s\S]*?)<\/script>/)?.[1] || "", {
    window: {
      get innerHeight() { return view.innerHeight; },
      get scrollY() { return view.scrollY; },
      addEventListener: (type, listener) => { listeners[type] = listener; },
    },
    document,
    CSS: { escape: (value) => value },
    performance: { now: () => clock.now },
    // 和浏览器一样下一帧才执行；scrollTo 里统一触发。
    requestAnimationFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
  });

  const current = () => links.map((link) => link.getAttribute("aria-current") === "true");
  const marked = () => current().filter(Boolean).length;
  const scrollTo = (offset) => {
    view.scrollY = offset;
    listeners.scroll();
    for (const callback of frames.splice(0)) callback();
  };
  assert.equal(current().indexOf(true), 0, "top of the page: the first section");
  assert.equal(marked(), 1, "exactly one entry is marked");
  scrollTo(400);
  assert.equal(current().indexOf(true), 1, "the second heading has reached the reading line");
  assert.equal(marked(), 1);
  scrollTo(1200);
  assert.equal(current().indexOf(true), 1, "the third heading is still below the reading line");
  scrollTo(1300);
  assert.equal(current().indexOf(true), 2, "the third heading crossed the reading line");
  scrollTo(2300);
  assert.equal(current().indexOf(true), 3, "the last heading has reached the reading line");
  // 矮窗口：阅读线随视口高度上移。
  view.innerHeight = 600;
  scrollTo(1300);
  assert.equal(current().indexOf(true), 1, "with a short viewport the reading line is higher");
  assert.equal(marked(), 1);

  // 点目录的最后一项：页面末尾的小节可能落不到阅读线上，点中后仍保持高亮，直到用户再次滚动。
  view.innerHeight = 900;
  clock.now = 5000;
  links[3].click();
  assert.equal(current().indexOf(true), 3, "clicking an entry marks it at once");
  scrollTo(1500);
  assert.equal(current().indexOf(true), 3, "the clicked entry stays marked while the page settles");
  clock.now = 5000 + 701;
  scrollTo(1500);
  assert.equal(current().indexOf(true), 2, "once the reader scrolls on, the reading position wins again");
  assert.equal(marked(), 1);
});
