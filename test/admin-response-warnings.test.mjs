import assert from "node:assert/strict";
import test from "node:test";
import { responseWarnings, statusWithWarnings } from "../src/lib/admin-response-warnings.js";

test("admin status aggregates publish and R2 cleanup warnings", () => {
  const data = {
    warnings: ["static durability degraded", ""],
    cleanupWarnings: ["old R2 objects remain", 42],
  };
  assert.deepEqual(responseWarnings(data), ["static durability degraded", "old R2 objects remain"]);
  assert.equal(statusWithWarnings("已发布", data), "已发布；警告：static durability degraded；old R2 objects remain");
  assert.equal(statusWithWarnings("已发布", {}), "已发布");
});

test("a failed cleanup of unreferenced content images is shown by every panel that saves content", () => {
  // 2026-12-05：这个字段此前只有小程序公告页签自己拼进状态栏，其余页面（包括使用说明的「恢复内置说明」）保存后看不到清理失败的提示。
  const data = { contentImageWarning: "有 1 张未引用图片删除失败，可稍后在“清理未引用图片”中重试。" };
  assert.deepEqual(responseWarnings(data), [data.contentImageWarning]);
  assert.equal(statusWithWarnings("已恢复为内置说明", data), `已恢复为内置说明；警告：${data.contentImageWarning}`);
  assert.equal(statusWithWarnings("已恢复为内置说明", { contentImageWarning: "" }), "已恢复为内置说明", "a save without cleanup problems adds nothing");
  assert.deepEqual(responseWarnings({ warnings: ["a"], contentImageWarning: "b", cleanupWarnings: ["c"] }), ["a", "c", "b"]);
});
