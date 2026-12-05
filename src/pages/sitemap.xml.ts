import type { APIRoute } from "astro";
import { courses, coursePath, manifest } from "../lib/resources";
import { SITE_ORIGIN, absoluteUrl, isoDate } from "../lib/seo";
import snapshot from "../../server/data/learning-compass-snapshot.json";
import { campusMapPageAtBuild } from "../lib/campus-map-page";
import { CAMPUS_MAP_INTRO_URL } from "../../server/campus-map-page-model.mjs";

  // 评价索引与详情涉及教师姓名与评分，默认 noindex，不进 sitemap。
  // 校园地图介绍页：后台关闭入口后页面仍在（显示「暂未开放」），但不再进 sitemap。
  const campusMapPage = campusMapPageAtBuild();
  const staticPages: Array<[path: string, lastmod: string]> = [
    ["/", isoDate(manifest.updated)],
    ["/courses/", isoDate(manifest.updated)],
    ["/guides/", isoDate(snapshot.content_updated_at ?? snapshot.generated_at)],
    ["/participate/", ""],
  ["/friends/", ""],
  ["/announcements/", ""],
  ["/about/", ""],
  ...(campusMapPage.enabled ? [[CAMPUS_MAP_INTRO_URL, ""] as [string, string]] : []),
  ["/donate/", ""],
  ["/privacy/", ""],
];

function escapeXml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function entry(path: string, lastmod: string) {
  const url = escapeXml(absoluteUrl(path));
  // sitemap 协议要求地址以站点公开源开头；预览环境的 SITE_ORIGIN 已包含协议与域名。
  if (!url.startsWith(SITE_ORIGIN)) return "";
  return lastmod ? `  <url><loc>${url}</loc><lastmod>${lastmod}</lastmod></url>` : `  <url><loc>${url}</loc></url>`;
}

export const GET: APIRoute = () => {
  const entries = [
    ...staticPages.map(([path, lastmod]) => entry(path, lastmod)),
    ...courses.map((course) => entry(coursePath(course), isoDate(course.updated))),
    ...snapshot.guides.map((guide) => entry(`/guides/${encodeURIComponent(guide.id)}/`, isoDate(guide.updated_at))),
  ].filter(Boolean);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>
`;
  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
};
