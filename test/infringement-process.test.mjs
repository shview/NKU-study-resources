import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("report page shows the configured copyright complaint process and no hard-coded commitment", () => {
  const source = read("../src/pages/report.astro");
  // 处理流程说明在构建期从反馈设置读取：管理员留空时整段不显示。
  assert.match(source, /readBuildData\("feedback\.json"\)/);
  assert.match(source, /\?\.infringementProcess \?\? ""/);
  assert.match(source, /\{infringementProcess && <div class="markdown-body" set:html=\{markdownToHtml\(infringementProcess\)\} \/>\}/);
  // 「7 个工作日」只是项目负责人拟的草稿，不能作为写死的承诺出现在页面上。
  assert.doesNotMatch(source, /7 个工作日/);
  assert.doesNotMatch(source, /草稿/);
});

test("admin report panel exposes an editor and a save button for the process notice", () => {
  const source = read("../src/pages/admin.astro");
  assert.match(source, /id="infringement-process-editor"/);
  assert.match(source, /id="save-infringement-process"/);
  assert.match(source, /id="infringement-process-status"/);
  assert.match(source, /infringementProcess\?: string;/);
  // 保存走反馈设置：与其它设置共用草稿、并发保护与重新发布。
  assert.match(source, /changeModerationSetting\("feedback", "rules", rules\)/);
  assert.match(source, /await saveModerationSettings\("feedback"\);\s*\/\/ 保存成功后草稿已被服务器返回的设置替换：重建编辑器，让它绑定到新的规则对象。\s*renderInfringementProcessEditor\(\);/);
  // 卡片默认折叠：折叠的编辑器不会预挂载，所以展开时必须补挂，否则只看得到纯文本框。
  assert.match(source, /requireAdminElement\("#infringement-process-card", HTMLDetailsElement\)\.addEventListener\("toggle"[\s\S]{0,200}\.open\) mountMarkdownEditors\(infringementProcessEditor, "admin", \{ destroy: false \}\)/);
  // 举报列表每次筛选都会重画面板：规则对象没变时不能重建编辑器，否则输入会被打断。
  assert.match(source, /if \(infringementRulesBound === rules && infringementProcessEditor\.querySelector\("\[data-markdown-editor\]"\)\) \{\s*refreshInfringementProcessControls\(\);\s*return;\s*\}/);
});

test("feedback rule keys include the process notice, review rule keys do not", () => {
  const source = read("../server/moderation-service.mjs");
  assert.match(source, /const FEEDBACK_RULES = new Set\(\[\.\.\.COMMON_RULES, "infringementProcess"\]\);/);
  assert.match(source, /kind === "reviews" \? REVIEW_RULES : FEEDBACK_RULES/);
  assert.doesNotMatch(source, /REVIEW_RULES = new Set\(\[[^\]]*infringementProcess/);
});
