import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

// 主页右栏只保留有后台控制入口的内容。「一起维护」卡片是写死在页面里的，后台改不了，
// 2026-12-05 按负责人要求删除；参与维护与捐赠的页面本身（/participate/、/donate/）不受影响。
const home = fs.readFileSync(new URL("../src/pages/index.astro", import.meta.url), "utf8");

test("主页右栏不再写死「一起维护」卡片，快捷入口仍在", () => {
  assert.doesNotMatch(home, /一起维护/);
  assert.doesNotMatch(home, /href="\/donate\/"/, "主页不再直接写死捐赠按钮");
  assert.match(home, /<h2>快捷入口<\/h2>/);
  assert.match(home, /aria-label="快捷入口"/);
});

test("参与维护与捐赠的页面文件都还在", () => {
  for (const page of ["participate.astro", "donate.astro"]) {
    assert.ok(fs.existsSync(new URL(`../src/pages/${page}`, import.meta.url)), `${page} 保留`);
  }
});
