import { createHash, randomBytes } from "node:crypto";
import { formatTimeExpire, jsapiPrepay, miniPayParams, nativePrepay } from "./wxpay-v3.mjs";
import { orderTimeoutMs } from "./donate-pay-store.mjs";
import { normalizeRecords as normalizeDonateRecords } from "./donate-records.mjs";
import { PublicApiError } from "./public-api-errors.mjs";
import { createDefaultLearningCompassService } from "./learning-compass-service.mjs";
import { SnapshotCache } from "./snapshot-cache.mjs";
import handbookReferences from "./data/course-handbook-references.json" with { type: "json" };
import { normalizeReviewsDocument } from "./moderation-model.mjs";
import { publicMpAnnouncements } from "./mp-announcements-model.mjs";
import {
  buildResourceUrl,
  buildReviewGroups,
  isVisibleCourseMetaTag,
  publicCourseDto,
  publicResourceDto,
  publicReviewGroupDto,
  teacherId,
} from "./public-api-dto.mjs";

const courseHandbooks = new Map(handbookReferences.flatMap(({ courses, ...handbook }) =>
  Object.entries(courses).map(([courseId, section]) => [courseId, { ...handbook, section }])
));

function queryText(value, max = 120) {
  return String(value ?? "").trim().normalize("NFKC").slice(0, max);
}

function positiveInteger(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === null || value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(String(value))) throw new PublicApiError(400, "分页参数必须为正整数。", "INVALID_PAGINATION");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new PublicApiError(400, "分页参数超出允许范围。", "INVALID_PAGINATION");
  }
  return number;
}

function matches(value, expected) {
  return !expected || String(value ?? "").normalize("NFKC") === expected;
}

function uniqueStrings(values) {
  return [...new Set(values.map((value) => queryText(value)).filter(Boolean))];
}

function generatedAt(values) {
  const timestamps = values.map((value) => Date.parse(String(value || ""))).filter(Number.isFinite);
  return timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : "";
}

// 下载地址接口用：path 只接受公开直链本身或去掉域名后的路径，保持与 download_url 相同的百分号编码。
const DOWNLOAD_PATH_MAX = 2048;

function decodeOnce(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** 把请求里的 path 归一化为可与公开直链比较的形式；无法识别返回空串。 */
function requestedResourcePath(value, configuredOrigin) {
  if (typeof value !== "string" || !value || value.length > DOWNLOAD_PATH_MAX) return "";
  let text = value;
  if (/^https?:\/\//i.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch {
      return "";
    }
    if (url.origin !== new URL(configuredOrigin).origin || url.search || url.hash) return "";
    text = url.pathname;
  }
  return text.replace(/^\/+/, "");
}

/** 可见文件在下载地址接口中的两种可比较形式：公开直链里的编码路径，以及解码后的 R2 对象 key。 */
function downloadTargetOf({ manifest, course, file, configuredOrigin }) {
  const { downloadUrl } = buildResourceUrl({ manifest, course, file, configuredOrigin });
  const encodedPath = new URL(downloadUrl).pathname.replace(/^\/+/, "");
  return { publicUrl: downloadUrl, encodedPath, key: decodeOnce(encodedPath) };
}

function indexItemBase({ id, type, name, shortName = "", aliases = [], tags = [], teachers = [], searchText = "", subtitle = "" }) {
  const typeLabels = { course: "课", teacher: "师", resource: "资", guide: "指" };
  return {
    id,
    type,
    type_label: typeLabels[type],
    badge: typeLabels[type],
    name: queryText(name, 500),
    short_name: queryText(shortName, 80),
    aliases: uniqueStrings(aliases).slice(0, 20),
    tags: uniqueStrings(tags).slice(0, 30),
    teachers: uniqueStrings(teachers).slice(0, 50),
    search_text: queryText(searchText, 4000),
    subtitle: queryText(subtitle, 500),
  };
}

export class PublicApiService {
  #snapshotCache = null;
  #rosterTeachersByCourse = new Map();

  constructor({ readManifest, readReviews, readSnapshotVersion = null, snapshotCacheTtlMs = 3_000, snapshotCacheNow = undefined, readHome, readAbout = null, readDonate = null, donatePayReady = null, donatePayStore = null, donateOrderStore = null, notifyBase = "", wxpayFetch = undefined, learningCompass = null, guideAssistant = null, readVisitStats = () => null, readFeedback = null, readMpAnnouncements = null, courseCatalog = null, teachingRoster = null, reviewSubmissionService, publicResourceOrigin = "https://resources.nkustudy.top", guideCorrectionUrl = "", assertMpAuthAttempt = () => true, assertDownloadUrlAttempt = () => true, mpAuthService = null, serviceRateLimiter = null } = {}) {
    if (!readManifest || !readReviews || !readHome || !reviewSubmissionService) {
      throw new Error("PublicApiService dependencies are required.");
    }
    this.mpAuthService = mpAuthService;
    this.serviceRateLimiter = serviceRateLimiter;
    this.readManifest = readManifest;
    this.readReviews = readReviews;
    this.readHome = readHome;
    this.readAbout = readAbout;
    this.readDonate = readDonate;
    this.donatePayReady = donatePayReady || (() => false);
    this.donatePayStore = donatePayStore;
    this.donateOrderStore = donateOrderStore;
    this.notifyBase = String(notifyBase || "").replace(/\/+$/, "");
    this.wxpayFetch = wxpayFetch;
    this.learningCompass = learningCompass || createDefaultLearningCompassService();
    this.guideAssistant = guideAssistant;
    this.readVisitStats = readVisitStats;
    this.readFeedback = readFeedback || (() => ({ items: [] }));
    this.readMpAnnouncements = readMpAnnouncements;
    this.courseCatalog = courseCatalog;
    this.teachingRoster = teachingRoster;
    for (const { course_id: courseId, teachers } of teachingRoster?.courses ?? []) {
      if (!courseId) continue;
      const names = this.#rosterTeachersByCourse.get(courseId) ?? [];
      this.#rosterTeachersByCourse.set(courseId, [...names, ...teachers]);
    }
    this.reviewSubmissionService = reviewSubmissionService;
    this.publicResourceOrigin = publicResourceOrigin;
    this.guideCorrectionUrl = guideCorrectionUrl;
    this.assertMpAuthAttempt = assertMpAuthAttempt;
    this.assertDownloadUrlAttempt = assertDownloadUrlAttempt;
    if (readSnapshotVersion) {
      this.#snapshotCache = new SnapshotCache({
        readVersion: () => [readSnapshotVersion(), this.courseCatalog?.courses, this.learningCompass],
        ttlMs: snapshotCacheTtlMs,
        now: snapshotCacheNow,
        load: () => structuredClone(this.#loadSnapshot()),
      });
    }
  }

  #courseDto(course, groups, manifest) {
    return publicCourseDto(course, groups, manifest, this.#rosterTeachersByCourse.get(course.uid));
  }

  #loadSnapshot({ viewerId = null } = {}) {
    const manifest = this.readManifest();
    const reviewData = normalizeReviewsDocument(this.readReviews());
    if (!manifest || !Array.isArray(manifest.courses)) throw new Error("Runtime course data is unavailable.");
    const groups = buildReviewGroups(manifest, reviewData, this.courseCatalog, { viewerId });
    return { manifest, reviewData, groups };
  }

  snapshot({ viewerId = null, force = false } = {}) {
    if (!this.#snapshotCache) return { ...this.#loadSnapshot({ viewerId }), learningCompass: this.learningCompass };
    // Group DTOs contain nested arrays and references to courses/catalog entries.
    // Detach them before callers can mutate them or add a viewer's reaction.
    const cached = this.#snapshotCache.get({ force });
    const data = structuredClone(viewerId ? { manifest: cached.manifest, reviewData: cached.reviewData } : cached);
    if (viewerId) data.groups = structuredClone(buildReviewGroups(data.manifest, data.reviewData, this.courseCatalog, { viewerId }));
    return { ...data, learningCompass: this.learningCompass };
  }

  invalidateSnapshot() {
    this.#snapshotCache?.invalidate();
  }

  health() {
    this.snapshot({ force: true });
    return { status: "ok" };
  }

  /** 关于页公开数据：与网页关于页同一数据源（后台"关于页面管理"），markdown 正文。 */
  about() {
    const about = this.readAbout?.();
    if (!about || typeof about !== "object") throw new PublicApiError(503, "关于页暂未配置。", "ABOUT_NOT_CONFIGURED");
    return {
      title: String(about.title || "NKUStudy").slice(0, 120),
      content: String(about.content || "").slice(0, 6000),
      updated: String(about.updated || "").slice(0, 40),
    };
  }

  /** 捐助页公开数据：文案与预设金额来自后台"捐助页面管理"；pay_enabled 提示小程序支付是否可用。 */
  donate() {
    const donate = this.readDonate?.();
    if (!donate || typeof donate !== "object") throw new PublicApiError(503, "捐助页暂未配置。", "DONATE_NOT_CONFIGURED");
    const amounts = (Array.isArray(donate.amounts) ? donate.amounts : [])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= 1 && value <= 10000)
      .slice(0, 6);
    return {
      title: String(donate.title || "捐助支持").slice(0, 120),
      content: String(donate.content || "").slice(0, 6000),
      amounts: [...new Set(amounts)].sort((a, b) => a - b),
      records: normalizeDonateRecords(Array.isArray(donate.records) ? donate.records : []),
      pay_enabled: this.donatePayReady(),
    };
  }

  /**
   * 小程序公告：后台「内容管理 → 小程序公告」保存的内容，与 /api/v1/home 的 announcement、网站公告都是不同的数据。
   * 只含已发布的公告，发布时间新的在前；popup 只标在当前应弹出的那一条上（见 publicMpAnnouncements）。
   * revision 是 items 的内容哈希（与搜索索引的 version 同一种写法），内容不变则不变。
   */
  mpAnnouncements({ now = Date.now() } = {}) {
    const items = publicMpAnnouncements(this.readMpAnnouncements?.(), { now });
    return { revision: createHash("sha256").update(JSON.stringify(items), "utf8").digest("base64url").slice(0, 24), items };
  }

  /** 小程序捐助下单：JSAPI v3，返回 wx.requestPayment 所需参数；订单先落库 pending，回调置 paid，超时未付由定时任务关单。 */
  async createDonateOrder(user, amount, { nickname = "", remark = "" } = {}) {
    if (!this.donatePayStore || !this.donateOrderStore) throw new PublicApiError(503, "支付功能暂未开通，正在接入中。", "DONATE_PAY_NOT_CONFIGURED");
    const config = this.donatePayStore.config();
    const openid = this.mpAuthService?.getOpenid?.(user.id);
    if (!openid) throw new PublicApiError(400, "当前账号缺少微信支付身份，请重新登录后再试。", "OPENID_MISSING");
    const amountTotal = Math.round(Number(amount) * 100);
    if (!Number.isSafeInteger(amountTotal) || amountTotal < 100 || amountTotal > 1000000) {
      throw new PublicApiError(400, "捐助金额需在 1-10000 元之间。", "INVALID_DONATE_AMOUNT");
    }
    // 商户单号、本地失效时间与微信侧 time_expire 取同一份"现在"，保证两侧超时一致
    const now = Date.now();
    const expireAt = now + orderTimeoutMs(config.orderTimeoutMinutes);
    const outTradeNo = `DON${now}${randomBytes(4).toString("hex").toUpperCase()}`;
    let prepayId;
    try {
      prepayId = await jsapiPrepay({
        fetchImpl: this.wxpayFetch,
        config,
        appid: config.appid,
        description: "NKUStudy 捐助支持",
        outTradeNo,
        amountTotal,
        openid,
        notifyUrl: `${this.notifyBase}/api/v1/donate/notify`,
        timeExpire: formatTimeExpire(expireAt),
      });
    } catch (error) {
      console.error(`[donate] prepay failed: ${error.message} ${error.detail || ""}`);
      throw new PublicApiError(502, "支付下单失败，请稍后重试。", "DONATE_PREPAY_FAILED");
    }
    this.donateOrderStore.create({ outTradeNo, userId: user.id, amountTotal, nickname, remark, source: "jsapi", now, expireAt });
    return miniPayParams({ appid: config.appid, prepayId, privateKeyPem: config.privateKey });
  }

  /** 网页端 Native 扫码捐助：无需登录/openid，返回 code_url 由前端渲染二维码；同一回调入账，超时未付由定时任务关单。 */
  async createDonateOrderNative({ userId = 0, amount, nickname = "", remark = "" } = {}) {
    if (!this.donatePayStore || !this.donateOrderStore) throw new PublicApiError(503, "支付功能暂未开通，正在接入中。", "DONATE_PAY_NOT_CONFIGURED");
    const config = this.donatePayStore.config();
    const amountTotal = Math.round(Number(amount) * 100);
    if (!Number.isSafeInteger(amountTotal) || amountTotal < 100 || amountTotal > 1000000) {
      throw new PublicApiError(400, "捐助金额需在 1-10000 元之间。", "INVALID_DONATE_AMOUNT");
    }
    // 商户单号、本地失效时间与微信侧 time_expire 取同一份"现在"，保证两侧超时一致
    const now = Date.now();
    const expireAt = now + orderTimeoutMs(config.orderTimeoutMinutes);
    const outTradeNo = `DON${now}${randomBytes(4).toString("hex").toUpperCase()}`;
    let codeUrl;
    try {
      codeUrl = await nativePrepay({ config, description: "NKUStudy 捐助支持", outTradeNo, amountTotal, notifyUrl: `${this.notifyBase}/api/v1/donate/notify`, timeExpire: formatTimeExpire(expireAt), fetchImpl: this.wxpayFetch });
    } catch (error) {
      console.error(`[donate] native prepay failed: ${error.message} ${error.detail || ""}`);
      throw new PublicApiError(502, "支付下单失败，请稍后重试。", "DONATE_PREPAY_FAILED");
    }
    this.donateOrderStore.create({ outTradeNo, userId: Number(userId) || 0, amountTotal, nickname, remark, source: "native", now, expireAt });
    return { code_url: codeUrl, out_trade_no: outTradeNo, amount };
  }

  /** 网页端轮询订单状态（随机单号仅发起人可见）：pending 待支付 / paid 已支付 / closed 超时未付已关闭。 */
  donateOrderStatus(outTradeNo) {
    if (!this.donateOrderStore) throw new PublicApiError(503, "支付功能暂未开通。", "DONATE_PAY_NOT_CONFIGURED");
    const order = this.donateOrderStore.get(String(outTradeNo || "").slice(0, 40));
    if (!order) throw new PublicApiError(404, "订单不存在。", "DONATE_ORDER_NOT_FOUND");
    return { status: order.status, amount: order.amount_total / 100 };
  }

  home() {
    const { manifest, groups } = this.snapshot();
    const home = this.readHome();
    if (!home || typeof home !== "object") throw new Error("Runtime home data is unavailable.");
    const courses = manifest.courses.map((course) => this.#courseDto(course, groups, manifest));
    const hotCourses = [...courses]
      .sort((left, right) => right.review_count - left.review_count || right.resource_count - left.resource_count || left.name.localeCompare(right.name, "zh-CN"))
      .slice(0, 6);
    const tagsByCourseId = new Map(courses.map(({ id, tags }) => [id, tags]));
    const latestUpdates = [...manifest.courses]
      .sort((left, right) => String(right.updated || "").localeCompare(String(left.updated || "")) || left.title.localeCompare(right.title, "zh-CN"))
      .slice(0, 8)
      .map((course) => ({
        id: course.uid,
        title: String(course.title || "").slice(0, 120),
        summary: String(course.summary || "").slice(0, 500),
        updated: String(course.updated || "").slice(0, 80),
        tags: tagsByCourseId.get(course.uid) ?? [],
      }));
    const submissionOptions = (this.reviewSubmissionService.readRules?.().submissionOptions ?? {});
    return {
      announcement: String(home.announcement || "").trim().slice(0, 2000),
      hot_courses: hotCourses,
      latest_updates: latestUpdates,
      trending: this.trending(manifest),
      review_submission: {
        allow_custom_course: submissionOptions.allowCustomCourse === true,
        allow_custom_teacher: submissionOptions.allowCustomTeacher !== false,
        min_length: Math.max(1, Number(this.reviewSubmissionService.readRules?.().minLength ?? 12)),
        hint: this.reviewSubmissionService.submissionHint?.() || "",
        submission_open: this.reviewSubmissionService.readRules?.().submissionOpen !== false,
        moderation_required: this.reviewSubmissionService.readRules?.().moderationRequired === true,
      },
    };
  }

  // 按最近 30 天课程详情页访问量取 TOP10，无访问数据时回退为空列表。
  trending(manifest) {
    const stats = this.readVisitStats ? this.readVisitStats() : null;
    const pages = stats?.pages;
    if (!pages || typeof pages !== "object") return [];
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const visits = new Map();
    for (const [path, item] of Object.entries(pages)) {
      const name = (() => {
        try {
          return decodeURIComponent(String(path)).replace(/\/+$/, "").split("/")[2];
        } catch {
          return "";
        }
      })();
      if (!name) continue;
      let count = 0;
      for (const [day, value] of Object.entries(item?.days || {})) {
        if (day >= cutoff) count += Number(value || 0);
      }
      if (count > 0) visits.set(name, (visits.get(name) || 0) + count);
    }
    if (!visits.size) return [];
    const courses = [...manifest.courses];
    return [...visits.entries()]
      .map(([name, count]) => {
        const course = courses.find((item) => String(item.title) === name || String(item.id) === name);
        if (!course) return null;
        return {
          id: course.uid,
          title: String(course.title || "").slice(0, 120),
          visits: count,
          resource_count: (course.sections || []).reduce((sum, section) => sum + (section.files || []).length, 0),
          review_count: Number(course.reviewCount || course.review_count || 0),
        };
      })
      .filter(Boolean)
      .sort((left, right) => right.visits - left.visits)
      .slice(0, 10);
  }

  courses(searchParams) {
    const { manifest, groups } = this.snapshot();
    const page = positiveInteger(searchParams.get("page"), 1, { max: 1_000_000 });
    const pageSize = positiveInteger(searchParams.get("page_size"), 20, { max: 100 });
    const q = queryText(searchParams.get("q"), 200).toLocaleLowerCase("zh-CN");
    const term = queryText(searchParams.get("term"));
    const group = queryText(searchParams.get("group"));
    const tag = queryText(searchParams.get("tag"));
    const assessment = queryText(searchParams.get("assessment"));

    const allDtos = manifest.courses.map((course) => this.#courseDto(course, groups, manifest));
    const filtered = allDtos.filter((course) => {
      const haystack = [course.name, course.short_name, ...course.aliases, course.summary, course.term, course.group, course.assessment, ...course.tags, ...course.teachers].join("\n").normalize("NFKC").toLocaleLowerCase("zh-CN");
      return (!q || haystack.includes(q))
        && matches(course.term, term)
        && matches(course.group, group)
        && (!tag || course.tags.includes(tag))
        && matches(course.assessment, assessment);
    }).sort((left, right) => left.term.localeCompare(right.term, "zh-CN") || left.group.localeCompare(right.group, "zh-CN") || left.name.localeCompare(right.name, "zh-CN") || left.id.localeCompare(right.id));

    const facets = {
      groups: [...new Set(manifest.courses.filter((course) => isVisibleCourseMetaTag(manifest, course, course.group)).map((course) => queryText(course.group)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN")),
      terms: [...new Set(manifest.courses.filter((course) => isVisibleCourseMetaTag(manifest, course, course.term)).map((course) => queryText(course.term)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN")),
      tags: [...new Set(allDtos.flatMap((course) => course.tags))].sort((a, b) => a.localeCompare(b, "zh-CN")),
      assessments: [...new Set(manifest.courses.filter((course) => isVisibleCourseMetaTag(manifest, course, course.assessment)).map((course) => queryText(course.assessment)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN")),
    };
    const offset = (page - 1) * pageSize;
    return { items: filtered.slice(offset, offset + pageSize), total: filtered.length, page, page_size: pageSize, facets };
  }

  course(courseUid) {
    const { manifest, groups } = this.snapshot();
    const course = manifest.courses.find((item) => item.uid === courseUid);
    if (!course) throw new PublicApiError(404, "课程不存在。", "COURSE_NOT_FOUND");
    const detail = this.#courseDto(course, groups, manifest);
    const handbook = courseHandbooks.get(courseUid);
    if (!handbook || !this.learningCompass.searchItems().some(({ id }) => id === handbook.guideId)) return detail;
    const guideUrl = `https://nkustudy.top/guides/${handbook.guideId}`;
    if (["/", ")", "?", "#"].some((suffix) => detail.description.includes(guideUrl + suffix))) return detail;
    const guideLink = `[学习指南针 · ${handbook.label}](${guideUrl}/)`;
    const sourceLink = detail.description.includes(handbook.sourceUrl) ? "" : ` · [飞书原文](${handbook.sourceUrl})`;
    detail.description = [
      detail.description,
      `生存手册「${handbook.section}」收录了学生修读经验，可供学习与复习参考。`,
      guideLink + sourceLink,
    ].filter(Boolean).join("\n\n");
    return detail;
  }

  resources(courseUid) {
    const { manifest } = this.snapshot();
    const course = manifest.courses.find((item) => item.uid === courseUid);
    if (!course) throw new PublicApiError(404, "课程不存在。", "COURSE_NOT_FOUND");
    const items = [];
    for (const section of course.sections || []) {
      for (const file of section.files || []) {
        if (String(file.path || "").split("/").at(-1)?.toLowerCase() === ".openlist") continue;
        items.push(publicResourceDto({ manifest, course, section, file, configuredOrigin: this.publicResourceOrigin }));
      }
    }
    items.sort((left, right) => left.section.localeCompare(right.section, "zh-CN") || left.title.localeCompare(right.title, "zh-CN") || left.id.localeCompare(right.id));
    return { course_id: course.uid, items, total: items.length };
  }

  /**
   * 下载地址接口的目标校验：课程必须存在，且 path 必须与该课程某个可见文件的公开直链完全一致，
   * 因此调用方无法把它当成任意 R2 key 的签名机。只返回公开直链与解码后的 R2 对象 key。
   * path 接受公开直链本身，或去掉域名后的路径（保留 download_url 中的百分号编码）。
   */
  downloadTarget(courseUid, requestedPath) {
    const { manifest } = this.snapshot();
    const course = manifest.courses.find((item) => item.uid === courseUid);
    if (!course) throw new PublicApiError(404, "课程不存在。", "COURSE_NOT_FOUND");
    const requested = requestedResourcePath(requestedPath, this.publicResourceOrigin);
    if (!requested) throw new PublicApiError(404, "文件不存在。", "RESOURCE_NOT_FOUND");
    const targets = [];
    for (const section of course.sections || []) {
      for (const file of section.files || []) {
        if (String(file.path || "").split("/").at(-1)?.toLowerCase() === ".openlist") continue;
        targets.push(downloadTargetOf({ manifest, course, file, configuredOrigin: this.publicResourceOrigin }));
      }
    }
    // 先按直链中的编码形式精确匹配，再按解码后的对象 key 匹配；两种形式都不会做前缀或模糊匹配。
    const target = targets.find((item) => item.encodedPath === requested) || targets.find((item) => item.key === requested);
    if (!target) throw new PublicApiError(404, "文件不存在。", "RESOURCE_NOT_FOUND");
    return { publicUrl: target.publicUrl, key: target.key };
  }

  searchIndex() {
    const { manifest, groups, learningCompass } = this.snapshot();
    const coursesById = new Map(manifest.courses.map((course) => [course.uid, course]));
    const courseDtos = new Map(manifest.courses.map((course) => [course.uid, this.#courseDto(course, groups, manifest)]));
    const items = [];

    for (const course of manifest.courses) {
      const dto = courseDtos.get(course.uid);
      items.push(indexItemBase({
        id: dto.id,
        type: "course",
        name: dto.name,
        shortName: dto.short_name,
        aliases: dto.aliases,
        tags: dto.tags,
        teachers: dto.teachers,
        searchText: [dto.summary, dto.term, dto.group, dto.assessment].join(" "),
        subtitle: [dto.group, dto.term].filter(Boolean).join(" · "),
      }));
    }

    const teachers = new Map();
    const entryFor = (name) => {
      const key = queryText(name, 80);
      if (!teachers.has(key)) teachers.set(key, { name, courseIds: new Set(), fromRoster: false });
      return teachers.get(key);
    };
    for (const group of groups) {
      if (!group.course || !group.teacher) continue;
      entryFor(group.teacher).courseIds.add(group.course.uid);
    }
    for (const { course_id: courseId, teachers: names } of this.teachingRoster?.courses ?? []) {
      for (const teacherName of names) {
        const teacher = entryFor(teacherName);
        teacher.fromRoster = true;
        if (coursesById.has(courseId)) teacher.courseIds.add(courseId);
      }
    }
    for (const teacher of teachers.values()) {
      const relatedCourseIds = [...teacher.courseIds].sort();
      const relatedNames = teacher.fromRoster ? [] : relatedCourseIds.map((id) => coursesById.get(id)?.title).filter(Boolean);
      items.push({
        ...indexItemBase({
          id: teacherId(teacher.name),
          type: "teacher",
          name: teacher.name,
          teachers: [teacher.name],
          searchText: [teacher.name, ...new Set(relatedNames)].join(" "),
          subtitle: teacher.fromRoster ? "" : `相关课程 ${relatedCourseIds.length} 门`,
        }),
        related_course_ids: relatedCourseIds,
      });
    }

    for (const course of manifest.courses) {
      const courseDto = courseDtos.get(course.uid);
      for (const section of course.sections || []) {
        for (const file of section.files || []) {
          if (String(file.path || "").split("/").at(-1)?.toLowerCase() === ".openlist") continue;
          const resource = publicResourceDto({ manifest, course, section, file, configuredOrigin: this.publicResourceOrigin });
          items.push({
            ...indexItemBase({
              id: resource.id,
              type: "resource",
              name: resource.title,
              tags: [resource.type, ...courseDto.tags],
              teachers: courseDto.teachers,
              searchText: [resource.description, resource.type, resource.course_name, resource.term_label].join(" "),
              subtitle: [resource.course_name, resource.type].filter(Boolean).join(" · "),
            }),
            course_id: resource.course_id,
            course_name: resource.course_name,
            resource_type: resource.type,
            term_label: resource.term_label,
          });
        }
      }
    }

    for (const guide of learningCompass.searchItems()) {
      items.push({
        ...indexItemBase({
          id: guide.id,
          type: "guide",
          name: guide.title,
          aliases: guide.aliases,
          tags: guide.tags,
          searchText: [guide.summary, guide.category_label, guide.applicable_scope].join(" "),
          subtitle: [guide.category_label, `${guide.updated_at.slice(0, 10)} 更新`].filter(Boolean).join(" · "),
        }),
        category: guide.category,
        category_label: guide.category_label,
        updated_at: guide.updated_at,
      });
    }

    const typeOrder = { course: 0, teacher: 1, resource: 2, guide: 3 };
    items.sort((left, right) => typeOrder[left.type] - typeOrder[right.type] || left.name.localeCompare(right.name, "zh-CN") || left.id.localeCompare(right.id));
    const version = createHash("sha256").update(JSON.stringify(items), "utf8").digest("base64url").slice(0, 24);
    const timestamps = [
      manifest.updated,
      this.teachingRoster?.updated_at,
      ...manifest.courses.map((course) => course.updated),
      learningCompass.contentUpdatedAt(),
      ...learningCompass.searchItems().map((guide) => guide.updated_at),
      ...groups.flatMap((group) => group.reviews.map((review) => review.created_at)),
    ];
    return { version, generated_at: generatedAt(timestamps), items, total: items.length };
  }

  guides(searchParams) {
    return this.learningCompass.guides(searchParams);
  }

  guide(guideId) {
    return this.learningCompass.guide(guideId);
  }

  guideVariant(guideId, variantId) {
    return this.learningCompass.guideVariant(guideId, variantId);
  }

  async guideAssistantAnswer(userId, body) {
    if (!this.guideAssistant) throw new PublicApiError(503, "问答服务暂未开放，请使用普通指南或搜索。", "AI_UNAVAILABLE");
    return this.guideAssistant.answer(userId, body);
  }

  reviewGroups({ viewerId = null } = {}) {
    const { groups } = this.snapshot({ viewerId });
    const items = groups.map((group) => publicReviewGroupDto(group));
    return { items, total: items.length };
  }

  reviewGroup(groupKey, { viewerId = null } = {}) {
    const { groups } = this.snapshot({ viewerId });
    const group = groups.find((item) => item.key === groupKey);
    if (!group) throw new PublicApiError(404, "评价分组不存在。", "REVIEW_GROUP_NOT_FOUND");
    return publicReviewGroupDto(group, { includeReviews: true });
  }

  async reactReviewHelpful(reviewId, reaction, userId, options = {}) {
    const result = await this.reviewSubmissionService.reactHelpful(reviewId, userId, reaction, options);
    if (!result) throw new PublicApiError(404, "评价不存在。", "REVIEW_NOT_FOUND");
    return result;
  }

  /**
   * 服务间接口：登录态内省 / 黑名单 / 通用限流。
   * scope 一律加 svc:<服务ID>: 前缀，避免与其他业务计数器冲突。
   */
  serviceVerifyToken(token) {
    return this.mpAuthService
      ? this.mpAuthService.introspectToken(String(token || "").startsWith("Bearer ") ? token : `Bearer ${token}`)
      : { active: false, reason: "auth_unavailable" };
  }

  serviceBlacklist(userIds) {
    if (!this.mpAuthService) throw new PublicApiError(503, "小程序登录暂未开放。", "MP_AUTH_NOT_CONFIGURED");
    const ids = (Array.isArray(userIds) ? userIds : []).slice(0, 100);
    if (!ids.length) throw new PublicApiError(400, "user_ids 不能为空。", "INVALID_BLACKLIST_INPUT");
    return { users: this.mpAuthService.blacklistStatus(ids) };
  }

  serviceRateLimit(caller, body) {
    const caps = caller?.settings || {};
    const maxLimit = Number(caps.max_limit) || 10_000;
    const maxWindowMs = Number(caps.max_window_ms) || 86_400_000;
    const scope = queryText(body?.scope, 60).replace(/[^A-Za-z0-9_.-]/g, "");
    const actor = queryText(body?.key, 120);
    const limit = Number(body?.limit);
    const windowMs = Number(body?.window_ms);
    if (!scope || !actor) throw new PublicApiError(400, "scope 与 key 不能为空。", "INVALID_RATE_LIMIT_INPUT");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) throw new PublicApiError(400, `limit 需在 1-${maxLimit} 之间。`, "INVALID_RATE_LIMIT_INPUT");
    if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > maxWindowMs) throw new PublicApiError(400, `window_ms 需在 1000-${maxWindowMs} 之间。`, "INVALID_RATE_LIMIT_INPUT");
    const namespaced = `svc:${caller.id}:${scope}`.slice(0, 128);
    const actorHash = createHash("sha256").update(actor, "utf8").digest("hex").slice(0, 40);
    const now = Date.now();
    const consumed = this.serviceRateLimiter.consume({ scope: namespaced, actorHash, limits: [{ windowMs, max: limit }], now });
    const active = this.serviceRateLimiter.peek({ scope: namespaced, actorHash, windowMs, now });
    const count = Number(active?.count || 0);
    return {
      allowed: consumed.allowed === true,
      scope: namespaced,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      reset_at: active ? active.window_start + windowMs : now + windowMs,
      retry_after_ms: consumed.allowed ? 0 : consumed.retryAfterMs,
    };
  }

  assertReviewAttempt(clientIp) {
    this.reviewSubmissionService.assertAttempt(clientIp);
  }

  getMyFeedback(userId, { page = 1, pageSize = 20 } = {}) {
    const feedback = this.readFeedback();
    const safePage = positiveInteger(page, 1);
    const safePageSize = positiveInteger(pageSize, 20, { max: 100 });
    const items = (feedback.items || [])
      .filter((item) => Number(item.user_id) === Number(userId))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return {
      items: items.slice((safePage - 1) * safePageSize, safePage * safePageSize).map((item) => ({
        id: item.id, title: item.title, content: item.content, type: item.type,
        status: String(item.status || "open"), hidden: item.hidden === true,
        handlingStatus: item.handlingStatus || "open", publicationState: item.publicationState || "pending", private: item.private === true,
        resourceRef: item.resourceRef || "", createdAt: item.createdAt || "", updatedAt: item.updatedAt || "",
        reply: String(item.reply || ""), repliedAt: item.repliedAt || "",
      })),
      total: items.length, page: safePage, page_size: safePageSize,
    };
  }

  catalog(searchParams) {
    if (!this.courseCatalog?.loaded) throw new PublicApiError(503, "课程目录暂未开放。", "CATALOG_NOT_CONFIGURED");
    return {
      summary: this.courseCatalog.summary(),
      ...this.courseCatalog.search({
        q: searchParams.get("q") || "",
        page: searchParams.get("page"),
        pageSize: searchParams.get("page_size"),
      }),
    };
  }

  /**
   * 前端本地搜索用的精简全量数据：课程库(名称)、目录池(名称+老师)、评价组(课程名+老师)。
   * 字段刻意最小化，gzip 后约百 KB；GET 自动带 ETag/max-age，重复访问 304 近零流量。
   */
  searchData() {
    const { manifest, groups } = this.snapshot();
    return {
      courses: manifest.courses.map((course) => ({ id: course.uid, name: course.title })),
      catalog: (this.courseCatalog?.courses || []).map((entry) => ({ id: entry.id, name: entry.name, teachers: Array.isArray(entry.teachers) ? entry.teachers.slice() : [] })),
      groups: groups.map((group) => ({ name: group.courseTitle, teacher: group.teacher })),
    };
  }

  async submitReview(body, context) {
    const { manifest } = this.snapshot();
    const courseUid = queryText(body?.course_id, 80);
    let course = manifest.courses.find((item) => item.uid === courseUid);
    let courseTitle;
    let catalogCourse = null;
    if (!course && this.courseCatalog?.loaded && body?.catalog_course_id) {
      catalogCourse = this.courseCatalog.find(queryText(body.catalog_course_id, 80));
      if (!catalogCourse) throw new PublicApiError(404, "课程目录中不存在该课程。", "CATALOG_COURSE_NOT_FOUND");
      courseTitle = catalogCourse.name;
    } else if (course) {
      courseTitle = course.title;
    } else if (body?.course_title) {
      const groupTitle = queryText(body.course_title, 120);
      const { reviewData } = this.snapshot();
      const knownTitles = new Set((reviewData.reviews || []).map((review) => String(review.courseTitle || "").trim()).filter(Boolean));
      if (!knownTitles.has(groupTitle)) throw new PublicApiError(404, "没有找到该课程的评价记录。", "REVIEW_GROUP_NOT_FOUND");
      courseTitle = groupTitle;
    } else {
      throw new PublicApiError(404, "课程不存在。", "COURSE_NOT_FOUND");
    }
    const allowCustomTeacher = (this.reviewSubmissionService.readRules?.().submissionOptions ?? {}).allowCustomTeacher !== false;
    if (catalogCourse && !allowCustomTeacher) {
      const teacher = queryText(body?.teacher, 80);
      if (catalogCourse.teachers.length) {
        const wanted = String(teacher || "").replace(/\s+/g, "");
        const hit = catalogCourse.teachers.find((t) => String(t).replace(/\s+/g, "") === wanted);
        if (!hit) {
          throw new PublicApiError(400, `请从该课程的授课教师中选择（${catalogCourse.teachers.slice(0, 30).join("、")}）。`, "TEACHER_NOT_IN_CATALOG");
        }
      }
    }
    const result = await this.reviewSubmissionService.submit({
      courseTitle,
      teacher: body?.teacher,
      rating: body?.rating,
      tags: body?.tags,
      content: body?.body,
      website: body?.website,
    }, context);
    if (typeof context?.notify === "function" && result.pending && result.notify) {
      Promise.resolve(context.notify({ type: "review.pending", ...result.notify })).catch(() => {});
    }
    // Keep the public response stable while giving the audit layer the stored ID.
    context?.onSubmitted?.({ reviewId: result.reviewId || "", pending: result.pending });
    return { submitted: Boolean(result.reviewId), accepted: Boolean(result.reviewId), pending: result.pending };
  }
}
