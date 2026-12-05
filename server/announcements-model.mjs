// 站点公告：带标签的公告列表（公告页展示）+ 可选的弹出提示。数据存在运行数据目录的 announcements.json，
// 由后台「公告管理」保存并触发站点重新发布。这里只放纯函数：构建期、浏览器端脚本与服务端共用。
// JSDoc 类型给构建期页面和后台脚本用（tsconfig 开了 allowJs）。

/**
 * @typedef {object} Announcement
 * @property {string} id 形如 a-xxxxxx，可用作页面锚点
 * @property {string} title
 * @property {string} content Markdown 原文
 * @property {string[]} tags
 * @property {boolean} published false 为草稿，只在后台可见
 * @property {boolean} popup 是否作为弹出提示
 * @property {string} publishedAt ISO 时间
 */

export const ANNOUNCEMENT_TITLE_MAX = 120;
export const ANNOUNCEMENT_CONTENT_MAX = 4000;
export const ANNOUNCEMENT_TAGS_MAX = 5;
export const ANNOUNCEMENT_TAG_MAX = 20;
export const ANNOUNCEMENT_ITEMS_MAX = 200;
// 发布满 30 天的公告不再自动弹出，但仍留在公告页。
export const ANNOUNCEMENT_POPUP_DAYS = 30;
// 后台新建公告时的标签快捷选项；标签本身不限于此。
export const ANNOUNCEMENT_TAG_SUGGESTIONS = Object.freeze(["公告", "更新日志", "活动"]);

const ID_PATTERN = /^a-[a-z0-9]{6,40}$/;

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** 生成公告 id：时间戳 + 随机串（只含小写字母数字），可安全地用作页面锚点与本机记录的键。 */
export function createAnnouncementId(now = Date.now(), random = Math.random) {
  return `a-${now.toString(36)}${Math.floor(random() * 36 ** 6).toString(36).padStart(6, "0")}`;
}

/** @returns {{ version: number, items: Announcement[] }} */
export function defaultAnnouncements() {
  return { version: 1, items: [] };
}

/**
 * 把逗号分隔的标签输入拆成去重后的标签列表；不合法的条目直接丢弃。
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseAnnouncementTags(value) {
  const parts = Array.isArray(value) ? value : String(value ?? "").split(/[,，]/);
  const tags = [];
  for (const part of parts) {
    const tag = String(part ?? "").trim().replace(/^#+/, "").slice(0, ANNOUNCEMENT_TAG_MAX);
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/**
 * 校验并整理单条公告；不合法就抛 400。后台编辑器在写回列表前也用它先校验一遍。
 * @param {unknown} item
 * @param {number} [index]
 * @returns {Announcement}
 */
export function normalizeAnnouncement(item, index = 0) {
  const source = item && typeof item === "object" && !Array.isArray(item) ? item : {};
  const label = `第 ${index + 1} 条公告`;
  const id = String(source.id ?? "").trim();
  if (!ID_PATTERN.test(id)) throw invalid(`${label}缺少有效的 id。`);
  const title = String(source.title ?? "").trim();
  if (!title) throw invalid(`${label}还没有标题。`);
  if (title.length > ANNOUNCEMENT_TITLE_MAX) throw invalid(`${label}的标题超过 ${ANNOUNCEMENT_TITLE_MAX} 字。`);
  const content = String(source.content ?? "").trim();
  if (!content) throw invalid(`${label}还没有正文。`);
  if (content.length > ANNOUNCEMENT_CONTENT_MAX) throw invalid(`${label}的正文超过 ${ANNOUNCEMENT_CONTENT_MAX} 字。`);
  const tags = parseAnnouncementTags(source.tags);
  if (tags.length > ANNOUNCEMENT_TAGS_MAX) throw invalid(`${label}的标签最多 ${ANNOUNCEMENT_TAGS_MAX} 个。`);
  const publishedAt = String(source.publishedAt ?? "").trim();
  if (!publishedAt || Number.isNaN(Date.parse(publishedAt))) throw invalid(`${label}的发布时间无效。`);
  return {
    id,
    title,
    content,
    tags,
    published: source.published !== false,
    popup: source.popup === true,
    publishedAt: new Date(publishedAt).toISOString(),
  };
}

/**
 * 校验并整理整份公告：不合法就抛 400（保存失败，不落盘），最新的排在最前。
 * @param {unknown} data
 * @returns {{ version: number, items: Announcement[] }}
 */
export function normalizeAnnouncements(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length > ANNOUNCEMENT_ITEMS_MAX) throw invalid(`公告最多保留 ${ANNOUNCEMENT_ITEMS_MAX} 条。`);
  const seen = new Set();
  const normalized = items.map((item, index) => {
    const announcement = normalizeAnnouncement(item, index);
    if (seen.has(announcement.id)) throw invalid(`第 ${index + 1} 条公告的 id 与前面的公告重复。`);
    seen.add(announcement.id);
    return announcement;
  });
  normalized.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || (a.id < b.id ? 1 : -1));
  return { version: 1, items: normalized };
}

/**
 * 公告页与弹出提示只展示已发布的公告。
 * @param {unknown} data
 * @returns {Announcement[]}
 */
export function publishedAnnouncements(data) {
  return normalizeAnnouncements(data).items.filter((item) => item.published);
}

/**
 * 当前应弹出的公告：已发布、勾选了「弹出提示」的最新一条，连同弹出截止时间（发布满 30 天）。
 * 过期判断放在浏览器端（见 shouldShowAnnouncementPopup），这样即使站点长期没有重新发布也不会一直弹旧公告。
 * @param {unknown} data
 * @returns {(Announcement & { popupExpiresAt: number }) | null}
 */
export function popupAnnouncement(data) {
  const latest = publishedAnnouncements(data).find((item) => item.popup);
  if (!latest) return null;
  return { ...latest, popupExpiresAt: Date.parse(latest.publishedAt) + ANNOUNCEMENT_POPUP_DAYS * 24 * 60 * 60 * 1000 };
}

/**
 * 是否弹出：这条公告没被勾选「不再弹出」、本次浏览没有关过、且还没过弹出截止时间。
 * @param {{ id?: string, popupExpiresAt?: number } | null | undefined} popup
 * @param {{ dismissedId?: string | null, closedId?: string | null, now?: number }} [options]
 * @returns {boolean}
 */
export function shouldShowAnnouncementPopup(popup, { dismissedId, closedId, now = Date.now() } = {}) {
  return Boolean(popup?.id && dismissedId !== popup.id && closedId !== popup.id && now < popup.popupExpiresAt);
}
