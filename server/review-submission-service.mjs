import { randomBytes } from "node:crypto";
import { PublicApiError } from "./public-api-errors.mjs";
import { isReviewPublicEligible, normalizeReviewsDocument, reviewPublicationFields } from "./moderation-model.mjs";

function cleanText(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

function cleanTags(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((tag) => cleanText(tag, 40)).filter(Boolean))].slice(0, 12);
}

function positiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === null || value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(String(value))) throw new PublicApiError(400, "分页参数必须为正整数。", "INVALID_PAGINATION");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new PublicApiError(400, "分页参数超出允许范围。", "INVALID_PAGINATION");
  return number;
}

/**
 * Shared write boundary for the website and mini-program review submissions.
 * Both callers consume the same persistent limits and append to the same
 * reviews.json queue.
 */
export class ReviewSubmissionService {
  constructor({
    store,
    reviewsPath,
    readReviews,
    consumeAttempt,
    consumeSubmission,
    actorHash,
    nowIso = () => new Date().toISOString(),
    today = () => new Date().toISOString().slice(0, 10),
    createId = () => `review-${Date.now()}-${randomBytes(4).toString("hex")}`,
    validateCourseTitle = null,
    validateTeacher = null,
    assertActiveUser = null,
  } = {}) {
    if (!store || !reviewsPath || !readReviews || !consumeAttempt || !consumeSubmission || !actorHash) {
      throw new Error("ReviewSubmissionService dependencies are required.");
    }
    this.store = store;
    this.validateCourseTitle = validateCourseTitle;
    this.validateTeacher = validateTeacher;
    this.assertActiveUser = assertActiveUser;
    this.reviewsPath = reviewsPath;
    this.readReviews = readReviews;
    this.consumeAttempt = consumeAttempt;
    this.consumeSubmission = consumeSubmission;
    this.actorHash = actorHash;
    this.nowIso = nowIso;
    this.today = today;
    this.createId = createId;
  }

  assertAttempt(clientIp) {
    if (!this.consumeAttempt(clientIp)) {
      throw new PublicApiError(429, "请求太频繁，请稍后再试。", "RATE_LIMITED");
    }
  }

  /**
   * 有帮助反应：同一用户对同一条评价只能有一个有效标记，再次调用传 null 取消。
   * 只支持 up（无帮助已下线），写入 helpfulCount / helpfulBy（内部字段，不进公开 DTO）。
   */
  async reactHelpful(reviewId, userId, reaction, { authorize = null } = {}) {
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new PublicApiError(401, "登录后才能标记有帮助。", "AUTH_REQUIRED");
    if (reaction !== "up" && reaction !== null) {
      throw new PublicApiError(400, "仅支持「有帮助」反应。", "UNSUPPORTED_REACTION");
    }
    const id = cleanText(reviewId, 160);
    const shouldMark = reaction === "up";
    let outcome = null;
    await this.store.update(this.reviewsPath, (current) => {
      authorize?.();
      this.assertActiveUser?.(userId);
      current.reviews = Array.isArray(current.reviews) ? current.reviews : [];
      const review = current.reviews.find((item) => cleanText(item.id, 160) === id);
      if (!review || !isReviewPublicEligible(review)) return current;
      const voters = new Set((Array.isArray(review.helpfulBy) ? review.helpfulBy : []).map(Number));
      if (shouldMark) voters.add(userId);
      else voters.delete(userId);
      review.helpfulBy = [...voters];
      review.helpfulCount = voters.size;
      outcome = { review_id: id, helpful_count: voters.size, viewer_reaction: shouldMark ? "up" : null };
      return current;
    }, { mode: 0o600 });
    return outcome;
  }

  readRules() {
    return (this.readReviews() || {}).rules || {};
  }

  submissionHint() {
    const rules = this.readRules();
    const options = rules.submissionOptions || {};
    if (options.allowCustomCourse === false) {
      return "课程需从已有课程中选择；如发现课程或教师信息有误、缺失，请到「问题反馈」页提交，我们会尽快补充。";
    }
    return "课程与教师名称可直接填写，不存在时会自动创建新的评价条目。";
  }

  async submit(input, { clientIp, userAgent, userId = null, authorize = null } = {}) {
    const data = this.readReviews();
    const rules = data.rules || {};
    if (!rules.submissionOpen) {
      throw new PublicApiError(409, "评价提交暂未开放。", "SUBMISSION_CLOSED");
    }
    if (input?.website) return { pending: true, accepted: false };

    const courseTitle = cleanText(input?.courseTitle, 120);
    const teacher = cleanText(input?.teacher, 80);
    const content = cleanText(input?.content, 2000);
    const rating = Number(input?.rating);
    const tags = cleanTags(input?.tags);
    if (!courseTitle || !teacher || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new PublicApiError(400, "请填写课程、老师、1 至 5 分的评分，并补充更完整的评价内容。", "INVALID_REVIEW");
    }
    let review;
    await this.store.update(this.reviewsPath, (persisted) => {
      authorize?.();
      if (Number.isSafeInteger(userId) && userId > 0) this.assertActiveUser?.(userId);
      const now = this.nowIso();
      const current = normalizeReviewsDocument(persisted, { nowIso: now });
      // Settings may have changed while this request awaited the file lock. Validation,
      // limits and the publication decision all use the same rules that are persisted here.
      const currentRules = current.rules || {};
      if (!currentRules.submissionOpen) throw new PublicApiError(409, "评价提交暂未开放。", "SUBMISSION_CLOSED");
      if (content.length < Math.max(1, Number(currentRules.minLength || 12))) {
        throw new PublicApiError(400, "请填写课程、老师、1 至 5 分的评分，并补充更完整的评价内容。", "INVALID_REVIEW");
      }
      const options = currentRules.submissionOptions || {};
      if (options.allowCustomCourse === false && this.validateCourseTitle) this.validateCourseTitle(courseTitle);
      if (options.allowCustomTeacher === false && this.validateTeacher) this.validateTeacher(courseTitle, teacher);
      if (!this.consumeSubmission(clientIp, currentRules)) throw new PublicApiError(429, "提交太频繁，请稍后再试。", "RATE_LIMITED");
      review = {
        id: this.createId(), courseTitle, teacher, rating,
        ...(tags.length ? { tags } : {}), content,
        ...reviewPublicationFields({ rules: currentRules, rulesProvenance: current.rulesProvenance, content, now }),
        hidden: false,
        // 公开提交一律计入均分：scoreExcluded 只能由管理员经审核接口修改，提交输入里的同名字段不会被读取。
        scoreExcluded: false,
        createdAt: now, updatedAt: now,
        ipHash: this.actorHash(clientIp), userAgent: cleanText(userAgent, 240),
        ...(Number.isSafeInteger(userId) && userId > 0 ? { user_id: userId } : {}),
      };
      current.reviews.unshift(review);
      current.updated = this.today();
      return current;
    }, { mode: 0o600 });
    return { accepted: true, pending: review.publicationState === "pending", reviewId: review.id || "", notify: { title: review.courseTitle, teacher: review.teacher, rating: review.rating, content: review.content } };
  }

  listByUser(userId, { page = 1, pageSize = 20 } = {}) {
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new PublicApiError(401, "请先登录。", "AUTH_REQUIRED");
    const safePage = positiveInteger(page, 1);
    const safePageSize = positiveInteger(pageSize, 20, 100);
    const data = this.readReviews();
    const reviews = (data.reviews || [])
      .filter((review) => Number(review.user_id) === Number(userId))
      .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    const total = reviews.length;
    const offset = (safePage - 1) * safePageSize;
    return {
      items: reviews.slice(offset, offset + safePageSize).map((review) => ({
        id: review.id,
        course_title: review.courseTitle,
        teacher_name: review.teacher,
        rating: Number(review.rating) || 0,
        tags: Array.isArray(review.tags) ? review.tags : [],
        body: review.content,
        status: String(review.publicationState || "pending"),
        publicationState: String(review.publicationState || "pending"),
        hidden: review.hidden === true,
        created_at: review.createdAt || "",
        updated_at: review.updatedAt || "",
      })),
      total,
      page: safePage,
      page_size: safePageSize,
    };
  }
}
