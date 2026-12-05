import type { APIRoute } from "astro";
import { SITE_NOINDEX, SITE_ORIGIN, absoluteUrl } from "../lib/seo";

// 预览环境整站禁止抓取；生产放行内容页，后台、个人页与表单页不收录。
const disallowed = [
  "/admin",
  "/me",
  "/api/",
  "/review-api/",
  "/feedback-api/",
  "/visit-api/",
  "/editor-settings",
  "/theme.css",
  "/report",
  "/feedback",
];

export const GET: APIRoute = () => {
  const lines = SITE_NOINDEX
    ? ["User-agent: *", "Disallow: /"]
    : [
        "User-agent: *",
        "Allow: /",
        "",
        ...disallowed.map((path) => `Disallow: ${path}`),
        "",
        `Sitemap: ${absoluteUrl("/sitemap.xml")}`,
      ];
  return new Response(`${lines.join("\n")}\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
