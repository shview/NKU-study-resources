import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// 津南校区 3D 地图是一份独立的静态构建（来源：校园3D地图-网站接入包，作者 NKUlawer，建模 王绅右；经 NKUStudy 重建，
// 改了页面标题、桌面端「返回 NKUStudy」链接、署名条与校徽贴图尺寸），放在 public/campus-map/ 下，随站点一起发布到 /campus-map/。
// 小程序的 web-view 也加载这个地址，所以路径、?embed=wechat / ?buildingId= / ?mode=2d 这些约定不能变。
const root = new URL("../public/campus-map/", import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, root), "utf8");
const names = fs.readdirSync(root, { recursive: true }).map((entry) => String(entry).split(path.sep).join("/")).filter((entry) => !fs.statSync(new URL(entry, root)).isDirectory()).sort();
const size = (name) => fs.statSync(new URL(name, root)).size;
const script = names.find((name) => /^assets\/index-[\w-]+\.js$/.test(name));
const style = names.find((name) => /^assets\/index-[\w-]+\.css$/.test(name));

test("the campus map build ships every file the page needs and nothing stale", () => {
  assert.deepEqual(names.filter((name) => !name.startsWith("assets/")), ["LICENSE-three.txt", "credits.html", "index.html", "nankai-emblem-source.png"]);
  // 带哈希的资源各留一份：更新时旧的必须删掉，避免仓库里越积越多。
  assert.equal(names.filter((name) => /^assets\/index-[\w-]+\.js$/.test(name)).length, 1);
  assert.equal(names.filter((name) => /^assets\/index-[\w-]+\.css$/.test(name)).length, 1);
  const html = read("index.html");
  assert.match(html, /<html lang="zh-CN">/);
  assert.equal(html.match(/<title>([^<]*)<\/title>/)[1], "校园地图 · 津南校区 | NKUStudy");
  for (const asset of html.match(/\/campus-map\/assets\/[\w.-]+/g) || []) assert.ok(names.includes(asset.slice("/campus-map/".length)), `${asset} is referenced by the page`);
  assert.ok(html.includes(`/campus-map/assets/${path.basename(script)}`) && html.includes(`/campus-map/assets/${path.basename(style)}`));
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, "the page shell carries no inline script");
});

test("the campus map bundle talks to no one and keeps its obligations", () => {
  const code = read(script);
  // 打包产物里只允许出现三个字符串常量：两个 SVG/XHTML 命名空间和 three.js 里的一处论文引用；没有任何对外请求地址。
  assert.deepEqual([...new Set(code.match(new RegExp("https?://[^\\s\"'`)<>\\\\)]+", "g")) || [])].sort(), ["http://www.w3.org/1999/xhtml", "http://www.w3.org/2000/svg", "https://jcgt.org/published/0007/04/01/"]);
  assert.doesNotMatch(code, /new Function\(|\beval\(/);
  assert.match(code, /OpenStreetMap contributors/, "OpenStreetMap attribution is rendered on the map");
  assert.match(code, /nkustudy-map-favorites/, "favourites stay in the visitor's browser under the site's own key");
  assert.match(code, /返回 NKUStudy/, "desktop layout links back to the site");
  assert.match(read("credits.html"), /OpenStreetMap contributors[\s\S]*ODbL/);
  assert.match(read("credits.html"), /不用于精确导航/);
  assert.match(read("LICENSE-three.txt"), /MIT License/);
});

test("the campus map stays light enough for phones", () => {
  const total = names.reduce((sum, name) => sum + size(name), 0);
  assert.ok(total < 1_500_000, `map build is ${total} bytes; the budget is 1.5 MB`);
  assert.ok(size("nankai-emblem-source.png") < 150_000, "the emblem decal is shipped downsized");
});

test("the map is reached as its own page, never framed into the site", () => {
  // 全站响应头禁止被嵌入（X-Frame-Options: DENY、frame-ancestors 'none'），站内任何页面都不写 iframe 指向地图。
  const layout = fs.readFileSync(new URL("../src/layouts/Layout.astro", import.meta.url), "utf8");
  const intro = fs.readFileSync(new URL("../src/pages/map/index.astro", import.meta.url), "utf8");
  for (const [name, source] of [["Layout.astro", layout], ["map/index.astro", intro]]) {
    assert.doesNotMatch(source, /<iframe[^>]*campus-map/i, name);
  }
  assert.match(layout, /href: CAMPUS_MAP_INTRO_URL, label: "校园地图"/, "the sidebar links to the introduction page");
  assert.match(intro, /<a class="button" href=\{CAMPUS_MAP_URL\}>/, "the introduction page is what opens the map");
});
