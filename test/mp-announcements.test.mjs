import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MP_ANNOUNCEMENT_CONTENT_MAX,
  MP_ANNOUNCEMENT_DATA_URI_CODE,
  MP_ANNOUNCEMENT_ITEMS_MAX,
  MP_ANNOUNCEMENT_POPUP_DAYS,
  MP_ANNOUNCEMENT_TITLE_MAX,
  defaultMpAnnouncements,
  mpPopupAnnouncement,
  normalizeMpAnnouncement,
  normalizeMpAnnouncements,
  publicMpAnnouncements,
  publishedMpAnnouncements,
} from "../server/mp-announcements-model.mjs";
import { containsDataUri } from "../server/data-uri.mjs";
import { createAnnouncementId } from "../server/announcements-model.mjs";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { runtimeDataPathMap } from "../server/runtime-config.mjs";
import { PublicApiService } from "../server/public-api-service.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-12-01T08:00:00.000Z");

function item(index, overrides = {}) {
  return {
    id: createAnnouncementId(T0 + index, () => 0.5),
    title: `小程序公告 ${index}`,
    content: `第 ${index} 条小程序公告正文`,
    published: true,
    popup: false,
    publishedAt: new Date(T0 + index * 1000).toISOString(),
    ...overrides,
  };
}

test("mp announcement normalization keeps the whitelist shape and rejects bad input", () => {
  const source = item(1, { extra: "dropped" });
  const normalized = normalizeMpAnnouncement(source, 0);
  assert.deepEqual(Object.keys(normalized).sort(), ["content", "id", "popup", "published", "publishedAt", "title"]);
  assert.equal(normalized.published, true, "published 缺省为 true");
  assert.equal(normalized.popup, false);
  assert.throws(() => normalizeMpAnnouncement({ ...source, id: "x" }), /id/);
  assert.throws(() => normalizeMpAnnouncement({ ...source, title: "  " }), /标题/);
  assert.throws(() => normalizeMpAnnouncement({ ...source, content: "" }), /正文/);
  assert.throws(() => normalizeMpAnnouncement({ ...source, title: "x".repeat(MP_ANNOUNCEMENT_TITLE_MAX + 1) }), /标题超过/);
  assert.throws(() => normalizeMpAnnouncement({ ...source, content: "x".repeat(MP_ANNOUNCEMENT_CONTENT_MAX + 1) }), /正文超过/);
  assert.throws(() => normalizeMpAnnouncement({ ...source, publishedAt: "not-a-date" }), /发布时间/);
  assert.throws(() => normalizeMpAnnouncements({ items: Array.from({ length: MP_ANNOUNCEMENT_ITEMS_MAX + 1 }, (_, i) => item(i)) }), /最多保留/);
  const duplicate = item(1);
  assert.throws(() => normalizeMpAnnouncements({ items: [duplicate, { ...duplicate }] }), /重复/);
});

test("mp announcements reject embedded base64 instead of migrating it", () => {
  let error = null;
  try {
    normalizeMpAnnouncement(item(1, { content: "看图 ![x](data:image/png;base64,iVBORw0KGgo=)" }));
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error, "内嵌 base64 应被拒绝");
  assert.equal(error.statusCode, 400);
  assert.equal(error.code, MP_ANNOUNCEMENT_DATA_URI_CODE);
  assert.throws(() => normalizeMpAnnouncement(item(1, { title: "data:image/gif;base64,R0lGOD" })), /base64/);
  // Markdown 渲染前会解码数字实体、浏览器读 URL 时忽略换行，这些绕过写法也要拦住。
  assert.equal(containsDataUri("&#100;ata:image/png;base64,AAA"), true);
  assert.equal(containsDataUri("data:image/png;\nbase64,AAA"), true);
  assert.equal(containsDataUri("data: 123 是普通文字"), false, "data: 后跟空格不是 URI");
  assert.equal(containsDataUri("见 https://resources.nkustudy.top/content/mp-announcements/x.png"), false);
});

test("mp popup follows the website rule: latest published popup item within 30 days", () => {
  const fresh = item(1, { popup: true });
  const older = item(0, { popup: true });
  assert.equal(mpPopupAnnouncement({ items: [fresh, older] }, { now: T0 + 2000 })?.id, fresh.id);
  const expired = item(1, { popup: true, publishedAt: new Date(T0 - MP_ANNOUNCEMENT_POPUP_DAYS * DAY).toISOString() });
  assert.equal(mpPopupAnnouncement({ items: [expired] }, { now: T0 }), null, "发布满 30 天不再弹");
  assert.equal(mpPopupAnnouncement({ items: [item(1, { popup: true, published: false })] }, { now: T0 }), null, "草稿不弹");
  assert.equal(mpPopupAnnouncement(defaultMpAnnouncements(), { now: T0 }), null);
});

test("the public projection only exposes published items, newest first, with a single popup flag", () => {
  const draft = item(0, { published: false });
  const popup = item(2, { popup: true });
  const plain = item(1);
  const items = publicMpAnnouncements({ items: [draft, popup, plain] }, { now: T0 + 3000 });
  assert.deepEqual(items.map((entry) => entry.id), [popup.id, plain.id], "草稿不公开、新的在前");
  assert.deepEqual(items.map((entry) => entry.popup), [true, false], "popup 只标在应弹出的那一条");
  assert.deepEqual(Object.keys(items[0]).sort(), ["content", "id", "popup", "publishedAt", "title"]);
  assert.deepEqual(publishedMpAnnouncements({ items: [draft] }), []);
});

test("the public service hashes the projection into a stable revision", () => {
  const store = { items: [item(1, { popup: true })] };
  const service = new PublicApiService({
    readManifest: () => ({ courses: [], teachers: [] }),
    readReviews: () => ({ items: [] }),
    readHome: () => ({ announcement: "" }),
    reviewSubmissionService: {},
    readMpAnnouncements: () => store,
  });
  const first = service.mpAnnouncements({ now: T0 + 1000 });
  const second = service.mpAnnouncements({ now: T0 + 2000 });
  assert.equal(first.revision, second.revision, "内容不变则 revision 不变");
  assert.match(first.revision, /^[A-Za-z0-9_-]{24}$/);
  store.items[0].title = "改了标题";
  assert.notEqual(service.mpAnnouncements({ now: T0 + 3000 }).revision, first.revision, "内容变了 revision 跟着变");
  const without = new PublicApiService({
    readManifest: () => ({ courses: [], teachers: [] }),
    readReviews: () => ({ items: [] }),
    readHome: () => ({ announcement: "" }),
    reviewSubmissionService: {},
  });
  assert.deepEqual(without.mpAnnouncements(), { revision: emptyRevision(), items: [] }, "没注入读取函数时返回空列表");
});

// 与服务端同一种写法：items 的 JSON 做 SHA-256，取 base64url 前 24 位。
function emptyRevision() {
  return createHash("sha256").update(JSON.stringify([]), "utf8").digest("base64url").slice(0, 24);
}

test("mp announcement routes are registered with permissions, a data path and startup initialization", () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["GET /admin-api/mp-announcements"], "content.read");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/mp-announcements"], "content.edit");
  assert.ok(runtimeDataPathMap().mpAnnouncements.endsWith("mp-announcements.json"));
  const server = read("../server/admin-server.mjs");
  assert.match(server, /\[mpAnnouncementsPath, defaultMpAnnouncements\],/, "the list file is created on first start");
  assert.match(server, /req\.method === "GET" && url\.pathname === "\/admin-api\/mp-announcements"[\s\S]{0,300}requirePermission\(req, account, "content\.read", res\)[\s\S]{0,160}readPublishedContent\(mpAnnouncementsPath, normalizeMpAnnouncements\)/);
  assert.match(server, /req\.method === "POST" && url\.pathname === "\/admin-api\/mp-announcements"[\s\S]{0,300}requirePermission\(req, account, "content\.edit", res\)[\s\S]{0,260}publishContent\(mpAnnouncementsPath, body\.data \|\| \{\}, body\.expectedRevision, normalizeMpAnnouncements, \{ build: false, migrateImages: false \}\)/, "保存只落盘、不迁移 base64");
  assert.match(server, /readMpAnnouncements: \(\) => jsonStore\.readSync\(mpAnnouncementsPath\)/, "公开接口读同一份数据");
  const router = read("../server/public-api-router.mjs");
  assert.match(router, /url\.pathname === "\/api\/v1\/mp\/announcements"\) data = service\.mpAnnouncements\(\)/);
});

test("both announcement editors upload images by URL and the site one rejects leftover base64", () => {
  const admin = read("../src/pages/admin.astro");
  assert.match(admin, /markdownField\("正文（支持 Markdown，可插图）", draft\.content, \(value\) => \{ draft\.content = value; \}, \{ height: 360, owner: "announcements" \}\)/);
  assert.match(admin, /markdownField\("正文（支持 Markdown，可插图）", draft\.content, \(value\) => \{ draft\.content = value; \}, \{ height: 360, owner: "mp-announcements" \}\)/);
  const images = read("../server/content-images.mjs");
  assert.match(images, /"announcements", "mp-announcements"/, "两个公告归属都在图片白名单里");
  const server = read("../server/admin-server.mjs");
  assert.match(server, /publishContent\(announcementsPath, body\.data \|\| \{\}, body\.expectedRevision, normalizeAnnouncements, \{ rejectDataUri: "ANNOUNCEMENT_DATA_URI" \}\)/, "网站公告迁移后仍残留 data: URI 就拒绝保存");
});

// 面板有了标记和函数还不够：导航入口、面板显隐、懒加载、按钮监听缺一样，后台就看不到或用不了这个模块。
test("the admin page wires the mini-program announcement panel end to end", () => {
  const admin = read("../src/pages/admin.astro");
  assert.match(admin, /<div id="mp-announcements-admin-panel" hidden>/);
  for (const id of ["new-mp-announcement", "save-mp-announcements", "reload-mp-announcements", "mp-announcements-admin-status", "mp-announcement-editor", "mp-announcement-list"]) {
    assert.ok(admin.includes(`id="${id}"`), id);
  }
  assert.match(admin, /<button class="button secondary clean-images" type="button" data-owner="mp-announcements">/, "清理未引用图片按归属扫描 mp-announcements.json");
  assert.match(admin, /\["mp-announcements", "小程序公告"\]/, "navigation entry");
  assert.match(admin, /"mp-announcements": NAV_ICON\(/, "navigation icon");
  assert.match(admin, /"mp-announcements": "content\.edit",/, "tab permission");
  assert.match(admin, /mpAnnouncementsAdminPanel\.hidden = tab !== "mp-announcements";/);
  assert.match(admin, /"mp-announcements": mpAnnouncementsAdminPanel,/, "tab switch re-mounts the Markdown editor");
  assert.match(admin, /if \(tab === "mp-announcements" && !mpAnnouncementsState\) \{\s*mpAnnouncementsAdminStatus\.textContent = "加载中\.\.\.";\s*try \{\s*await loadMpAnnouncementsAdmin\(\);/);
  assert.match(admin, /requireAdminElement\("#save-mp-announcements", HTMLButtonElement\)\.addEventListener\("click", async \(\) => \{\s*try \{\s*await saveMpAnnouncementsState\(\);/);
  assert.match(admin, /requireAdminElement\("#new-mp-announcement", HTMLButtonElement\)\.addEventListener\("click", \(\) => \{\s*mpAnnouncementEditing = -1;/);
  assert.match(admin, /requireAdminElement\("#reload-mp-announcements", HTMLButtonElement\)\.addEventListener\("click", async \(\) => \{\s*if \(mpAnnouncementsDirty && !window\.confirm/);
  assert.match(admin, /body: JSON\.stringify\(\{ data: mpAnnouncementsState, expectedRevision: contentRevisions\.get\("mp-announcements"\) \}\)/, "saving uses the revision CAS");
  assert.match(admin, /if \(mpAnnouncementEditing !== null\) \{\s*throw new Error\("还有一条小程序公告没点「完成」，先完成或取消再保存。"\);/);
  assert.match(admin, /\["GET \/admin-api\/mp-announcements", "读取小程序公告"\],\s*\["POST \/admin-api\/mp-announcements", "保存小程序公告"\],/, "审计动作名");
});
