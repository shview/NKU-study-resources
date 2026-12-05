import { containsDataUri } from "./data-uri.mjs";

// 小程序公告：给微信小程序用的公告，小程序通过 GET /api/v1/mp/announcements 读取。
// 数据存在运行数据目录的 mp-announcements.json，由后台「内容管理 → 小程序公告」保存；保存只落盘、不重建网站，
// 约一分钟内生效。与网站公告（announcements-model.mjs）是两份数据，互不相干。
// 这里只放纯函数：浏览器端脚本与服务端共用，不参与网站构建（所以不能依赖 Node 模块）。
// JSDoc 类型给后台脚本用（tsconfig 开了 allowJs）。

/**
 * @typedef {object} MpAnnouncement
 * @property {string} id 形如 a-xxxxxx，规则与网站公告一致
 * @property {string} title
 * @property {string} content Markdown 原文；图片只能是网址，不能内嵌 base64
 * @property {boolean} published false 为草稿，只在后台可见
 * @property {boolean} popup 是否作为弹出提示
 * @property {string} publishedAt ISO 时间
 */

export const MP_ANNOUNCEMENT_TITLE_MAX = 120;
export const MP_ANNOUNCEMENT_CONTENT_MAX = 4000;
export const MP_ANNOUNCEMENT_ITEMS_MAX = 200;
// 发布满 30 天的公告不再自动弹出，与网站弹出公告的期限一致。
export const MP_ANNOUNCEMENT_POPUP_DAYS = 30;
// 标题或正文里出现 data: URI（内嵌 base64 等）时的错误码。
export const MP_ANNOUNCEMENT_DATA_URI_CODE = "MP_ANNOUNCEMENT_DATA_URI";
export const MP_ANNOUNCEMENT_DATA_URI_MESSAGE = "图片请使用插入图片按钮上传，不支持内嵌 base64。";

const POPUP_MS = MP_ANNOUNCEMENT_POPUP_DAYS * 24 * 60 * 60 * 1000;
// 与网站公告的 id 规则一致（新建时用 announcements-model.mjs 的 createAnnouncementId 生成）。
const ID_PATTERN = /^a-[a-z0-9]{6,40}$/;

function invalid(message, code) {
  return Object.assign(new Error(message), { statusCode: 400 }, code ? { code } : {});
}

/** @returns {{ version: number, items: MpAnnouncement[] }} */
export function defaultMpAnnouncements() {
  return { version: 1, items: [] };
}

/**
 * 校验并整理单条小程序公告；不合法就抛 400。后台编辑器在写回列表前也用它先校验一遍。
 * @param {unknown} item
 * @param {number} [index]
 * @returns {MpAnnouncement}
 */
export function normalizeMpAnnouncement(item, index = 0) {
  const source = item && typeof item === "object" && !Array.isArray(item) ? item : {};
  const label = `第 ${index + 1} 条小程序公告`;
  const id = String(source.id ?? "").trim();
  if (!ID_PATTERN.test(id)) throw invalid(`${label}缺少有效的 id。`);
  const title = String(source.title ?? "").trim();
  if (!title) throw invalid(`${label}还没有标题。`);
  const content = String(source.content ?? "").trim();
  if (!content) throw invalid(`${label}还没有正文。`);
  // 图片必须是网址：粘贴进来的 base64、手写的 data: 链接都整份拒绝，不做自动迁移（小程序端按网址加载图片）。
  if (containsDataUri(title) || containsDataUri(content)) throw invalid(`${label}含内嵌 base64 数据：${MP_ANNOUNCEMENT_DATA_URI_MESSAGE}`, MP_ANNOUNCEMENT_DATA_URI_CODE);
  if (title.length > MP_ANNOUNCEMENT_TITLE_MAX) throw invalid(`${label}的标题超过 ${MP_ANNOUNCEMENT_TITLE_MAX} 字。`);
  if (content.length > MP_ANNOUNCEMENT_CONTENT_MAX) throw invalid(`${label}的正文超过 ${MP_ANNOUNCEMENT_CONTENT_MAX} 字。`);
  const publishedAt = String(source.publishedAt ?? "").trim();
  if (!publishedAt || Number.isNaN(Date.parse(publishedAt))) throw invalid(`${label}的发布时间无效。`);
  return {
    id,
    title,
    content,
    published: source.published !== false,
    popup: source.popup === true,
    publishedAt: new Date(publishedAt).toISOString(),
  };
}

/**
 * 校验并整理整份小程序公告：不合法就抛 400（保存失败，不落盘），最新的排在最前。
 * @param {unknown} data
 * @returns {{ version: number, items: MpAnnouncement[] }}
 */
export function normalizeMpAnnouncements(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length > MP_ANNOUNCEMENT_ITEMS_MAX) throw invalid(`小程序公告最多保留 ${MP_ANNOUNCEMENT_ITEMS_MAX} 条。`);
  const seen = new Set();
  const normalized = items.map((item, index) => {
    const announcement = normalizeMpAnnouncement(item, index);
    if (seen.has(announcement.id)) throw invalid(`第 ${index + 1} 条小程序公告的 id 与前面的公告重复。`);
    seen.add(announcement.id);
    return announcement;
  });
  normalized.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || (a.id < b.id ? 1 : -1));
  return { version: 1, items: normalized };
}

/**
 * 小程序只读得到已发布的公告。
 * @param {unknown} data
 * @returns {MpAnnouncement[]}
 */
export function publishedMpAnnouncements(data) {
  return normalizeMpAnnouncements(data).items.filter((item) => item.published);
}

/**
 * 当前应弹出的公告：已发布、勾选了「弹出提示」的最新一条，且发布未满 30 天；没有就返回 null。
 * 与网站弹出公告同一条规则——只看最新的那条勾选了弹出的公告，它过期后不轮到更早的。
 * @param {unknown} data
 * @param {{ now?: number }} [options]
 * @returns {MpAnnouncement | null}
 */
export function mpPopupAnnouncement(data, { now = Date.now() } = {}) {
  const latest = publishedMpAnnouncements(data).find((item) => item.popup);
  if (!latest || now >= Date.parse(latest.publishedAt) + POPUP_MS) return null;
  return latest;
}

/**
 * 公开接口 GET /api/v1/mp/announcements 里的 items：只含已发布的公告，发布时间新的在前，每条只带公开字段；
 * popup 只在当前应弹出的那一条上是 true，其余一律 false。
 * @param {unknown} data
 * @param {{ now?: number }} [options]
 * @returns {{ id: string, title: string, content: string, popup: boolean, publishedAt: string }[]}
 */
export function publicMpAnnouncements(data, { now = Date.now() } = {}) {
  const popupId = mpPopupAnnouncement(data, { now })?.id;
  return publishedMpAnnouncements(data)
    .map((item) => ({ id: item.id, title: item.title, content: item.content, popup: item.id === popupId, publishedAt: item.publishedAt }));
}
