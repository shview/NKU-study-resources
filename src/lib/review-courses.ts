// 评价按课程归类：构建期（Astro 页面）与浏览器端共用同一套分组/筛选逻辑。
// 这里只处理「课程 → 老师 → 均分/条数」的结构，不持有评价正文。

export type ScoredGroup = {
  key: string;
  courseTitle: string;
  teacher: string;
  average: number;
  count: number;
};

export type CourseEntry = {
  key: string;
  title: string;
  category: string;
  total: number;
  teachers: ScoredGroup[];
};

export const UNCATEGORIZED = "其他";

/** 与 lib/reviews.ts 的 reviewKey 使用同一套归一化规则，保证索引链接与详情页能对上。
 *  接口返回的课程名、老师在类型上是 unknown（PublicReview 的原始字段），这里统一按字符串归一化。 */
export function normalizeKeyPart(value: unknown) {
  return String(value ?? "")
    .replace(/\s+/g, "")
    .replace(/[、，,．。：:；;·—\-_/\\]/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

export function averageOf(ratings: readonly number[]) {
  return ratings.length ? ratings.reduce((sum, rating) => sum + (Number(rating) || 0), 0) / ratings.length : 0;
}

export function buildCourseEntries(
  groups: readonly ScoredGroup[],
  categoryOf: (courseTitle: string) => string,
): CourseEntry[] {
  const map = new Map<string, CourseEntry>();
  for (const group of groups) {
    const key = normalizeKeyPart(group.courseTitle);
    const entry = map.get(key) ?? { key, title: group.courseTitle, category: categoryOf(group.courseTitle), total: 0, teachers: [] };
    entry.teachers.push(group);
    entry.total += group.count;
    map.set(key, entry);
  }
  const entries = [...map.values()];
  for (const entry of entries) {
    entry.teachers.sort((a, b) => b.count - a.count || b.average - a.average || a.teacher.localeCompare(b.teacher, "zh-CN"));
  }
  return sortCourseEntries(entries);
}

export function sortCourseEntries(entries: CourseEntry[]) {
  return entries.sort((a, b) => b.total - a.total || a.title.localeCompare(b.title, "zh-CN"));
}

/** 课程类别按课程数排序，「其他」固定排最后。 */
export function courseCategories(entries: readonly CourseEntry[]) {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1);
  return [...counts.keys()].sort((a, b) => {
    if (a === UNCATEGORIZED) return 1;
    if (b === UNCATEGORIZED) return -1;
    return (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b, "zh-CN");
  });
}

// 课程名分级(前缀/中间连续、按序全字、部分按序)，老师仅连续子串。
export function matchRank(name: string, keyword: string): number | null {
  if (!keyword) return 0;
  const at = name.indexOf(keyword);
  if (at === 0) return 0;
  if (at > 0) return 1;
  if (keyword.length >= 2) {
    let ki = 0;
    for (let i = 0; i < name.length && ki < keyword.length; i += 1) {
      if (name[i] === keyword[ki]) ki += 1;
    }
    if (ki === keyword.length) return 2;
    let present = 0;
    const unique = new Set(keyword);
    for (const ch of unique) {
      if (name.includes(ch)) present += 1;
    }
    if (present >= 2 && present * 3 >= unique.size * 2) return 3;
  }
  return null;
}

/**
 * 关键词命中课程名时保留该课程全部老师；只命中老师名时只留下匹配的老师。
 * 部分按序的弱匹配最多补 20 门课程，且排在精确匹配之后。
 */
export function filterCourseEntries(entries: readonly CourseEntry[], keyword: string, category: string): CourseEntry[] {
  const query = keyword.trim().toLowerCase();
  const ranked: Array<{ entry: CourseEntry; rank: number }> = [];
  let partialShown = 0;
  for (const entry of entries) {
    if (category && entry.category !== category) continue;
    if (!query) {
      ranked.push({ entry, rank: 0 });
      continue;
    }
    const titleRank = matchRank(entry.title.toLowerCase(), query);
    if (titleRank !== null) {
      if (titleRank < 3 || partialShown++ < 20) ranked.push({ entry, rank: titleRank });
      continue;
    }
    const teachers = entry.teachers.filter((group) => group.teacher.toLowerCase().includes(query));
    if (teachers.length) ranked.push({ entry: { ...entry, teachers }, rank: 1 });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map((item) => item.entry);
}

export function teacherPath(group: Pick<ScoredGroup, "key">) {
  return `/reviews/${encodeURIComponent(group.key)}/`;
}
