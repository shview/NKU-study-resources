import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { runtimeDataPathMap } from "../server/runtime-config.mjs";
import { defaultWatermark, normalizeWatermark, watermarkOverrideCss, watermarkTileSvg, watermarkTileUrl } from "../server/watermark-settings.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("watermark settings fall back to the factory defaults and clamp what admins type", () => {
  assert.deepEqual(defaultWatermark(), { enabled: true, line1: "NKUStudy", line2: "南开课程资料导航", line3: "nkustudy.top", opacity: 0.06, rotate: -30, fontSize: 20, gap: 1 });
  assert.deepEqual(normalizeWatermark(undefined), defaultWatermark());
  assert.deepEqual(normalizeWatermark([]), defaultWatermark());
  assert.deepEqual(normalizeWatermark({ opacity: "0.1" }), { ...defaultWatermark(), opacity: 0.1 });
  assert.equal(normalizeWatermark({ opacity: "abc" }).opacity, 0.06, "non-numeric opacity falls back to the default");
  assert.equal(normalizeWatermark({ opacity: 0.001 }).opacity, 0.06, "opacity below the minimum falls back to the default");
  assert.equal(normalizeWatermark({ opacity: 5 }).opacity, 0.06, "opacity above the maximum falls back to the default");
  assert.equal(normalizeWatermark({ opacity: 0.123456 }).opacity, 0.12);
  assert.equal(normalizeWatermark({ enabled: false }).enabled, false);
  assert.equal(normalizeWatermark({ enabled: "no" }).enabled, true, "only an explicit false disables the watermark");
  // 某一行留空表示不画；没给出的字段取默认值。
  assert.equal(normalizeWatermark({ line2: "  " }).line2, "");
  assert.equal(normalizeWatermark({ line2: null }).line2, "");
  assert.equal(normalizeWatermark({}).line2, "南开课程资料导航");
  assert.equal(normalizeWatermark({ line1: "x".repeat(100) }).line1.length, 40);
});

test("the override stylesheet is only emitted when the watermark differs from the factory image", () => {
  // 出厂值已经在 skin.css 里：默认配置不给每个页面增加体积。
  assert.equal(watermarkOverrideCss(defaultWatermark()), "");
  assert.equal(watermarkOverrideCss({}), "");
  assert.equal(watermarkOverrideCss({ enabled: false }), "");
  const custom = watermarkOverrideCss({ line1: "测试站", opacity: 0.12 });
  assert.match(custom, /^:root:root\{--watermark-image:url\("data:image\/svg\+xml,/);
  assert.match(custom, /:root:root\[data-theme="dark"\]\{--watermark-image:url\("data:image\/svg\+xml,/);
  assert.ok(custom.includes(encodeURIComponent("测试站")), "the custom text is URL-encoded into the tile");
  assert.ok(!custom.includes("<"), "the SVG markup is encoded, so it cannot break out of the inline style");
  // 暗色比亮色深 0.01。encodeURIComponent 会编码等号但保留单引号。
  assert.match(custom, /fill-opacity%3D'0\.12'/);
  assert.match(custom, /fill-opacity%3D'0\.13'/);
});

test("watermark text is escaped as XML and empty lines leave no text element", () => {
  const svg = watermarkTileSvg(normalizeWatermark({ line1: "<b>&\"'", line2: "", line3: "" }), "rgb(1,2,3)", 0.06);
  assert.ok(svg.includes("&lt;b&gt;&amp;\"'"));
  assert.equal((svg.match(/<text /g) || []).length, 3, "one text per row for the single remaining line");
  assert.ok(!svg.includes("<b>"), "raw markup never reaches the SVG");
  // 列的顺序与出厂瓦片一致：第 1、3、2 行。
  const all = watermarkTileSvg(defaultWatermark(), "rgb(1,2,3)", 0.06);
  assert.match(all, /x='130'[^>]*>NKUStudy<\/text>/);
  assert.match(all, /x='390'[^>]*>nkustudy\.top<\/text>/);
  assert.match(all, /x='650'[^>]*>南开课程资料导航<\/text>/);
  assert.equal((all.match(/<text /g) || []).length, 9);
});

test("removing a line re-packs the tile instead of leaving a gap", () => {
  // 默认参数、三行都有字：与出厂瓦片逐项相同（780×540，列在 130 / 390 / 650，行在 90 / 270 / 450，旋转 -30°）。
  const all = watermarkTileSvg(defaultWatermark(), "rgb(1,2,3)", 0.06);
  assert.match(all, /width='780' height='540'/);
  assert.deepEqual([...all.matchAll(/x='([\d.]+)' y='([\d.]+)'/g)].map((match) => `${match[1]},${match[2]}`).sort(), ["130,270", "130,450", "130,90", "390,270", "390,450", "390,90", "650,270", "650,450", "650,90"]);
  assert.ok(all.includes("font-size='20'") && all.includes("rotate(-30 130 90)"));
  // 去掉第二行：瓦片变窄成两列，其余两行重新铺满，不留空位。
  const two = watermarkTileSvg(normalizeWatermark({ line2: "" }), "rgb(1,2,3)", 0.06);
  assert.match(two, /width='520' height='540'/);
  assert.equal((two.match(/<text /g) || []).length, 6);
  assert.match(two, /x='130'[^>]*>NKUStudy<\/text>/);
  assert.match(two, /x='390'[^>]*>nkustudy\.top<\/text>/);
  assert.ok(!two.includes("x='650'"), "the empty line's column is gone rather than left blank");
  // 只留第一行：一列。
  const one = watermarkTileSvg(normalizeWatermark({ line2: "", line3: "" }), "rgb(1,2,3)", 0.06);
  assert.match(one, /width='260' height='540'/);
  assert.equal((one.match(/<text /g) || []).length, 3);
});

test("rotation, font size and spacing are clamped and old settings keep the factory look", () => {
  assert.deepEqual(normalizeWatermark({ rotate: -45, fontSize: 30, gap: 1.4 }), { ...defaultWatermark(), rotate: -45, fontSize: 30, gap: 1.4 });
  // 超出范围或不是数字：回到默认值。
  const clamped = normalizeWatermark({ rotate: -99, fontSize: 500, gap: "x" });
  assert.equal(clamped.rotate, -30);
  assert.equal(clamped.fontSize, 20);
  assert.equal(clamped.gap, 1);
  // 保存时没有这些字段的老数据：按默认值补上，发布的样式与改动前完全一致。
  const legacy = normalizeWatermark({ line1: "测试站", opacity: 0.12 });
  assert.equal(legacy.rotate, -30);
  assert.equal(legacy.fontSize, 20);
  assert.equal(legacy.gap, 1);
  const adjusted = watermarkTileSvg(normalizeWatermark({ rotate: -45, fontSize: 30, gap: 1.4 }), "rgb(1,2,3)", 0.06);
  assert.match(adjusted, /width='1092' height='756'/, "the tile grows with the spacing multiplier");
  assert.ok(adjusted.includes("font-size='30'") && adjusted.includes("rotate(-45 182 126)"));
  // 本机预览与发布用的是同一个函数：亮色、暗色各给出一个背景图地址，暗色深 0.01。
  const light = watermarkTileUrl({ line1: "预览", opacity: 0.1 }, "light");
  const dark = watermarkTileUrl({ line1: "预览", opacity: 0.1 }, "dark");
  assert.match(light, /^url\("data:image\/svg\+xml,/);
  assert.match(light, /fill-opacity%3D'0\.1'/);
  assert.match(dark, /fill-opacity%3D'0\.11'/);
  assert.ok(light.includes(encodeURIComponent("预览")));
  assert.equal(watermarkOverrideCss({ line1: "测试站", opacity: 0.12 }), [
    `:root:root{--watermark-image:${watermarkTileUrl({ line1: "测试站", opacity: 0.12 }, "light")}}`,
    `:root:root[data-theme="dark"]{--watermark-image:${watermarkTileUrl({ line1: "测试站", opacity: 0.12 }, "dark")}}`,
  ].join("\n"));
});

test("watermark routes are registered with permissions, a data path and startup initialization", () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["GET /admin-api/watermark"], "content.read");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/watermark"], "content.edit");
  assert.ok(runtimeDataPathMap().watermark.endsWith("watermark.json"));
  const server = read("../server/admin-server.mjs");
  assert.match(server, /\[watermarkPath, defaultWatermark\],/, "the settings file is created with defaults on first start");
  assert.match(server, /req\.method === "GET" && url\.pathname === "\/admin-api\/watermark"[\s\S]{0,300}requirePermission\(req, account, "content\.read", res\)[\s\S]{0,120}readPublishedContent\(watermarkPath, normalizeWatermark\)/);
  assert.match(server, /req\.method === "POST" && url\.pathname === "\/admin-api\/watermark"[\s\S]{0,300}requirePermission\(req, account, "content\.edit", res\)[\s\S]{0,260}publishContent\(watermarkPath, body\.data \|\| \{\}, body\.expectedRevision, normalizeWatermark\)/);
});

test("the layout renders the watermark layer only when enabled and injects the override style in the head", () => {
  const layout = read("../src/layouts/Layout.astro");
  assert.match(layout, /normalizeWatermark\(readOptionalBuildData\("watermark\.json"\)\)/);
  assert.match(layout, /\{watermarkStyle && <style is:inline set:html=\{watermarkStyle\} \/>\}/);
  assert.match(layout, /\{watermark\.enabled && <div class="site-watermark" aria-hidden="true"><\/div>\}/);
  const runtimeData = read("../src/lib/runtime-data.ts");
  assert.match(runtimeData, /if \(!fs\.existsSync\(resolveDataPath\(filename\)\)\) return undefined;/, "a never-saved settings file must not fail the build");
});

test("the admin page exposes the watermark panel behind the content.edit permission", () => {
  const source = read("../src/pages/admin.astro");
  assert.match(source, /<div id="watermark-admin-panel" hidden>/);
  assert.match(source, /id="save-watermark"/);
  assert.match(source, /id="reload-watermark"/);
  assert.match(source, /id="watermark-admin-status"/);
  assert.match(source, /\["watermark", "站点水印"\]/, "navigation entry");
  assert.match(source, /watermark: "content\.edit",/, "tab permission");
  assert.match(source, /watermarkAdminPanel\.hidden = tab !== "watermark";/);
  assert.match(source, /body: JSON\.stringify\(\{ data: watermarkState, expectedRevision: contentRevisions\.get\("watermark"\) \}\)/, "saving uses the revision CAS like the other content settings");
  // 2026-12-05：旋转角度、字号、疏密，以及只作用在本机页面上的预览。
  assert.match(source, /id="preview-watermark"/);
  assert.match(source, /id="clear-watermark-preview"/);
  assert.match(source, /field\("旋转角度（-60 到 60，默认 -30）", current\.rotate/, "rotation field");
  assert.match(source, /field\("字号（10 到 48，默认 20）", current\.fontSize/, "font size field");
  assert.match(source, /selectField\("疏密", String\(gap\)/, "spacing field");
  // 预览只改本机页面根元素上的 --watermark-image，不保存、不发请求。
  assert.match(source, /import \{ normalizeWatermark, watermarkTileUrl \} from "..\/..\/server\/watermark-settings\.mjs";/);
  assert.match(source, /document\.documentElement\.style\.setProperty\("--watermark-image", /);
  // 预览开着时，接着改哪一项都即时更新：面板里 8 个输入的回调都经由 live()，没有绕开它的。
  const render = source.match(/\n {4}function renderWatermarkAdmin\(\) \{[\s\S]*?\n {4}\}\n/);
  assert.ok(render, "renderWatermarkAdmin is present");
  assert.equal((render[0].match(/\blive\(\(/g) || []).length, 8, "every input updates the preview while it is on");
  assert.doesNotMatch(render[0], /\n {8}(?:checkboxField|field|selectField)\("[^"]*", [^\n]*, \(/, "an input whose callback skips live()");
  // 超出范围的参数按默认值预览：状态栏要点名说出来，否则看起来像预览没反应。
  assert.match(source, /function watermarkPreviewNote\(\) \{/);
  assert.match(source, /超出范围，预览和保存后都按默认值处理。/);
});
