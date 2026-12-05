import assert from "node:assert/strict";
import test from "node:test";
import { normalizeReviewsDocument } from "../server/moderation-model.mjs";
import { PublicApiService } from "../server/public-api-service.mjs";
import { createLearningCompassService } from "../server/learning-compass-service.mjs";

const uidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const uidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function fixture({ teachingRoster } = {}) {
  const manifest = {
    version: 1,
    repository: "private/repository",
    resourceRoot: "https://resources.nkustudy.top/resources/",
    hiddenMetaTags: ["global-hidden"],
    courses: [
      {
        uid: uidA,
        id: "old-route-a",
        title: "中文课程",
        shortName: "中文",
        aliases: ["中文课"],
        summary: "课程摘要",
        term: "大一下",
        group: "通识选修课",
        assessment: "绩点制",
        tags: ["数学", "服务器标签", "global-hidden", "course-hidden"],
        hiddenMetaTags: ["course-hidden"],
        source: "E:\\private\\course",
        basePath: "大一下/通识选修课/中文课程/",
        updated: "2026-08-15",
        sections: [{ title: "往年真题", note: "internal", files: [{ title: "试题 一.pdf", path: "试题 一.pdf", size: 2048, description: "期末试题" }] }],
      },
      {
        uid: uidB,
        id: "old-route-b",
        title: "另一课程",
        summary: "第二门课",
        term: "大二上",
        group: "专业必修课",
        assessment: "通过制",
        tags: ["计算机"],
        hiddenMetaTags: ["大二上", "专业必修课", "通过制", "计算机"],
        basePath: "大二上/专业必修课/另一课程/",
        updated: "2026-08-14",
        sections: [],
      },
    ],
  };
  const reviews = {
    rules: { submissionOpen: true, moderationRequired: true, minLength: 12 },
    reviews: [
      { id: "review-1", courseTitle: "中文课程", teacher: "张老师", rating: 5, tags: ["讲解清晰"], content: "公开评价正文", status: "approved", hidden: false, createdAt: "2026-08-15T00:00:00Z", ipHash: "secret", userAgent: "secret" },
      { id: "review-2", courseTitle: "历史未匹配课程", teacher: "李老师", rating: 4, content: "历史评价正文", status: "通过", hidden: false },
      { id: "review-3", courseTitle: "中文课程", teacher: "待审老师", rating: 1, content: "待审核", status: "pending", hidden: false },
    ],
  };
  const submissions = [];
  const reviewSubmissionService = {
    assertAttempt(ip) { submissions.push({ attempt: ip }); },
    async submit(input, context) { submissions.push({ input, context }); return { pending: true, reviewId: "synthetic-submitted" }; },
  };
  const service = new PublicApiService({
    readManifest: () => structuredClone(manifest),
    readReviews: () => structuredClone(reviews),
    readHome: () => ({ announcement: "服务器公告", privateField: "never expose" }),
    teachingRoster,
    learningCompass: createLearningCompassService({
      version: "testsnapshot01",
      content_updated_at: "2026-08-16T12:00:00+08:00",
      categories: [
        { value: "course-study", label: "选课与修读", order: 1 },
        { value: "exam-grade", label: "考试与成绩", order: 2 },
      ],
      sources: [{ id: "SRC-T1", title: "公开教务说明", document_no: "", publisher: "南开大学教务部", published_at: "2026", file_type: "pdf", file_name: "说明.pdf", file_url: "https://resources.nkustudy.top/guide-sources/%E8%AF%B4%E6%98%8E.pdf", official_page_url: "https://nkustudy.top/about", location_label: "" }],
      guides: [{
        id: "course-study-guide",
        title: "退补选流程",
        summary: "退补选时间与操作步骤",
        category: "course-study",
        category_label: "选课与修读",
        content_type: "standard",
        applicable_scope: "南开大学本科生",
        time_status: "long_term",
        updated_at: "2026-08-16T12:00:00+08:00",
        read_minutes: 3,
        aliases: [],
        tags: ["退补选"],
        sections: [{ id: "step-1", title: "第一步", body_format: "markdown", body: "登录选课系统。", source_ids: ["SRC-T1"] }],
        sources: [{ id: "SRC-T1", title: "公开教务说明", document_no: "", publisher: "南开大学教务部", published_at: "2026", file_type: "pdf", file_name: "说明.pdf", file_url: "https://resources.nkustudy.top/guide-sources/%E8%AF%B4%E6%98%8E.pdf", official_page_url: "https://nkustudy.top/about", location_label: "" }],
        variants: [],
        variant_details: [],
        retrieval: [{ id: "chunk-t1", source_file_id: "SRC-T1", location: "第一步", text: "登录选课系统。" }],
      }],
      conflicts: [],
    }),
    readFeedback: () => ({
      items: [
        { id: "fb-1", title: "有回复的反馈", content: "内容", type: "feature", status: "completed", user_id: 7, reply: "已添加该课程。", repliedAt: "2026-08-28T00:00:00Z", createdAt: "2026-08-27T00:00:00Z" },
        { id: "fb-2", title: "匿名反馈", content: "内容2", type: "bug", status: "open", createdAt: "2026-08-27T01:00:00Z" },
      ],
    }),
    reviewSubmissionService,
    publicResourceOrigin: "https://resources.nkustudy.top",
    guideCorrectionUrl: "https://nkustudy.top/feedback",
  });
  return { service, submissions };
}

function collectObjectKeys(value, keys = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, keys);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      keys.add(key);
      collectObjectKeys(item, keys);
    }
  }
  return keys;
}

test("public DTOs whitelist fields and preserve server taxonomy", () => {
  const { service } = fixture();
  const result = service.courses(new URLSearchParams("page=1&page_size=20&group=通识选修课&tag=数学&assessment=绩点制"));
  assert.equal(result.total, 1);
  assert.equal(result.items[0].id, uidA);
  assert.equal(result.items[0].group, "通识选修课");
  assert.deepEqual(result.facets.groups, ["通识选修课"]);
  assert.deepEqual(result.facets.terms, ["大一下"]);
  assert.deepEqual(result.facets.assessments, ["绩点制"]);
  assert.deepEqual(result.items[0].tags, ["数学", "服务器标签"]);
  assert.equal(result.facets.tags.includes("global-hidden"), false);
  assert.equal(result.facets.tags.includes("course-hidden"), false);
  assert.deepEqual(result.items[0].teachers, ["张老师"]);
  assert.equal(result.items[0].ratings.average, 5);
  const payload = { home: service.home(), course: service.course(uidA), resources: service.resources(uidA), groups: service.reviewGroups() };
  assert.deepEqual(payload.home.latest_updates, [
    { id: uidA, title: "中文课程", summary: "课程摘要", updated: "2026-08-15", tags: payload.course.tags },
    { id: uidB, title: "另一课程", summary: "第二门课", updated: "2026-08-14", tags: [] },
  ]);
  const keys = collectObjectKeys(payload);
  for (const forbidden of ["basePath", "source", "resourceRoot", "repository", "hiddenMetaTags", "ipHash", "userAgent", "privateField"]) {
    assert.equal(keys.has(forbidden), false, `public JSON leaked key ${forbidden}`);
  }
  assert.equal(JSON.stringify(payload).includes("E:\\\\private"), false, "public JSON leaked a private path value");
});

test("course overview adds published handbook references without duplicating existing links", () => {
  const courseId = "8e98ccde-c669-4d0a-95ca-a0585a639456";
  const citedId = "aac92b7b-5b3c-44ad-b436-42dff093179a";
  const otherId = "0da33028-2a07-4b73-bea4-4eb74b02d261";
  const guideId = "handbook-nekywqk5giak28k8cwpcoqkanjb";
  const guideUrl = `https://nkustudy.top/guides/${guideId}`;
  const existing = `原简介\n\n[计密网生存手册](${guideUrl}#chapter)`;
  const service = new PublicApiService({
    readManifest: () => ({ courses: [
      { uid: courseId, title: "人工智能导论", summary: "原简介", sections: [] },
      { uid: citedId, title: "离散数学（计算机学院）", summary: existing, sections: [] },
      { uid: otherId, title: "离散数学", summary: "软件学院简介", sections: [] },
    ] }),
    readReviews: () => ({ reviews: [] }),
    readHome: () => ({}),
    reviewSubmissionService: {},
    learningCompass: { searchItems: () => [{ id: guideId }] },
  });
  const detail = service.course(courseId);
  assert.equal(detail.summary, "原简介");
  assert.match(detail.description, /^原简介\n\n生存手册「大二上 · 人工智能导论」/);
  assert.ok(detail.description.includes(`[学习指南针 · 计密网生存手册](${guideUrl}/)`));
  assert.match(detail.description, /\[飞书原文\]\(https:\/\/nankai\.feishu\.cn\/wiki\//);
  assert.equal(service.course(citedId).description, existing);
  assert.equal(service.course(otherId).description, "软件学院简介");
});

test("course search, pagination, and bounds are deterministic", () => {
  const { service } = fixture();
  assert.equal(service.courses(new URLSearchParams("q=张老师")).items[0].id, uidA);
  assert.equal(service.courses(new URLSearchParams("page=2&page_size=1")).items.length, 1);
  assert.throws(() => service.courses(new URLSearchParams("page=0")), /分页参数/);
  assert.throws(() => service.courses(new URLSearchParams("page_size=101")), /分页参数/);
  assert.throws(() => service.course("missing"), /课程不存在/);
});

test("complete search index exposes four whitelisted result types with a stable version", () => {
  const { service } = fixture();
  const first = service.searchIndex();
  const second = service.searchIndex();
  assert.equal(first.version, second.version);
  assert.equal(first.generated_at, "2026-08-16T04:00:00.000Z");
  assert.deepEqual([...new Set(first.items.map((item) => item.type))], ["course", "teacher", "resource", "guide"]);
  const course = first.items.find((item) => item.type === "course" && item.id === uidA);
  assert.equal(course.short_name, "中文");
  assert.deepEqual(course.aliases, ["中文课"]);
  const teacher = first.items.find((item) => item.type === "teacher");
  assert.equal(teacher.name, "张老师");
  assert.deepEqual(teacher.related_course_ids, [uidA]);
  const resource = first.items.find((item) => item.type === "resource");
  assert.equal(resource.course_id, uidA);
  assert.equal(Object.hasOwn(resource, "download_url"), false);
  const keys = collectObjectKeys(first);
  for (const forbidden of ["basePath", "path", "source", "resourceRoot", "ipHash", "userAgent"]) assert.equal(keys.has(forbidden), false);
});

test("verified teaching assignments surface in search without creating ratings or review groups", () => {
  const teachingRoster = {
    department: "软件学院",
    term: "2026–2027 学年第一学期",
    updated_at: "2026-11-22T00:00:00+08:00",
    courses: [
      { name: "中文课程", course_id: uidA, teachers: ["张老师", "胡老师"] },
      { name: "另一课程", course_id: uidB, teachers: ["胡老师"] },
      { name: "目录课", teachers: ["张老师", "陆老师"] },
      { name: "未上架课程", course_id: "missing", teachers: ["陆老师"] },
    ],
  };
  const { service } = fixture({ teachingRoster });
  const index = service.searchIndex();
  const teachers = index.items.filter((item) => item.type === "teacher");
  assert.equal(teachers.length, 3);
  assert.equal(index.generated_at, "2026-11-21T16:00:00.000Z");
  assert.deepEqual(teachers.find((item) => item.name === "张老师").related_course_ids, [uidA]);
  const linkedTeacher = teachers.find((item) => item.name === "胡老师");
  assert.deepEqual(linkedTeacher.related_course_ids, [uidA, uidB]);
  assert.equal(linkedTeacher.subtitle, "");
  assert.equal(linkedTeacher.search_text, "胡老师");
  const catalogOnly = teachers.find((item) => item.name === "陆老师");
  assert.deepEqual(catalogOnly.related_course_ids, []);
  assert.equal(catalogOnly.subtitle, "");
  assert.equal(catalogOnly.search_text, "陆老师");
  assert.deepEqual(index.items.find((item) => item.type === "course" && item.id === uidA).teachers, ["张老师", "胡老师"]);
  assert.equal(service.courses(new URLSearchParams("q=胡老师")).total, 2);
  assert.deepEqual(service.course(uidB).teachers, ["胡老师"]);
  assert.deepEqual(service.course(uidB).ratings, { average: null, count: 0, show_aggregate: false });
  assert.deepEqual(service.course(uidB).teacher_groups, []);
  assert.equal(service.course(uidA).ratings.average, 5);
  assert.equal(service.course(uidA).ratings.count, 1);
  assert.equal(service.reviewGroups().total, 2);
});

test("guide list and detail validate categories and expose sections/sources", () => {
  const { service } = fixture();
  const list = service.guides(new URLSearchParams("category=course-study&page=1&page_size=20"));
  assert.equal(list.total, 1);
  assert.deepEqual(list.facets.categories, [{ value: "course-study", label: "选课与修读", order: 1, count: 1 }]);
  assert.equal(list.items[0].id, "course-study-guide");
  assert.equal(list.items[0].category_label, "选课与修读");
  const detail = service.guide("course-study-guide");
  assert.equal(detail.sections[0].body, "登录选课系统。");
  assert.equal(detail.sources[0].file_url.startsWith("https://resources.nkustudy.top/guide-sources/"), true);
  assert.equal(Object.hasOwn(detail, "steps"), false, "旧 steps 字段必须移除");
  assert.equal(Object.hasOwn(detail, "source_title"), false, "旧 source_title 字段必须移除");
  assert.throws(() => service.guides(new URLSearchParams("category=life")), /指南分类无效/);
  assert.throws(() => service.guide("missing"), /指南不存在/);
});

test("review groups use website courseTitle + teacher and preserve unmatched groups", () => {
  const { service } = fixture();
  const groups = service.reviewGroups();
  assert.equal(groups.total, 2);
  const matched = groups.items.find((group) => group.matched);
  const unmatched = groups.items.find((group) => !group.matched);
  assert.equal(matched.course_id, uidA);
  assert.equal(matched.teacher_name, "张老师");
  assert.equal(unmatched.course_id, null);
  assert.equal(unmatched.course_name, "历史未匹配课程");
  const detail = service.reviewGroup(unmatched.group_key);
  assert.equal(detail.items.length, 1);
  // score_excluded：管理员标记的「不计入均分」，公开 DTO 需带出以便客户端识别；其余字段保持白名单不变。
  assert.deepEqual(Object.keys(detail.items[0]).sort(), ["body", "created_at", "helpful_count", "id", "rating", "score_excluded", "tags", "teacher_name", "viewer_reaction"]);
  assert.equal(detail.items[0].score_excluded, false);
  assert.throws(() => service.reviewGroup("missing"), /评价分组不存在/);
});

test("resource URLs are HTTPS, segment encoded, origin constrained, and path-free", () => {
  const { service } = fixture();
  const first = service.resources(uidA).items[0];
  assert.equal(first.download_url, "https://resources.nkustudy.top/resources/%E5%A4%A7%E4%B8%80%E4%B8%8B/%E9%80%9A%E8%AF%86%E9%80%89%E4%BF%AE%E8%AF%BE/%E4%B8%AD%E6%96%87%E8%AF%BE%E7%A8%8B/%E8%AF%95%E9%A2%98%20%E4%B8%80.pdf");
  assert.equal(first.size_label, "2.0 KB");
  assert.equal(Object.hasOwn(first, "path"), false);
  assert.equal(first.id.length, 24);
  const wrongOrigin = fixture().service;
  wrongOrigin.publicResourceOrigin = "https://cdn.example.invalid";
  assert.throws(() => wrongOrigin.resources(uidA), /configured HTTPS public resource origin/);
});

test("mini-program review body maps into the shared submission service", async () => {
  const { service, submissions } = fixture();
  service.assertReviewAttempt("actor");
  const result = await service.submitReview({ course_id: uidA, teacher: "张老师", rating: 5, tags: ["讲解清晰"], body: "足够长的课程评价正文内容。", anonymous: true }, { clientIp: "actor", userAgent: "wx" });
  assert.deepEqual(result, { submitted: true, accepted: true, pending: true });
  assert.equal(submissions[0].attempt, "actor");
  assert.equal(submissions[1].input.courseTitle, "中文课程");
  assert.equal(submissions[1].input.content, "足够长的课程评价正文内容。");
  assert.equal(Object.hasOwn(submissions[1].input, "anonymous"), false);
});

test("mini-program can review a historical group by exact course_title", async () => {
  const { service, submissions } = fixture();
  service.assertReviewAttempt("actor2");
  const result = await service.submitReview({ course_title: "历史未匹配课程", teacher: "李老师", rating: 4, body: "给历史课程组的新的评价内容。" }, { clientIp: "actor2", userAgent: "wx" });
  assert.deepEqual(result, { submitted: true, accepted: true, pending: true });
  assert.equal(submissions[1].input.courseTitle, "历史未匹配课程");
  await assert.rejects(() => service.submitReview({ course_title: "不存在的课程名", teacher: "张老师", rating: 5, body: "随便写的正文。" }, { clientIp: "actor2", userAgent: "wx" }), (error) => error.code === "REVIEW_GROUP_NOT_FOUND");
});

test("my feedback list carries admin replies for logged-in submitters", () => {
  const { service } = fixture();
  const mine = service.getMyFeedback(7);
  assert.equal(mine.total, 1);
  assert.equal(mine.items[0].reply, "已添加该课程。");
  assert.equal(mine.items[0].repliedAt, "2026-08-28T00:00:00Z");
  const anonymous = service.getMyFeedback(99);
  assert.equal(anonymous.total, 0);
});

test("review groups merge punctuation variants and resolve catalog aliases", async () => {
  const { buildReviewGroups } = await import("../server/public-api-dto.mjs");
  const manifest = { courses: [{ id: "c1", uid: "u1", title: "光、视觉与艺术" }] };
  const reviewData = {
    reviews: [
      { id: "r1", courseTitle: "光、视觉与艺术", teacher: "张三", rating: 5, content: "a", status: "approved", createdAt: "2026-01-01" },
      { id: "r2", courseTitle: "光，视觉与艺术", teacher: "张三", rating: 4, content: "b", status: "approved", createdAt: "2026-01-02" },
      { id: "r3", courseTitle: "人工智能与创新 （C++）", teacher: "李四", rating: 5, content: "c", status: "approved", createdAt: "2026-01-03" },
      { id: "r4", courseTitle: "人工智能与创新（C++）", teacher: "李四", rating: 3, content: "d", status: "approved", createdAt: "2026-01-04" },
    ],
  };
  const groups = buildReviewGroups(manifest, normalizeReviewsDocument(reviewData));
  assert.equal(groups.length, 2, "punctuation variants merge into one group each");
  const guang = groups.find((g) => g.courseTitle === "光、视觉与艺术");
  assert.equal(guang.reviews.length, 2);
  assert.equal(guang.course?.id, "c1", "direct title attaches the course");

  // 目录别名解析挂接
  const fakeCatalog = { find: (name) => (name.includes("视觉") ? { name: "光、视觉与艺术", aliases: [] } : null) };
  const manifest2 = { courses: [{ id: "c2", uid: "u2", title: "光、视觉与艺术" }] };
  const reviewData2 = { reviews: [{ id: "r5", courseTitle: "光，视觉与艺术", teacher: "王五", rating: 5, content: "e", status: "approved", createdAt: "2026-01-05" }] };
  const groups2 = buildReviewGroups(manifest2, normalizeReviewsDocument(reviewData2), fakeCatalog);
  assert.equal(groups2[0].course?.id, "c2", "catalog alias resolution attaches unmatched titles");
});

test("about() returns sanitized about-page content for the mini-program", () => {
  const manifest = { resourceRoot: "https://resources.nkustudy.top/resources/", courses: [] };
  const reviews = { version: 1, rules: {}, reviews: [] };
  const reviewSubmissionService = { assertAttempt() {}, async submit() { return { pending: true, reviewId: "synthetic-submitted" }; } };
  const make = (readAbout) => new PublicApiService({
    readManifest: () => structuredClone(manifest),
    readReviews: () => structuredClone(reviews),
    readHome: () => ({}),
    readAbout,
    reviewSubmissionService,
  });
  const data = make(() => ({ title: "关于 NKUStudy", content: "# 简介" + String.fromCharCode(10) + "正文内容", updated: "2026-09-18" })).about();
  assert.equal(data.title, "关于 NKUStudy");
  assert.equal(data.content.includes("正文内容"), true);
  assert.equal(data.updated, "2026-09-18");

  assert.throws(() => make(null).about(), /关于页暂未配置/);
  const oversized = make(() => ({ title: "T".repeat(300), content: "X".repeat(7000), updated: "" })).about();
  assert.equal(oversized.title.length, 120);
  assert.equal(oversized.content.length, 6000);
});
