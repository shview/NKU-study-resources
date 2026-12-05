// 校园地图介绍页（/map/）：访客先看到一段介绍，点按钮后再进入地图本体。
// 数据存在运行数据目录的 campus-map-page.json，由后台「校园地图」保存并触发站点重新发布。
// 地图本体是 public/campus-map/ 下的独立静态页面（/campus-map/），不受这份内容影响；小程序的 web-view 也加载那个地址。
// 这里只放纯函数：构建期页面、侧栏导航、后台脚本与服务端共用。JSDoc 类型给构建期页面和后台脚本用（tsconfig 开了 allowJs）。

/**
 * @typedef {object} CampusMapPage
 * @property {boolean} enabled 关闭后侧栏不显示入口、介绍页显示「暂未开放」；地图本体仍可直接访问
 * @property {string} title 页面标题
 * @property {string} eyebrow 标题上方的小字
 * @property {string} intro 介绍正文，Markdown 原文
 * @property {string} credits 致谢，一句话
 * @property {string} primaryLabel 主按钮文字（进入 3D 地图）
 * @property {string} secondaryLabel 次按钮文字（打开 2D 地图）；留空则不显示次按钮
 * @property {string | null} updated 最近一次保存的 ISO 时间
 */

export const CAMPUS_MAP_TITLE_MAX = 40;
export const CAMPUS_MAP_EYEBROW_MAX = 40;
export const CAMPUS_MAP_INTRO_MAX = 4000;
export const CAMPUS_MAP_CREDITS_MAX = 300;
export const CAMPUS_MAP_LABEL_MAX = 20;

// 地址只在这里定义：小程序的 web-view 依赖 /campus-map/ 这一路径，介绍页、侧栏导航与 sitemap 都从这里取。
export const CAMPUS_MAP_INTRO_URL = "/map/";
export const CAMPUS_MAP_URL = "/campus-map/";
export const CAMPUS_MAP_2D_URL = "/campus-map/?mode=2d";

const DEFAULT_INTRO = [
  "津南校区的 3D 校园导览由同学共建。进入后可以搜索教学楼、食堂、宿舍和校园地标，在 2D 与 3D 视角之间切换，查看全校布局，把常用地点收藏在本机浏览器里。",
  "- 目前覆盖 **津南校区**，八里台校区尚未接入 3D 模型。\n- 支持地点搜索、分类筛选和图层开关；可以把「当前位置」的链接分享给同学。\n- 设备不支持 3D 时会自动切换到 2D 地图，搜索和地点功能保持一致。",
  "首次进入需要下载约 1MB 的页面资源，建议在 Wi-Fi 下打开。",
].join("\n\n");

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function cleanText(value, max, label) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length > max) throw invalid(`${label}不能超过 ${max} 字`);
  return text;
}

/** 还没有保存过时的内容：可直接上线的一份默认介绍。 */
export function defaultCampusMapPage() {
  return {
    version: 1,
    enabled: true,
    title: "校园地图",
    eyebrow: "校园导览 · 津南校区",
    intro: DEFAULT_INTRO,
    credits: "感谢 王绅右 提供建模。",
    primaryLabel: "进入 3D 地图",
    secondaryLabel: "打开 2D 地图",
    updated: null,
  };
}

/**
 * 归一化并校验一份介绍页内容：缺的字段取默认值，超长的字段整份拒绝。
 * @param {unknown} data
 * @returns {CampusMapPage}
 */
export function normalizeCampusMapPage(data) {
  const source = data && typeof data === "object" ? data : {};
  return {
    version: 1,
    enabled: typeof source.enabled === "boolean" ? source.enabled : true,
    title: cleanText(source.title, CAMPUS_MAP_TITLE_MAX, "标题") || "校园地图",
    eyebrow: cleanText(source.eyebrow, CAMPUS_MAP_EYEBROW_MAX, "标题上方的小字"),
    intro: cleanText(source.intro, CAMPUS_MAP_INTRO_MAX, "介绍正文"),
    credits: cleanText(source.credits, CAMPUS_MAP_CREDITS_MAX, "致谢"),
    primaryLabel: cleanText(source.primaryLabel, CAMPUS_MAP_LABEL_MAX, "主按钮文字") || "进入地图",
    secondaryLabel: cleanText(source.secondaryLabel, CAMPUS_MAP_LABEL_MAX, "次按钮文字"),
    updated: typeof source.updated === "string" && source.updated ? source.updated : null,
  };
}
