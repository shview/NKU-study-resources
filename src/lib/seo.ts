// 站点公开源与 SEO 公共工具。预览/测试环境通过构建环境变量切换域名并禁止收录：
//   SITE_ORIGIN=https://new.nkustudy.top SITE_NOINDEX=1
const siteFromConfig = String(import.meta.env.SITE || "").replace(/\/+$/, "");
const siteFromEnv = String(process.env.SITE_ORIGIN || "").trim().replace(/\/+$/, "");

export const SITE_NAME = "NKUStudy";

/** 站点公开源（不带结尾斜杠）；非法 SITE_ORIGIN 回落到 astro.config 的 site。 */
export const SITE_ORIGIN = /^https?:\/\/[^\s/]+$/i.test(siteFromEnv)
  ? siteFromEnv
  : siteFromConfig || "https://nkustudy.top";

/** 预览/测试环境为 true：robots 全站禁止抓取，所有页面输出 noindex。 */
export const SITE_NOINDEX = process.env.SITE_NOINDEX === "1";

export const DEFAULT_DESCRIPTION = "NKUStudy 是南开大学学生共建的课程资料与课程评价导航：按学期和课程类型整理大纲、PPT、真题与复习笔记，收录学长学姐的课程评价和学习指南针。";

export function absoluteUrl(path = "/") {
  return `${SITE_ORIGIN}${path.startsWith("/") ? path : `/${path}`}`;
}

/** 把路径规范成带结尾斜杠的站内地址（已有文件扩展名的除外），供 canonical/sitemap 使用。 */
export function canonicalPath(pathname = "/") {
  const clean = pathname.split(/[?#]/)[0] || "/";
  const last = clean.split("/").pop() || "";
  return /\.[a-z0-9]+$/i.test(last) ? clean : `${clean.replace(/\/+$/, "")}/`;
}

/** Markdown/HTML 转纯文本，用于生成描述与结构化数据。 */
export function plainText(value: unknown) {
  return String(value ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_~|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 截取 meta description：中文按字数截断，去掉句末残留标点后补省略号。 */
export function clipDescription(value: unknown, max = 100) {
  const text = plainText(value);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1).replace(/[\s，。；、,.!?！？;:：…]+$/, "");
  return cut ? `${cut}…` : text.slice(0, max);
}

/** 页面标题：首页只保留站名，其余为「标题 | NKUStudy」。 */
export function pageTitle(title?: string) {
  return !title || title === SITE_NAME ? SITE_NAME : `${title} | ${SITE_NAME}`;
}

const dateOnly = /^\d{4}-\d{2}-\d{2}/;

/** 取 YYYY-MM-DD 形式的更新日期；无法识别时返回空串。 */
export function isoDate(value: unknown) {
  const match = dateOnly.exec(String(value ?? ""));
  return match ? match[0] : "";
}
