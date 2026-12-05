import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ANNOUNCEMENT_ITEMS_MAX,
  ANNOUNCEMENT_POPUP_DAYS,
  ANNOUNCEMENT_TAGS_MAX,
  ANNOUNCEMENT_TAG_SUGGESTIONS,
  createAnnouncementId,
  defaultAnnouncements,
  normalizeAnnouncement,
  normalizeAnnouncements,
  popupAnnouncement,
  publishedAnnouncements,
  shouldShowAnnouncementPopup,
} from "../server/announcements-model.mjs";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { runtimeDataPathMap } from "../server/runtime-config.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-12-01T08:00:00.000Z");

function announcement(index, overrides = {}) {
  return {
    id: createAnnouncementId(T0 + index, () => 0.5),
    title: `公告 ${index}`,
    content: `第 ${index} 条的正文`,
    tags: [],
    publishedAt: new Date(T0 + index * 1000).toISOString(),
    ...overrides,
  };
}

test("announcement ids are valid anchors, unique per call and safe as storage keys", () => {
  assert.match(createAnnouncementId(), /^a-[a-z0-9]{6,40}$/);
  const ids = new Set(Array.from({ length: 2000 }, () => createAnnouncementId()));
  assert.equal(ids.size, 2000);
  assert.notEqual(createAnnouncementId(T0, () => 0.1), createAnnouncementId(T0, () => 0.9), "same millisecond, different randomness");
  assert.deepEqual(ANNOUNCEMENT_TAG_SUGGESTIONS, ["公告", "更新日志", "活动"]);
});

test("a never-saved announcement file is an empty list", () => {
  assert.deepEqual(defaultAnnouncements(), { version: 1, items: [] });
  for (const data of [undefined, null, [], {}, { items: "nope" }]) {
    assert.deepEqual(normalizeAnnouncements(data), { version: 1, items: [] });
    assert.equal(popupAnnouncement(data), null);
  }
});

test("announcements are normalized: trimmed, tagged, dated and newest first", () => {
  const normalized = normalizeAnnouncements({ version: 1, items: [
    announcement(1, { title: "  更新日志  ", tags: ["#公告", "更新日志", "公告", " 公告 "], popup: true }),
    announcement(3, { published: false }),
    announcement(2, { publishedAt: "2026-12-01T16:00:02+08:00" }),
  ] });
  assert.deepEqual(normalized.items.map((item) => item.id), [announcement(3).id, announcement(2).id, announcement(1).id]);
  const [newest, middle, oldest] = normalized.items;
  assert.deepEqual(newest, { ...announcement(3), published: false, popup: false }, "unpublished stays in the list for the admin");
  assert.equal(middle.publishedAt, "2026-12-01T08:00:02.000Z", "offset timestamps are stored as UTC ISO");
  assert.equal(oldest.title, "更新日志");
  assert.deepEqual(oldest.tags, ["公告", "更新日志"], "# prefix and spaces are stripped, duplicates removed");
  assert.equal(oldest.popup, true, "only an explicit true marks a popup");
  assert.deepEqual(normalizeAnnouncement(announcement(0, { tags: "活动，更新日志" })).tags, ["活动", "更新日志"], "comma-separated tags are accepted");
  assert.deepEqual(normalizeAnnouncement(announcement(0, { tags: ["x".repeat(40)] })).tags, ["x".repeat(20)], "tags are cut to 20 characters");
  // 发布时间相同时按 id 稳定排序，不会因为输入顺序而抖动。
  const tie = normalizeAnnouncements({ items: [announcement(0, { id: "a-zzzzzz" }), announcement(0, { id: "a-aaaaaa" })] });
  assert.deepEqual(tie.items.map((item) => item.id), ["a-zzzzzz", "a-aaaaaa"]);
});

test("invalid announcements reject the whole save with a 400 and nothing is silently dropped", () => {
  const reject = (items, message) => {
    assert.throws(() => normalizeAnnouncements({ items }), (error) => error.statusCode === 400 && error.message.includes(message));
  };
  reject([announcement(0, { id: "" })], "第 1 条公告缺少有效的 id");
  reject([announcement(0, { id: "a-UPPER" })], "缺少有效的 id");
  reject([announcement(0, { id: "<script>alert(1)</script>" })], "缺少有效的 id");
  reject([announcement(0, { title: "   " })], "还没有标题");
  reject([announcement(0, { title: "标".repeat(121) })], "标题超过 120 字");
  reject([announcement(0, { content: "" })], "还没有正文");
  reject([announcement(0, { content: "正".repeat(4001) })], "正文超过 4000 字");
  reject([announcement(0, { tags: ["a", "b", "c", "d", "e", "f"] })], "标签最多 5 个");
  reject([announcement(0, { publishedAt: "昨天" })], "发布时间无效");
  reject([announcement(0), announcement(1, { id: announcement(0).id })], "id 与前面的公告重复");
  reject(Array.from({ length: ANNOUNCEMENT_ITEMS_MAX + 1 }, (_, index) => announcement(index)), "公告最多保留 200 条");
  reject([null, "text"], "第 1 条公告");
  // 边界值本身合法。
  assert.equal(normalizeAnnouncement(announcement(0, { title: "标".repeat(120), content: "正".repeat(4000) })).title.length, 120);
  assert.equal(normalizeAnnouncements({ items: Array.from({ length: ANNOUNCEMENT_ITEMS_MAX }, (_, index) => announcement(index)) }).items.length, ANNOUNCEMENT_ITEMS_MAX);
  assert.equal(ANNOUNCEMENT_TAGS_MAX, 5);
});

test("only published announcements reach the announcements page", () => {
  const data = { items: [announcement(1, { published: false }), announcement(0), announcement(2, { published: false })] };
  assert.deepEqual(publishedAnnouncements(data).map((item) => item.id), [announcement(0).id]);
});

test("the popup is the newest published popup announcement and expires 30 days after publication", () => {
  assert.equal(ANNOUNCEMENT_POPUP_DAYS, 30);
  const data = { items: [
    announcement(3, { published: false, popup: true }),
    announcement(2, { popup: true }),
    announcement(1),
    announcement(0, { popup: true }),
  ] };
  const popup = popupAnnouncement(data);
  assert.equal(popup.id, announcement(2).id, "a newer draft never wins over the published list");
  assert.equal(popup.popupExpiresAt, Date.parse(announcement(2).publishedAt) + 30 * DAY);
  assert.equal(popupAnnouncement({ items: [announcement(1), announcement(0)] }), null, "no popup flag, no popup");
  // 把弹出公告改成草稿后，轮到更早的那条弹出。
  data.items[1].published = false;
  assert.equal(popupAnnouncement(data).id, announcement(0).id);
});

test("a dismissed announcement stays quiet until a new popup announcement is published", () => {
  const popup = popupAnnouncement({ items: [announcement(0, { popup: true })] });
  const fresh = { dismissedId: null, closedId: null, now: T0 + 1000 };
  assert.equal(shouldShowAnnouncementPopup(popup, fresh), true);
  assert.equal(shouldShowAnnouncementPopup(popup, { ...fresh, dismissedId: popup.id }), false, "不再弹出");
  assert.equal(shouldShowAnnouncementPopup(popup, { ...fresh, closedId: popup.id }), false, "本次浏览已经关掉");
  assert.equal(shouldShowAnnouncementPopup(popup, { ...fresh, now: popup.popupExpiresAt }), false, "发布满 30 天后不再弹");
  assert.equal(shouldShowAnnouncementPopup(popup, { ...fresh, now: popup.popupExpiresAt - 1 }), true);
  const next = popupAnnouncement({ items: [announcement(1, { popup: true }), announcement(0, { popup: true })] });
  assert.equal(shouldShowAnnouncementPopup(next, { ...fresh, dismissedId: popup.id, closedId: popup.id }), true, "a new announcement pops up again for visitors who dismissed the old one");
  assert.equal(shouldShowAnnouncementPopup(null, fresh), false);
  assert.equal(shouldShowAnnouncementPopup(undefined, fresh), false);
});

test("announcement routes are registered with permissions, a data path and startup initialization", () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["GET /admin-api/announcements"], "content.read");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/announcements"], "content.edit");
  assert.ok(runtimeDataPathMap().announcements.endsWith("announcements.json"));
  const server = read("../server/admin-server.mjs");
  assert.match(server, /\[announcementsPath, defaultAnnouncements\],/, "the list file is created on first start");
  assert.match(server, /req\.method === "GET" && url\.pathname === "\/admin-api\/announcements"[\s\S]{0,300}requirePermission\(req, account, "content\.read", res\)[\s\S]{0,120}readPublishedContent\(announcementsPath, normalizeAnnouncements\)/);
  assert.match(server, /req\.method === "POST" && url\.pathname === "\/admin-api\/announcements"[\s\S]{0,300}requirePermission\(req, account, "content\.edit", res\)[\s\S]{0,260}publishContent\(announcementsPath, body\.data \|\| \{\}, body\.expectedRevision, normalizeAnnouncements(?:, \{[^)]*rejectDataUri[^)]*\})?\)/);
});

test("the layout embeds the popup payload for visitors only and links to the announcements page", () => {
  const layout = read("../src/layouts/Layout.astro");
  assert.match(layout, /announcementPopupEnabled \? popupAnnouncement\(normalizeAnnouncements\(readOptionalBuildData\("announcements\.json"\)\)\) : null/);
  assert.match(layout, /html: markdownToHtml\(announcementPopup\.content\)/, "the popup body is rendered Markdown, not raw source");
  assert.match(layout, /announcementPopupPayload && \(\s*<script type="application\/json" id="site-popup-announcement" set:html=\{JSON\.stringify\(announcementPopupPayload\)\.replaceAll\("<", "\\\\u003c"\)\} \/>/);
  assert.match(layout, /import \{ shouldShowAnnouncementPopup \} from "\.\.\/\.\.\/server\/announcements-model\.mjs";/);
  assert.match(layout, /const DISMISSED = "nkustudy-announcement-dismissed";/);
  assert.match(layout, /const CLOSED = "nkustudy-announcement-closed";/);
  assert.match(layout, /if \(dismiss\) write\(localStorage, DISMISSED, popup\.id\);\s*else write\(sessionStorage, CLOSED, popup\.id\);/, "不再弹出 is remembered on the device, a plain close only for this session");
  assert.match(layout, /\(dialog\.querySelector\("h2"\) as HTMLElement\)\.textContent = popup\.title;/);
  assert.match(layout, /announcement-popup-body"\) as HTMLElement\)\.innerHTML = popup\.html;/);
  assert.match(layout, /\{ href: "\/announcements\/", label: "公告", icon: "megaphone" \},/);
});

test("the announcements page lists published announcements with tag filtering and is in the sitemap", () => {
  const page = read("../src/pages/announcements/index.astro");
  assert.match(page, /const announcements = normalizeAnnouncements\(readOptionalBuildData\("announcements\.json"\)\);/);
  assert.match(page, /const items = publishedAnnouncements\(announcements\);/, "drafts never reach the public page");
  assert.match(page, /<Layout title="公告" eyebrow="Announcements"/);
  assert.match(page, /data-tags=\{item\.tags\.join\("\|"\)\}/);
  assert.match(page, /set:html=\{markdownToHtml\(item\.content\)\}/);
  assert.match(page, /<time class="announcement-item-date" datetime=\{item\.publishedAt\}>/);
  assert.match(page, /暂时没有公告。/);
  assert.match(page, /button\.dataset\.active = \(button\.dataset\.tag \|\| ""\) === tag \? "true" : "false";/);
  assert.match(page, /new URLSearchParams\(location\.search\)\.get\("tag"\)/);
  assert.match(read("../src/pages/sitemap.xml.ts"), /\["\/announcements\/", ""\],/);
});

test("the admin page manages announcements behind the content.edit permission without popping them up", () => {
  const source = read("../src/pages/admin.astro");
  assert.match(source, /<Layout title="内容管理" eyebrow="Admin" noindex announcementPopup=\{false\}>/, "the admin never sees the visitor popup");
  assert.match(source, /<div id="announcements-admin-panel" hidden>/);
  for (const id of ["new-announcement", "save-announcements", "reload-announcements", "announcements-admin-status", "announcement-editor", "announcement-list"]) {
    assert.ok(source.includes(`id="${id}"`), id);
  }
  assert.match(source, /\["announcements", "公告管理"\]/, "navigation entry");
  assert.match(source, /announcements: "content\.edit",/, "tab permission");
  assert.match(source, /announcementsAdminPanel\.hidden = tab !== "announcements";/);
  assert.match(source, /announcements: announcementsAdminPanel,/, "tab switch re-mounts the Markdown editor");
  assert.match(source, /body: JSON\.stringify\(\{ data: announcementsState, expectedRevision: contentRevisions\.get\("announcements"\) \}\)/, "saving uses the revision CAS like the other content settings");
  assert.match(source, /createAnnouncementId, normalizeAnnouncement, parseAnnouncementTags,\s*\} from "\.\.\/\.\.\/server\/announcements-model\.mjs";/, "the editor validates with the same model as the server");
  assert.match(source, /const normalized = normalizeAnnouncement\(draft\);/, "nothing reaches the list unvalidated");
  assert.match(source, /if \(!window\.confirm\(`删除公告「\$\{item\.title\}」？/, "deleting asks first");
  assert.match(source, /escapeHtml\(item\.title\)/, "titles are escaped in the list");
  assert.match(source, /announcementsAdminEditor\.scrollIntoView\(\{ behavior: "smooth", block: "start" \}\);/, "新建/编辑后把编辑区滚到眼前");
  assert.match(source, /if \(announcementEditing !== null\) \{\s*throw new Error\("还有一条公告没点「完成」，先完成或取消再保存。"\);/, "a half-finished draft is never published by accident");
});
