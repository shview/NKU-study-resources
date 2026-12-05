import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CAMPUS_MAP_2D_URL,
  CAMPUS_MAP_CREDITS_MAX,
  CAMPUS_MAP_EYEBROW_MAX,
  CAMPUS_MAP_INTRO_MAX,
  CAMPUS_MAP_INTRO_URL,
  CAMPUS_MAP_LABEL_MAX,
  CAMPUS_MAP_TITLE_MAX,
  CAMPUS_MAP_URL,
  defaultCampusMapPage,
  normalizeCampusMapPage,
} from "../server/campus-map-page-model.mjs";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { CONTENT_IMAGE_OWNERS } from "../server/content-images.mjs";
import { DATA_FILE_PAGES } from "../server/indexnow-notify.mjs";
import { runtimeDataPathMap } from "../server/runtime-config.mjs";

// 校园地图介绍页（/map/）：访客先看介绍再点按钮进入地图本体（/campus-map/）。
// 介绍文字由后台「校园地图」管理，保存后随站点重建发布；这里守着模型、路由、导航、介绍页与后台面板之间的接线。
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the map addresses are fixed because the mini program loads the same page", () => {
  assert.equal(CAMPUS_MAP_INTRO_URL, "/map/");
  assert.equal(CAMPUS_MAP_URL, "/campus-map/");
  assert.equal(CAMPUS_MAP_2D_URL, "/campus-map/?mode=2d");
});

test("the factory introduction is ready to publish, credits the modeller and survives normalisation", () => {
  const factory = defaultCampusMapPage();
  // 空字段是合法的保存结果（比如把致谢清空），所以归一化不替作者补默认文案；
  // 「从未保存过」由构建期 helper 兜底成出厂默认（见 campus-map-page.ts 的用例）。
  assert.deepEqual(normalizeCampusMapPage(factory), factory, "normalising the factory document changes nothing");
  assert.deepEqual(normalizeCampusMapPage({ ...factory, title: "  校园地图  ", enabled: "yes" }), { ...factory, enabled: true });
  assert.equal(factory.enabled, true);
  assert.equal(factory.title, "校园地图");
  assert.match(factory.eyebrow, /津南校区/);
  assert.match(factory.intro, /津南校区/);
  assert.match(factory.intro, /八里台校区/, "the scope limit is stated up front");
  assert.match(factory.credits, /王绅右/);
  assert.equal(factory.primaryLabel, "进入 3D 地图");
  assert.equal(factory.secondaryLabel, "打开 2D 地图");
  assert.equal(factory.updated, null);
});

test("saved content is normalised, missing fields fall back and oversized fields are rejected whole", () => {
  const page = normalizeCampusMapPage({ enabled: false, title: "  校园导览  ", secondaryLabel: "   ", updated: "2026-12-03T00:00:00.000Z" });
  assert.equal(page.enabled, false, "only an explicit boolean closes the entrance");
  assert.equal(page.title, "校园导览");
  assert.equal(page.eyebrow, "");
  assert.equal(page.intro, "");
  assert.equal(page.credits, "");
  assert.equal(page.primaryLabel, "进入地图", "the primary button never ends up blank");
  assert.equal(page.secondaryLabel, "", "blank means no secondary button");
  assert.equal(page.updated, "2026-12-03T00:00:00.000Z");
  assert.equal(normalizeCampusMapPage({ enabled: "no" }).enabled, true);
  assert.equal(normalizeCampusMapPage({ updated: 12 }).updated, null, "the save time is a string or nothing");
  assert.equal(normalizeCampusMapPage(null).enabled, true);
  for (const [field, max, label] of [
    ["title", CAMPUS_MAP_TITLE_MAX, "标题"],
    ["eyebrow", CAMPUS_MAP_EYEBROW_MAX, "标题上方的小字"],
    ["intro", CAMPUS_MAP_INTRO_MAX, "介绍正文"],
    ["credits", CAMPUS_MAP_CREDITS_MAX, "致谢"],
    ["primaryLabel", CAMPUS_MAP_LABEL_MAX, "主按钮文字"],
    ["secondaryLabel", CAMPUS_MAP_LABEL_MAX, "次按钮文字"],
  ]) {
    assert.doesNotThrow(() => normalizeCampusMapPage({ [field]: "字".repeat(max) }), `${field} accepts the limit`);
    assert.throws(
      () => normalizeCampusMapPage({ [field]: "字".repeat(max + 1) }),
      (error) => error.statusCode === 400 && error.message.includes(label),
      `${field} over the limit is refused as a whole`,
    );
  }
});

test("campus map routes are registered with permissions, a data path and startup initialization", () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["GET /admin-api/campus-map-page"], "content.read");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/campus-map-page"], "content.edit");
  assert.ok(runtimeDataPathMap().campusMapPage.endsWith("campus-map-page.json"));
  assert.ok(CONTENT_IMAGE_OWNERS.includes("campus-map-page"), "illustrations in the introduction use the shared content-image owner");
  const server = read("../server/admin-server.mjs");
  assert.match(server, /\[campusMapPagePath, defaultCampusMapPage\],/, "the content file is created on first start");
  assert.match(server, /req\.method === "GET" && url\.pathname === "\/admin-api\/campus-map-page"[\s\S]{0,300}requirePermission\(req, account, "content\.read", res\)[\s\S]{0,160}readPublishedContent\(campusMapPagePath, normalizeCampusMapPage\)/);
  assert.match(server, /req\.method === "POST" && url\.pathname === "\/admin-api\/campus-map-page"[\s\S]{0,300}requirePermission\(req, account, "content\.edit", res\)[\s\S]{0,260}publishContent\(campusMapPagePath, data, body\.expectedRevision, normalizeCampusMapPage\)/);
  assert.match(server, /const data = \{ \.\.\.\(body\.data \|\| \{\}\), updated: new Date\(\)\.toISOString\(\) \};/, "the server stamps the save time itself");
  assert.match(server, /"\/courses", "\/map", "\/guides", "\/announcements", "\/donate", "\/privacy"\]\)/, "the introduction page is a fixed page for visit statistics");
  assert.deepEqual(DATA_FILE_PAGES["campus-map-page.json"], ["/map/"], "publishing the introduction notifies search engines about /map/");
});

test("the sidebar links to the introduction page only while the entrance is open", () => {
  const layout = read("../src/layouts/Layout.astro");
  assert.match(layout, /const campusMapPage = campusMapPageAtBuild\(\);/);
  assert.match(layout, /\.\.\.\(campusMapPage\.enabled \? \[\{ href: CAMPUS_MAP_INTRO_URL, label: "校园地图", icon: "map" \}\] : \[\]\),/);
  assert.doesNotMatch(layout, /\{ href: CAMPUS_MAP_URL/, "the sidebar leads to the introduction, never straight into the map");
  assert.match(
    read("../src/lib/campus-map-page.ts"),
    /normalizeCampusMapPage\(readOptionalBuildData\("campus-map-page\.json"\) \?\? defaultCampusMapPage\(\)\)/,
    "a site that never saved the page still builds with the default",
  );
});

test("the introduction page shows the text first and only then the buttons into the map", () => {
  const page = read("../src/pages/map/index.astro");
  assert.match(page, /const page = campusMapPageAtBuild\(\);/);
  const body = page.indexOf(`set:html={markdownToHtml(page.intro)}`);
  assert.ok(body >= 0, "the introduction is rendered Markdown, not raw source");
  assert.ok(body < page.indexOf(`<div class="map-entry">`), "text comes before the buttons");
  assert.match(page, /\{page\.enabled \? \([\s\S]*?<a class="button" href=\{CAMPUS_MAP_URL\}>\{page\.primaryLabel\}<\/a>\s*\{page\.secondaryLabel && <a class="button secondary" href=\{CAMPUS_MAP_2D_URL\}>\{page\.secondaryLabel\}<\/a>\}/);
  assert.match(page, /校园地图暂未开放，敬请期待。/, "a closed entrance explains itself instead of offering the buttons");
  assert.match(page, /\{page\.credits && <p class="map-credits">\{page\.credits\}<\/p>\}/, "the credit is plain text, not HTML");
  assert.match(page, /底图数据 © OpenStreetMap contributors，按 ODbL 协议使用。/, "the map data licence is stated on the page that links to it");
  assert.match(page, /不用于精确导航或测距/);
  assert.doesNotMatch(page, /<iframe|<script|\/campus-map\/assets\//, "nothing of the map itself is loaded on the introduction page");
  assert.match(page, /markdownToPlainText\(page\.intro\)\.slice\(0, 100\)/, "the page description comes from the introduction text");
});

test("the sitemap lists the introduction page only while the entrance is open", () => {
  const sitemap = read("../src/pages/sitemap.xml.ts");
  assert.match(sitemap, /\.\.\.\(campusMapPage\.enabled \? \[\[CAMPUS_MAP_INTRO_URL, ""\] as \[string, string\]\] : \[\]\),/);
});

test("the admin page manages the introduction behind content.edit and publishes through the shared revision check", () => {
  const source = read("../src/pages/admin.astro");
  assert.match(source, /<div id="campus-map-page-admin-panel" hidden>/);
  for (const id of ["save-campus-map-page", "reload-campus-map-page", "campus-map-page-admin-status", "campus-map-page-admin-editor"]) {
    assert.ok(source.includes(`id="${id}"`), id);
  }
  assert.match(source, /data-owner="campus-map-page"/, "the image cleanup button belongs to this page's images");
  assert.match(source, /\["campus-map", "校园地图"\]/, "navigation entry");
  assert.match(source, /"campus-map": "content\.edit",/, "tab permission");
  assert.match(source, /campusMapPageAdminPanel\.hidden = tab !== "campus-map";/);
  assert.match(source, /"campus-map": campusMapPageAdminPanel,/, "tab switch re-mounts the Markdown editor");
  assert.match(source, /if \(tab === "campus-map" && !campusMapPageState\) \{/, "the panel loads on first visit");
  assert.match(source, /async function loadCampusMapPageAdmin\(\) \{\s*const data = await api\("\/campus-map-page"\);\s*campusMapPageState = data\.data;\s*contentRevisions\.set\("campus-map-page", data\.revision\);/);
  assert.match(source, /\{ height: 360, owner: "campus-map-page" \}\)/, "illustrations are uploaded under this page's owner");
  assert.match(source, /checkboxField\("开放入口[^"]*", current\.enabled, \(value\) => \{\s*current\.enabled = value;/);
  for (const name of ["title", "eyebrow", "intro", "credits", "primaryLabel", "secondaryLabel"]) {
    assert.match(source, new RegExp(`current\\.${name} = value;`), `${name} is editable`);
  }
  assert.match(source, /body: JSON\.stringify\(\{ data: campusMapPageState, expectedRevision: contentRevisions\.get\("campus-map-page"\) \}\)/, "saving uses the revision CAS like the other content settings");
  assert.match(source, /\["POST \/admin-api\/campus-map-page", "发布校园地图介绍页"\],/, "audit label");
  assert.match(source, /"\/campus-map-page": AdminTypes\.ContentResponse<AdminTypes\.CampusMapPageDocument>;/);
  assert.match(source, /if \(key === "\/map"\) return "校园地图介绍页";/, "visit statistics name the page");
});
