import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// 访问统计只记录白名单里的页面（服务端把其余路径一律归到 /__unknown__，不记录任意原始 URL）。
// 这里守住：站内每个公开内容页都在白名单里，并且后台给每个键都准备了中文分类名，不会落到「其他」。
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
// 源码里的正则带反斜杠；用变量拼出要匹配的原文，避免测试里再套一层转义。
const bs = String.fromCharCode(92);

const FIXED_PAGES = ["/", "/about", "/feedback", "/friends", "/participate", "/reviews", "/courses", "/map", "/guides", "/announcements", "/donate", "/privacy"];
const TEMPLATES = ["/courses/:id", "/guides/:id", "/reviews/detail"];
// 不计入访问统计的页面：后台、举报与网络检测工具页、个人页、404，以及以下划线开头的页面片段。
const NOT_COUNTED = /(^|\/)(admin|report|network|me|404)(\.astro)?$|\/_/;

function publicPageRoutes() {
  return readdirSync(new URL("../src/pages", import.meta.url), { encoding: "utf8", recursive: true })
    .map((entry) => String(entry).split(bs).join("/"))
    .filter((entry) => /\.astro$/.test(entry) && !NOT_COUNTED.test(entry))
    .map((entry) => `/${entry.replace(/\.astro$/, "").replace(/^index$/, "").replace(/\/index$/, "").replace(/\[([^\]]+)\]/g, ":id")}`)
    .filter(Boolean)
    .sort();
}

test("every public content page is a fixed visit-statistics page and detail pages fold into their templates", () => {
  const server = read("../server/admin-server.mjs");
  const setLine = server.split(String.fromCharCode(10)).find((line) => line.includes("const fixed = new Set("));
  assert.ok(setLine, "the fixed-page whitelist exists");
  assert.deepEqual([...setLine.matchAll(/"([^"]+)"/g)].map((match) => match[1]), FIXED_PAGES);
  assert.ok(server.includes(`if (/^${bs}/courses${bs}/[^/]+$/.test(pathname)) return "/courses/:id";`), "course details fold into their template");
  assert.ok(server.includes(`if (/^${bs}/guides${bs}/[^/]+$/.test(pathname)) return "/guides/:id";`), "guide details fold into their template, like course details");
  assert.ok(server.includes('if (pathname === "/reviews/detail") return pathname;'));
  assert.ok(server.includes('return "/__unknown__";'), "anything else stays unrecorded");

  // 站内每个公开内容页的路由都在白名单里：新增页面时这里先失败，提醒把路径加进白名单和后台分类名。
  const known = (route) => FIXED_PAGES.includes(route) || TEMPLATES.includes(route);
  assert.deepEqual(publicPageRoutes().filter((route) => !known(route)), []);
});

test("the admin statistics page names every recorded page in Chinese", () => {
  const source = read("../src/pages/admin.astro");
  const body = source.match(/function pageCategory[(]path: string[)] [{]([\s\S]*?)\n    [}]/);
  assert.ok(body, "pageCategory exists");
  const named = new Set([...body[1].matchAll(/key === "([^"]+)"/g)].map((match) => match[1]));
  for (const key of [...FIXED_PAGES, "/guides/:id", "/reviews/detail", "/__unknown__"]) assert.ok(named.has(key), `${key} has a category name`);
  assert.ok(body[1].includes(`if (/^${bs}/courses${bs}/./.test(key)) return "课程详情";`), "course details are recognised by prefix");
  assert.equal((body[1].match(/return "其他";/g) || []).length, 1, "只有白名单之外的键才落到「其他」");
});
