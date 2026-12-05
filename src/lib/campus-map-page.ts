import { readOptionalBuildData } from "./runtime-data";
import { defaultCampusMapPage, normalizeCampusMapPage } from "../../server/campus-map-page-model.mjs";

/**
 * 构建期读取校园地图介绍页内容（介绍页、侧栏导航、sitemap 共用）。
 * campus-map-page.json 还不存在（后台从未保存过）时取出厂默认；后台保存会触发站点重建，这几处随之更新。
 */
export function campusMapPageAtBuild() {
  return normalizeCampusMapPage(readOptionalBuildData("campus-map-page.json") ?? defaultCampusMapPage());
}
