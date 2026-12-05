import { readBuildData } from "./runtime-data";
import { countsTowardScore, isReviewPublicEligible } from "../../server/moderation-model.mjs";

export type Review = {
  id: string;
  courseTitle: string;
  teacher: string;
  rating: number | string;
  content: string;
  status?: string;
  hidden?: boolean;
  /** 管理员标记的「不计入均分」；缺省视为计入。 */
  scoreExcluded?: boolean;
  createdAt?: string;
};

type ReviewStore = {
  reviews: Review[];
};

export type ReviewGroup = {
  key: string;
  courseTitle: string;
  teacher: string;
  /** 全部公开评价（照常展示）。 */
  reviews: Review[];
  /** 计入均分的评价数。 */
  scoreCount: number;
  average: number;
  counts: Record<number, number>;
};

export const reviews = readBuildData<ReviewStore>("reviews.json").reviews ?? [];

function groupKeyPart(value: string) {
  return String(value ?? "")
    .replace(/\s+/g, "")
    .replace(/[、，,．。：:；;·—\-_/\\]/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

export function reviewKey(review: Pick<Review, "courseTitle" | "teacher">) {
  return `${groupKeyPart(review.courseTitle)}-${groupKeyPart(review.teacher)}`;
}

export function reviewPath(key: string) {
  return `/reviews/${encodeURIComponent(key)}/`;
}

export function approvedReviews(items: Review[] = reviews) {
  return items.filter(isReviewPublicEligible);
}

/**
 * 评分口径与服务端 public-api-dto 共用 moderation-model 的 countsTowardScore：
 * 被标记「不计入均分」的评价仍展示（留在 reviews 里），但不进入均分、评分分布与评价数。
 */
export function scoreSample(items: Review[]) {
  return items.filter(countsTowardScore);
}

export function ratingCounts(items: Review[]) {
  const counts: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  for (const review of scoreSample(items)) {
    const rating = Math.max(1, Math.min(5, Number(review.rating || 0)));
    if (Number.isFinite(rating)) counts[rating] += 1;
  }
  return counts;
}

export function averageRating(items: Review[]) {
  const scored = scoreSample(items);
  if (!scored.length) return 0;
  const total = scored.reduce((sum, review) => sum + Number(review.rating || 0), 0);
  return total / scored.length;
}

export function groupReviews(items: Review[] = approvedReviews()) {
  const groups = new Map<string, Review[]>();
  for (const review of items) {
    const key = reviewKey(review);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)?.push(review);
  }
  return Array.from(groups, ([key, group]) => ({
    key,
    courseTitle: group[0]?.courseTitle ?? "",
    teacher: group[0]?.teacher ?? "",
    reviews: group.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""))),
    scoreCount: scoreSample(group).length,
    average: averageRating(group),
    counts: ratingCounts(group),
  })).sort((a, b) => b.scoreCount - a.scoreCount || b.average - a.average || a.key.localeCompare(b.key, "zh-CN"));
}
