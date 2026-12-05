import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import Database from "better-sqlite3";
import * as moderationModel from "../server/moderation-model.mjs";
import { ModerationService } from "../server/moderation-service.mjs";
import { ReviewSubmissionService } from "../server/review-submission-service.mjs";
import { PublicApiService } from "../server/public-api-service.mjs";
import { buildReviewGroups, publicCourseDto, publicReviewGroupDto, reviewGroupKey } from "../server/public-api-dto.mjs";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { ADMIN_PERMISSION_POINTS, hasAdminPermission } from "../server/admin-accounts-store.mjs";
import { CommunitySupportService } from "../server/community-support-service.mjs";

const {
  countsTowardScore, isReviewPublicEligible, isScoreExcluded, normalizeFeedbackDocument, normalizeReviewsDocument,
} = moderationModel;
const require = createRequire(import.meta.url);
const now = "2026-12-01T08:00:00.000Z";

function publicReview(id, rating, extra = {}) {
  return {
    id, schemaVersion: 2, courseTitle: "高等数学", teacher: "张老师", content: "不可进入审计日志的评价正文", rating,
    publicationState: "approved", status: "approved", decisionSource: "admin_decision", reviewedBy: "reviewer", reviewedAt: "2026-11-01T00:00:00.000Z",
    hidden: false, createdAt: "2026-11-20T00:00:00.000Z", ...extra,
  };
}

/** 与 AtomicJsonStore 的 read/update 同形的内存存储：不触发目录 fsync，驱动真实的服务逻辑。 */
function memoryStore(initial) {
  let document = structuredClone(initial);
  return {
    async read() { return structuredClone(document); },
    async update(_filePath, updater) { document = structuredClone(await updater(structuredClone(document))); return structuredClone(document); },
    readSync() { return structuredClone(document); },
  };
}

function reviewDocument() {
  return normalizeReviewsDocument({ rules: { submissionOpen: true, moderationRequired: false, minLength: 5, hourlyLimit: 10, dailyLimit: 10 }, reviews: [
    publicReview("r1", 5), publicReview("r2", 4, { user_id: 8 }), publicReview("r3", 1),
    { ...publicReview("pending", 3), publicationState: "pending", status: "pending", decisionSource: "submission_pending" },
  ] }, { nowIso: now });
}

function moderationFixture({ kind = "reviews", document, beforeWrite } = {}) {
  const store = memoryStore(document);
  const service = new ModerationService({ store, filePath: `${kind}.json`, kind, nowIso: () => now, beforeWrite });
  return { store, service };
}

test("normalizeReviewsDocument 为旧数据补 scoreExcluded=false，幂等、只作用于评价且拒绝非布尔值", () => {
  const source = { rules: {}, reviews: [publicReview("old", 5), publicReview("flagged", 1, { scoreExcluded: true, scoreExcludedBy: "admin", scoreExcludedAt: "2026-11-30T00:00:00.000Z" })] };
  const document = normalizeReviewsDocument(source, { nowIso: now });
  assert.equal(document.reviews[0].scoreExcluded, false, "旧数据缺省补 false");
  assert.equal(Object.hasOwn(source.reviews[0], "scoreExcluded"), false, "规范化是纯函数，不改写输入");
  assert.equal(document.reviews[1].scoreExcluded, true, "已保存的标记原样保留");
  assert.equal(document.reviews[1].scoreExcludedBy, "admin");
  assert.equal(document.reviews[1].scoreExcludedAt, "2026-11-30T00:00:00.000Z");
  assert.deepEqual(normalizeReviewsDocument(document, { nowIso: "2027-01-01T00:00:00.000Z" }), document, "再次规范化不改变结果");
  assert.equal(Object.hasOwn(normalizeFeedbackDocument({ items: [{ id: "a", title: "标题", content: "正文" }] }).items[0], "scoreExcluded"), false, "反馈没有评分，不补该字段");
  for (const value of ["true", 1, null, "false"]) {
    assert.throws(() => normalizeReviewsDocument({ reviews: [{ id: "malformed", scoreExcluded: value }] }, { nowIso: now }), { code: "INVALID_MODERATION_DOCUMENT" }, String(value));
  }
  assert.throws(() => normalizeReviewsDocument({ reviews: [{ id: "malformed", scoreExcluded: "yes" }] }, { nowIso: now }), /Invalid scoreExcluded for malformed/);
});

test("countsTowardScore 是评分聚合的唯一口径：排除只影响聚合，不改变公开可见性", () => {
  const visible = publicReview("visible", 5);
  const excluded = publicReview("excluded", 5, { scoreExcluded: true });
  const hidden = publicReview("hidden", 5, { hidden: true });
  const pending = { ...publicReview("pending", 5), publicationState: "pending", status: "pending", decisionSource: "submission_pending" };
  for (const item of [visible, excluded, hidden, pending]) assert.equal(countsTowardScore(normalizeReviewsDocument({ reviews: [item] }, { nowIso: now }).reviews[0]), countsTowardScore(item), "规范化前后口径一致");
  assert.equal(countsTowardScore(visible), true);
  assert.equal(countsTowardScore({ ...visible, scoreExcluded: false }), true);
  assert.equal(countsTowardScore({ ...visible, scoreExcluded: undefined }), true, "未迁移的旧数据缺省视为计入");
  assert.equal(countsTowardScore(excluded), false);
  assert.equal(countsTowardScore(hidden), false);
  assert.equal(countsTowardScore(pending), false);
  assert.equal(isScoreExcluded(excluded), true);
  assert.equal(isScoreExcluded(visible), false);
  assert.equal(isScoreExcluded(null), false);
  assert.equal(countsTowardScore(null), false);
  assert.equal(isReviewPublicEligible(excluded), true, "被排除的评价仍然公开可见");
  assert.equal(isReviewPublicEligible(visible), true, "可见性判定不读取 scoreExcluded");
});

test("管理员经评价审核 PATCH 的 changes.scoreExcluded 切换「不计入均分」，并记录操作者、时间与脱敏审计", async () => {
  const prepared = [];
  const f = moderationFixture({ document: reviewDocument(), beforeWrite: (payload) => prepared.push(payload) });
  const base = await f.service.read();
  assert.equal(base.data.reviews[0].scoreExcluded, false, "管理端读取的是规范化后的默认值");
  assert.equal(base.data.reviews[0].publicEligible, true);
  const untouched = structuredClone(base.data.reviews[2]);

  const result = await f.service.patchItem("r1", { expectedItemRevision: base.itemRevisions.r1, changes: { scoreExcluded: true } }, "admin-a");
  assert.equal(result.data.scoreExcluded, true);
  assert.equal(result.data.scoreExcludedBy, "admin-a");
  assert.equal(result.data.scoreExcludedAt, now);
  assert.equal(result.data.updatedBy, "admin-a");
  assert.equal(result.data.updatedAt, now);
  assert.equal(result.publicEligible, true, "标记不改变公开资格");
  assert.equal(result.data.hidden, false);
  assert.equal(isReviewPublicEligible(result.data), true);
  assert.equal(countsTowardScore(result.data), false);
  assert.equal(result.itemRevision !== base.itemRevisions.r1, true, "标记会推进条目版本，旧草稿保存时得到冲突");
  assert.deepEqual(result.changes, [{
    id: "r1", operation: "update",
    fields: ["scoreExcluded", "scoreExcludedBy", "scoreExcludedAt", "updatedBy", "updatedAt"],
    states: { scoreExcluded: { before: false, after: true } },
  }]);
  const audit = JSON.stringify(result.changes);
  for (const text of ["admin-a", "评价正文", "reviewer"]) assert.equal(audit.includes(text), false, `审计不得包含 ${text}`);
  const expectedPrevious = structuredClone(base.data.reviews.find((row) => row.id === "r1"));
  const expectedNext = structuredClone(result.data);
  delete expectedPrevious.publicEligible;
  delete expectedNext.publicEligible;
  assert.deepEqual(prepared, [{ previous: expectedPrevious, next: expectedNext, changes: result.changes, id: "r1", kind: "reviews", scope: "item" }], "审计挂钩拿到的是真实前后快照");
  const persisted = await f.service.read();
  assert.equal(persisted.data.reviews.find((row) => row.id === "r1").scoreExcluded, true, "结果已写入存储");
  assert.deepEqual(persisted.data.reviews.find((row) => row.id === "r3"), untouched, "其他条目不受影响");

  const again = await f.service.patchItem("r1", { expectedItemRevision: result.itemRevision, changes: { scoreExcluded: true } }, "admin-b");
  assert.equal(again.data.scoreExcludedBy, "admin-a", "重复提交同一值不伪造新的操作记录");
  assert.equal(again.itemRevision, result.itemRevision);
  assert.deepEqual(again.changes, []);

  const restored = await f.service.patchItem("r1", { expectedItemRevision: result.itemRevision, changes: { scoreExcluded: false } }, "admin-b");
  assert.equal(restored.data.scoreExcluded, false);
  assert.equal(restored.data.scoreExcludedBy, "admin-b");
  assert.equal(restored.data.scoreExcludedAt, now);
  assert.equal(restored.publicEligible, true);
  assert.equal(countsTowardScore(restored.data), true);
  assert.deepEqual(restored.changes[0].states, { scoreExcluded: { before: true, after: false } });
});

test("scoreExcluded 只接受布尔值，操作者/时间字段不可伪造，过期版本与反馈均被拒绝", async () => {
  const f = moderationFixture({ document: reviewDocument() });
  const base = await f.service.read();
  const patch = (changes, revision = base.itemRevisions.r1) => f.service.patchItem("r1", { expectedItemRevision: revision, changes }, "admin");
  for (const changes of [{ scoreExcluded: "true" }, { scoreExcluded: 1 }, { scoreExcluded: null }]) {
    await assert.rejects(patch(changes), { code: "INVALID_MODERATION_CHANGE", statusCode: 400 }, JSON.stringify(changes));
  }
  for (const changes of [{ scoreExcludedBy: "forged" }, { scoreExcludedAt: now }, { scoreExcluded: true, scoreExcludedBy: "forged" }, { scoreExcludedAt: now, hidden: false }]) {
    await assert.rejects(patch(changes), { code: "IMMUTABLE_FIELD", statusCode: 400 }, JSON.stringify(changes));
  }
  const first = await patch({ scoreExcluded: true });
  await assert.rejects(patch({ scoreExcluded: false }), { code: "ITEM_CONFLICT", statusCode: 409 }, "基于旧版本的切换必须冲突");
  const stale = await f.service.read();
  assert.equal(stale.data.reviews[0].scoreExcluded, true, "被拒绝的请求不落盘");
  const current = await patch({ scoreExcluded: false }, first.itemRevision);
  assert.equal(current.data.scoreExcluded, false);

  const feedback = moderationFixture({ kind: "feedback", document: { title: "反馈", rules: {}, items: [{ id: "a", title: "标题", content: "正文" }] } });
  const feedbackBase = await feedback.service.read();
  await assert.rejects(feedback.service.patchItem("a", { expectedItemRevision: feedbackBase.itemRevisions.a, changes: { scoreExcluded: true } }, "admin"), { code: "IMMUTABLE_FIELD" });
});

test("旧整份文档 POST 同样只能改 scoreExcluded 本身，客户端提供的操作者字段被忽略", async () => {
  const f = moderationFixture({ document: reviewDocument() });
  const base = await f.service.read();
  const incoming = structuredClone(base.data);
  incoming.reviews[1].scoreExcluded = true;
  incoming.reviews[1].scoreExcludedBy = "forged-actor";
  const result = await f.service.patchLegacy({ data: incoming, expectedRevision: base.revision }, "legacy-admin");
  assert.equal(result.data.id, "r2");
  assert.equal(result.data.scoreExcluded, true);
  assert.equal(result.data.scoreExcludedBy, "legacy-admin");
  assert.equal(result.data.scoreExcludedAt, now);
  assert.equal(result.publicEligible, true);
  assert.ok(result.compatibilityWarnings.length >= 1, "伪造的操作者字段被忽略并提示");
  assert.equal((await f.service.read()).data.reviews[1].scoreExcludedBy, "legacy-admin");
});

test("评价写入沿用 content.edit 权限点：没有该权限的管理员在到达处置逻辑前即被 403 拒绝", () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["PATCH /admin-api/reviews/:id"], "content.edit", "切换「不计入均分」复用的就是这条路由");
  assert.ok(ADMIN_PERMISSION_POINTS.includes("content.edit"));
  const viewer = { username: "viewer", enabled: true, permissions: ["content.read"] };
  assert.equal(hasAdminPermission(viewer, "content.read"), true);
  assert.equal(hasAdminPermission(viewer, "content.edit"), false, "只读管理员不能切换");
  assert.equal(hasAdminPermission({ ...viewer, permissions: ["content.edit"] }, "content.edit"), true);
  assert.equal(hasAdminPermission({ ...viewer, enabled: false, permissions: ["content.edit"] }, "content.edit"), false, "被停用的管理员不能切换");
  assert.equal(hasAdminPermission(null, "content.edit"), false);

  // 路由处理顺序的静态契约：先按 content.edit 判权并可能直接返回，之后才进入 patchItem。
  const source = fs.readFileSync(new URL("../server/admin-server.mjs", import.meta.url), "utf8");
  const start = source.indexOf("const reviewsItemRoute = url.pathname.match(");
  const end = source.indexOf("json(res, 200, { ok: true, ...result });", start);
  assert.ok(start >= 0 && end > start, "评价单条路由存在");
  const lines = source.slice(start, end).split("\n");
  const permissionLine = lines.findIndex((line) => line.includes('req.method === "GET" ? "content.read" : "content.edit"'));
  const patchLine = lines.findIndex((line) => line.includes("service.patchItem("));
  assert.ok(permissionLine >= 0 && patchLine > permissionLine, "PATCH 必须先过 content.edit 判权再进入处置");
  assert.match(lines[permissionLine], /if \(!requirePermission\(req, account, .*, res\)\) return;/, "无权限时在写入前返回");
  const gate = source.indexOf("function requirePermission(req, account, permission, res) {");
  assert.ok(gate >= 0 && source.slice(gate, source.indexOf("\n}", gate)).includes('json(res, 403, { ok: false, error: "没有执行该操作的权限。" })'), "权限不足返回 403");
});

test("公开提交接口无法写入 scoreExcluded：新评价一律计入均分", async () => {
  const store = memoryStore(reviewDocument());
  const service = new ReviewSubmissionService({
    store, reviewsPath: "reviews.json", readReviews: () => store.readSync(), consumeAttempt: () => true, consumeSubmission: () => true,
    actorHash: () => "hash", nowIso: () => now, createId: () => "submitted",
  });
  const forged = { scoreExcluded: true, scoreExcludedBy: "forged", scoreExcludedAt: "2000-01-01T00:00:00.000Z" };
  const result = await service.submit({ courseTitle: "线性代数", teacher: "李老师", rating: 5, content: "一条足够长的课程评价正文。", ...forged }, { clientIp: "ip", userId: 7 });
  assert.equal(result.reviewId, "submitted");
  const stored = store.readSync().reviews.find((row) => row.id === "submitted");
  assert.equal(stored.scoreExcluded, false);
  assert.equal(stored.scoreExcludedBy, undefined);
  assert.equal(stored.scoreExcludedAt, undefined);
  assert.equal(isReviewPublicEligible(stored), true);
  assert.equal(countsTowardScore(stored), true, "提交者不能让自己的评价退出聚合");

  const submitted = [];
  const api = new PublicApiService({
    readManifest: () => ({ courses: [{ uid: "uid", title: "高等数学" }] }), readReviews: () => store.readSync(), readHome: () => ({}),
    reviewSubmissionService: { async submit(input, context) { submitted.push({ input, context }); return { reviewId: "api", pending: false }; } },
  });
  await api.submitReview({ course_id: "uid", teacher: "张老师", rating: 5, body: "一条足够长的课程评价正文。", scoreExcluded: true, score_excluded: true, hidden: true }, {});
  assert.deepEqual(Object.keys(submitted[0].input).sort(), ["content", "courseTitle", "rating", "tags", "teacher", "website"], "v1 提交只透传白名单字段");
});

function aggregateFixture() {
  const uidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const uidC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const manifest = { resourceRoot: "https://resources.nkustudy.top/resources/", courses: [
    { uid: uidA, id: "a", title: "高等数学", summary: "", term: "大一下", group: "通识必修", sections: [] },
    { uid: uidC, id: "c", title: "大学英语", summary: "", term: "大一下", group: "通识必修", sections: [] },
  ] };
  const reviews = [
    publicReview("a1", 5), publicReview("a2", 5), publicReview("a3", 1, { scoreExcluded: true, createdAt: "2026-11-21T00:00:00.000Z" }), publicReview("a4", 4, { createdAt: "2026-11-22T00:00:00.000Z" }),
    { ...publicReview("a-pending", 5), publicationState: "pending", status: "pending", decisionSource: "submission_pending" },
    publicReview("b1", 5, { courseTitle: "线性代数", teacher: "李老师", scoreExcluded: true }),
    publicReview("b2", 3, { courseTitle: "线性代数", teacher: "李老师" }),
    publicReview("b3", 3, { courseTitle: "线性代数", teacher: "李老师", scoreExcluded: true }),
    publicReview("c1", 2, { courseTitle: "大学英语", teacher: "王老师" }),
    publicReview("c2", 4, { courseTitle: "大学英语", teacher: "王老师" }),
    publicReview("c3", 1, { courseTitle: "大学英语", teacher: "孙老师", scoreExcluded: true }),
    publicReview("c-hidden", 5, { courseTitle: "大学英语", teacher: "王老师", hidden: true }),
    publicReview("d1", 5, { courseTitle: "概率论", teacher: "赵老师", scoreExcluded: true }),
  ];
  const reviewData = normalizeReviewsDocument({ rules: {}, reviews }, { nowIso: now });
  const groups = buildReviewGroups(manifest, reviewData);
  return { manifest, reviews, reviewData, groups, uidA, uidC };
}

test("服务端聚合：被排除的评价保留在列表里，但不进入均分、评分分布与评价数", () => {
  const { manifest, groups, uidA, uidC } = aggregateFixture();
  // 排序同样按「计入均分的评价数」：线性代数原有 3 条，排除 2 条后排在只有 2 条的大学英语之后。
  assert.deepEqual(groups.map((group) => `${group.courseTitle}/${group.teacher}`), ["高等数学/张老师", "大学英语/王老师", "线性代数/李老师", "大学英语/孙老师", "概率论/赵老师"]);

  const math = publicReviewGroupDto(groups.find((group) => group.teacher === "张老师"), { includeReviews: true });
  assert.equal(math.items.length, 4, "可见性不变：四条公开评价都返回");
  assert.deepEqual(math.items.map((item) => item.id), ["a4", "a3", "a1", "a2"], "按时间倒序（同日按 id），被排除的评价仍在原位展示");
  assert.deepEqual(math.items.map((item) => item.score_excluded), [false, true, false, false], "DTO 带出可识别的布尔字段");
  assert.equal(math.review_count, 3, "评价数只统计计入均分的评价");
  assert.equal(math.rating_average, 4.7, "(5 + 5 + 4) / 3，保留一位小数");

  const onlyExcluded = publicReviewGroupDto(groups.find((group) => group.teacher === "赵老师"));
  assert.equal(onlyExcluded.review_count, 0);
  assert.equal(onlyExcluded.rating_average, null, "没有计入均分的评价时与「无评价」一致");

  const course = publicCourseDto(manifest.courses.find((item) => item.uid === uidA), groups, manifest);
  assert.equal(course.review_count, 3);
  assert.deepEqual(course.ratings, { average: 4.7, count: 3, show_aggregate: true });
  assert.deepEqual(course.teacher_groups.map((group) => [group.teacher_name, group.review_count]), [["张老师", 3]]);

  const english = publicCourseDto(manifest.courses.find((item) => item.uid === uidC), groups, manifest);
  assert.equal(english.review_count, 2, "整组被排除的教师不贡献评分");
  assert.deepEqual(english.ratings, { average: 3, count: 2, show_aggregate: true });
  assert.deepEqual(english.teacher_groups.map((group) => [group.teacher_name, group.review_count]), [["王老师", 2], ["孙老师", 0]]);
  assert.equal(english.offering_count, 2, "教师分组本身仍然存在");
  assert.deepEqual(english.teachers, ["王老师", "孙老师"]);
});

test("公开接口（review-groups 列表/详情、课程、首页）使用同一口径，搜索数据不携带评分字段", () => {
  const { manifest, reviewData, uidA } = aggregateFixture();
  const service = new PublicApiService({
    readManifest: () => structuredClone(manifest), readReviews: () => structuredClone(reviewData), readHome: () => ({}),
    reviewSubmissionService: { readRules: () => ({}), submissionHint: () => "" },
  });
  const list = service.reviewGroups();
  assert.deepEqual(list.items.map((item) => [item.teacher_name, item.review_count, item.rating_average]), [["张老师", 3, 4.7], ["王老师", 2, 3], ["李老师", 1, 3], ["孙老师", 0, null], ["赵老师", 0, null]]);
  const detail = service.reviewGroup(reviewGroupKey("高等数学", "张老师"), { viewerId: 8 });
  assert.equal(detail.items.length, 4);
  assert.equal(detail.items.filter((item) => item.score_excluded).length, 1);
  assert.ok(detail.items.every((item) => item.viewer_reaction === null));
  assert.deepEqual([service.course(uidA).review_count, service.course(uidA).ratings.count], [3, 3]);
  assert.deepEqual(service.home().hot_courses.map((course) => [course.name, course.review_count]), [["高等数学", 3], ["大学英语", 2]]);
  const keys = new Set();
  const collect = (value) => { if (Array.isArray(value)) value.forEach(collect); else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) { keys.add(key); collect(item); } };
  collect(service.searchData());
  collect(service.searchIndex().items.filter((item) => item.type === "course" || item.type === "teacher"));
  for (const field of ["rating_average", "review_count", "ratings", "score_excluded", "average"]) assert.equal(keys.has(field), false, `搜索数据不含评分字段 ${field}`);
  assert.deepEqual(service.searchData().groups.map((group) => `${group.name}/${group.teacher}`).sort(), ["高等数学/张老师", "大学英语/孙老师", "大学英语/王老师", "概率论/赵老师", "线性代数/李老师"].sort(), "整组被排除的分组仍保留在搜索数据中");
});

test("构建期聚合与浏览器端镜像同口径：三处计入均分的评价集合完全一致", async () => {
  const { reviews, groups } = aggregateFixture();
  const source = fs.readFileSync(new URL("../src/lib/reviews.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Error,
    require: (name) => name === "./runtime-data" ? { readBuildData: () => ({ reviews }) } : name === "../../server/moderation-model.mjs" ? moderationModel : require(name),
  }, { filename: "src/lib/reviews.ts" });
  const build = module.exports;

  const pageTypes = fs.readFileSync(new URL("../src/lib/review-page-types.ts", import.meta.url), "utf8");
  const browser = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(pageTypes, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString("base64")}`);

  const buildGroups = build.groupReviews(build.approvedReviews(reviews));
  assert.equal(buildGroups.length, 5, "构建期同样保留整组被排除的分组");
  const idsOf = (items) => JSON.stringify(items.map((item) => item.id).sort());
  for (const group of groups) {
    const built = buildGroups.find((item) => item.courseTitle === group.courseTitle && item.teacher === group.teacher);
    const serverScored = group.scored.map((item) => item.id).sort();
    assert.equal(built.reviews.length, group.reviews.length, `${group.teacher}：展示列表长度一致`);
    assert.equal(idsOf(build.scoreSample(built.reviews)), JSON.stringify(serverScored), `${group.teacher}：构建期与服务端计入均分的集合一致`);
    assert.equal(built.scoreCount, group.scored.length);
    assert.equal(built.scoreCount, group.reviews.filter((item) => !item.score_excluded).length);
    // 网页列表使用 /review-api/reviews 的白名单投影 + 浏览器端镜像谓词，集合必须相同。
    const projection = group.reviews.map((item) => ({ id: item.id, scoreExcluded: item.score_excluded }));
    assert.equal(idsOf(browser.scoreSample(projection)), JSON.stringify(serverScored), `${group.teacher}：浏览器端与服务端口径一致`);
    for (const row of projection) assert.equal(browser.countsTowardScore(row), countsTowardScore({ ...publicReview(row.id, 5), scoreExcluded: row.scoreExcluded }));
    const sample = build.scoreSample(built.reviews);
    const total = sample.reduce((sum, item) => sum + Number(item.rating), 0);
    assert.equal(build.averageRating(built.reviews), total / Math.max(1, sample.length));
    assert.equal(JSON.stringify(build.ratingCounts(built.reviews)), JSON.stringify({ 5: sample.filter((item) => Number(item.rating) === 5).length, 4: sample.filter((item) => Number(item.rating) === 4).length, 3: sample.filter((item) => Number(item.rating) === 3).length, 2: sample.filter((item) => Number(item.rating) === 2).length, 1: sample.filter((item) => Number(item.rating) === 1).length }));
  }
  const math = buildGroups.find((group) => group.teacher === "张老师");
  assert.equal(math.reviews.length, 4);
  assert.equal(math.scoreCount, 3);
  assert.equal(JSON.stringify(math.counts), JSON.stringify({ 5: 2, 4: 1, 3: 0, 2: 0, 1: 0 }));
  assert.ok(Math.abs(math.average - 14 / 3) < 1e-12);
  assert.equal(JSON.stringify(buildGroups.map((group) => group.teacher)), JSON.stringify(["张老师", "王老师", "李老师", "孙老师", "赵老师"]), "构建期排序同样按计入均分的评价数");
  assert.equal(browser.countsTowardScore({ id: "legacy" }), true, "旧接口未带该字段的行视为计入");
  assert.equal(browser.countsTowardScore({ id: "x", scoreExcluded: "true" }), true, "镜像谓词只认布尔 true，与服务端 isScoreExcluded 一致");
  assert.equal(isScoreExcluded({ id: "x", scoreExcluded: "true" }), false);
});

test("网站旧公开列表投影带出 scoreExcluded，且不泄露内部字段", () => {
  const source = fs.readFileSync(new URL("../server/admin-server.mjs", import.meta.url), "utf8");
  const match = source.match(/function publicReview\(review\) \{\n[\s\S]*?\n\}/);
  assert.ok(match, "旧公开列表使用字段白名单投影");
  const publicReviewProjection = vm.runInNewContext(`(${match[0]})`);
  const row = publicReviewProjection({ ...publicReview("r1", 5, { scoreExcluded: true }), ipHash: "secret", userAgent: "secret", user_id: 7, reviewedBy: "reviewer", scoreExcludedBy: "admin" });
  assert.deepEqual(Object.keys(row).sort(), ["content", "courseTitle", "createdAt", "hidden", "id", "rating", "scoreExcluded", "status", "teacher"].sort());
  assert.equal(row.scoreExcluded, true);
  for (const field of ["ipHash", "userAgent", "user_id", "reviewedBy", "scoreExcludedBy", "decisionSource"]) assert.equal(Object.hasOwn(row, field), false, `不得带出 ${field}`);
  assert.equal(publicReviewProjection({ id: "legacy", courseTitle: "c", teacher: "t", rating: 5, content: "x" }).scoreExcluded, undefined, "未规范化的旧行不凭空生成该字段");
});

test("花币/贡献统计口径不变：标记「不计入均分」前后，公开评价数与个人花币完全相同", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-score-exclusion-"));
  const db = new Database(path.join(directory, "state.sqlite"));
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const ledger = { version: 1, epoch: randomUUID(), sequence: 0, baseline_review_ids: [] };
  let current = { reviews: [publicReview("r1", 5, { user_id: 1 }), publicReview("r2", 5, { user_id: 2 }), publicReview("r3", 1, { user_id: 1 })], community_support_ledger: ledger };
  const service = new CommunitySupportService({
    db, readReviews: () => structuredClone(current), assertActiveUser: (id) => ({ id }), enabled: true, downloadReporting: true, personalStats: true, validateResource: () => true,
  });
  // 模拟 CommunitySupportReviewStore：文档内容变化时在同一写入内推进序号。
  const mutate = (change) => { change(current); current.community_support_ledger.sequence += 1; };
  service.initializeReviews(current);
  const before = service.snapshot();
  assert.equal(before.coins, 3);
  assert.deepEqual(service.myStats(1), { flowers: 0, coins: 2 });
  assert.deepEqual(service.myStats(2), { flowers: 0, coins: 1 });

  mutate((document) => { document.reviews[1].scoreExcluded = true; document.reviews[1].scoreExcludedBy = "admin"; });
  assert.equal(service.snapshot().coins, 3, "被排除的评价仍然是一篇公开评价，花币不变");
  assert.deepEqual(service.myStats(2), { flowers: 0, coins: 1 });
  assert.deepEqual(db.prepare("SELECT review_id, active FROM community_support_reviews ORDER BY review_id").all().map((row) => [row.review_id, row.active]), [["r1", 1], ["r2", 1], ["r3", 1]]);
  assert.equal(service.snapshot().revision, before.revision, "投影没有变化，不推进统计版本");

  // 部署后首次启动：migrateModerationAtStartup 的规范化写入给旧行补上默认值并推进一次序号，随后正常对账。
  mutate((document) => { current = normalizeReviewsDocument(document, { nowIso: now }); });
  assert.deepEqual(service.snapshot(), before);
  assert.deepEqual(service.myStats(1), { flowers: 0, coins: 2 });
});
