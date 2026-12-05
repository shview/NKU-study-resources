import { defineConfig } from "astro/config";

export default defineConfig({
  // 预览/测试环境用 SITE_ORIGIN 覆盖（例如 https://new.nkustudy.top），保证 canonical 与 sitemap 指向实际域名。
  site: process.env.SITE_ORIGIN || "https://nkustudy.top",
});
