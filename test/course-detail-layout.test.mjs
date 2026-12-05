import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the three-line summary clamp only applies to the home course cards", () => {
  // 课程详情页的简介是整段正文。皮肤样式里的三行截断原本是给首页卡片写的，选择器却写成了
  // 全局的 .course-summary，结果详情页的简介只显示三行（2026-12-03 预览环境反馈）。
  const skin = read("../src/styles/skin.css");
  const detail = read("../src/pages/courses/[id].astro");
  assert.match(detail, /class="course-summary markdown-body" set:html=\{markdownToHtml\(course\.summary\)\}/);
  const clamps = skin.match(/[^{}]+\{[^{}]*-webkit-line-clamp[^{}]*\}/g) || [];
  const summaryClamps = clamps.filter((block) => block.includes("course-summary"));
  assert.equal(summaryClamps.length, 1, "the card summary clamp is expected exactly once");
  assert.match(summaryClamps[0].slice(0, summaryClamps[0].indexOf("{")), /\.course-card\s*>\s*\.course-summary/);
  // 首页卡片的简介是 .course-card 的直接子元素，截断规则对它仍然生效。
  assert.match(read("../src/pages/index.astro"), /class="course-card"[\s\S]{0,600}class="course-summary"/);
});
