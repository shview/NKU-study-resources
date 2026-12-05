import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { CONTENT_IMAGE_OWNERS, contentImagePrefix, extractContentImageKeys, extractDataUriImages, orphanContentImageKeys, replaceDataUriImages } from "../server/content-images.mjs";
import { containsDataUri } from "../server/data-uri.mjs";
import { runtimeDataPathMap } from "../server/runtime-config.mjs";
import { ADMIN_GUIDE_MAX_LENGTH, defaultAdminGuide, normalizeAdminGuide } from "../server/admin-guide-model.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the admin guide document keeps the Markdown as typed and is empty until an administrator saves something", () => {
  assert.deepEqual(defaultAdminGuide(), { content: "" });
  assert.deepEqual(normalizeAdminGuide(undefined), { content: "" });
  assert.deepEqual(normalizeAdminGuide([]), { content: "" });
  assert.deepEqual(normalizeAdminGuide({ content: "  # 标题\n正文\n" }), { content: "  # 标题\n正文\n" }, "whitespace matters in Markdown, so it is kept");
  assert.equal(normalizeAdminGuide({ content: 42 }).content, "42", "non-string content is stringified rather than crashing the page");
  assert.equal(normalizeAdminGuide({ content: "x".repeat(ADMIN_GUIDE_MAX_LENGTH + 10) }).content.length, ADMIN_GUIDE_MAX_LENGTH, "over-long content is cut to the limit");
  assert.deepEqual(Object.keys(normalizeAdminGuide({ content: "a", extra: 1 })), ["content"], "no other field is stored");
});

test("reading the guide needs a session only, saving needs content.edit, and its images belong to admin-guide", () => {
  // 「使用说明」页签对全部管理员可见，读取接口同样只要求登录；改写才需要内容编辑权限。
  assert.equal(ADMIN_ROUTE_PERMISSIONS["GET /admin-api/admin-guide"], "__auth__");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/admin-guide"], "content.edit");
  assert.ok(runtimeDataPathMap().adminGuide.endsWith("admin-guide.json"), "the guide is runtime data, so backups include it");
  assert.ok(CONTENT_IMAGE_OWNERS.includes("admin-guide"), "the editor can upload images for the guide");
  const server = read("../server/admin-server.mjs");
  assert.match(server, /adminGuide: adminGuidePath,/);
  // 从没保存过时文件不存在：启动时按默认值创建，读取接口才不会报错（2026-12-05 实机核对发现）。
  assert.match(server, /\[adminGuidePath, defaultAdminGuide\],/, "the guide file is created with the default content when the server starts");
  assert.match(server, /req\.method === "GET" && url\.pathname === "\/admin-api\/admin-guide"[\s\S]{0,200}readPublishedContent\(adminGuidePath, normalizeAdminGuide\)/);
  assert.match(server, /req\.method === "POST" && url\.pathname === "\/admin-api\/admin-guide"[\s\S]{0,300}requirePermission\(req, account, "content\.edit", res\)[\s\S]{0,300}publishContent\(adminGuidePath, body\.data \|\| \{\}, body\.expectedRevision, normalizeAdminGuide,\s*\{ build: false, rejectDataUri: "ADMIN_GUIDE_DATA_URI" \}\)/,
    "saving only writes the file (no site rebuild) and refuses leftover base64 images");
  assert.match(server, /req\.__audit\.action = "admin-guide\.updated";/, "saving is audited");
  // GET 不经过 requirePermission：与 /admin-api/session 一样，走到这里就已经登录。
  const route = server.match(/req\.method === "GET" && url\.pathname === "\/admin-api\/admin-guide"\) \{([\s\S]*?)\n    \}/);
  assert.ok(route);
  assert.doesNotMatch(route[1], /requirePermission/);
});

test("the admin page names the new routes and the audit action in Chinese", () => {
  const source = read("../src/pages/admin.astro");
  for (const entry of ['["GET /admin-api/admin-guide", "读取使用说明"]', '["POST /admin-api/admin-guide", "保存使用说明"]', '["admin-guide.updated", "保存使用说明"]']) {
    assert.ok(source.includes(entry), entry);
  }
});

test("images inside the guide Markdown are tracked like the images of every other content", () => {
  // 测试站的对象存储是只读令牌，真正写不进去：这一段把「认出图片、清理不再引用的图片、迁移内嵌图片」用同一套函数在本地核对。
  const root = "https://resources.nkustudy.top/content/";
  const own = "https://resources.nkustudy.top/content/admin-guide/20261205-abc123.png";
  const foreign = "https://resources.nkustudy.top/content/about/20261205-def456.png";
  const before = { content: `# 使用说明\n\n![图](${own})\n\n![关于页的图](${foreign})\n` };
  assert.equal(contentImagePrefix("admin-guide"), "content/admin-guide/");
  assert.deepEqual([...extractContentImageKeys(before, "admin-guide", root)], ["content/admin-guide/20261205-abc123.png"], "only the guide's own images are tracked, so another page's image is never deleted from here");
  assert.deepEqual(orphanContentImageKeys(before, { content: "# 使用说明\n" }, "admin-guide", root), ["content/admin-guide/20261205-abc123.png"], "「恢复内置说明」 drops every image the saved guide referenced");
  assert.deepEqual(orphanContentImageKeys(before, { content: before.content }, "admin-guide", root), [], "an unchanged reference is kept");

  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
  const pasted = { content: `![图](data:image/png;base64,${base64})` };
  assert.equal(containsDataUri(pasted), true, "a pasted base64 image is recognised inside the Markdown");
  const images = extractDataUriImages(pasted);
  assert.deepEqual(images.map(({ uri, mime }) => [uri, mime]), [[`data:image/png;base64,${base64}`, "image/png"]]);
  const url = "https://resources.nkustudy.top/content/admin-guide/20261205-new.png";
  const migrated = replaceDataUriImages(structuredClone(pasted), [[images[0].uri, url]]);
  assert.equal(migrated.content, `![图](${url})`, "after the upload the Markdown points at the uploaded file");
  assert.deepEqual([...extractContentImageKeys(migrated, "admin-guide", root)], ["content/admin-guide/20261205-new.png"]);
  assert.equal(containsDataUri(migrated), false);
});
