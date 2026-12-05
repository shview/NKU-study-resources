import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { matchRank, searchVisibleFlags } from "../src/lib/course-search.js";

const names = ["高等数学a（上）", "高等数学b（上）", "高等有机化学2", "高等代数与解析几何2-1", "线性代数（工科大类）", "大学物理（伯苓）"];
const ranksFor = (keyword) => names.map((name) => matchRank(name, keyword.toLowerCase()));
const visibleNames = (keyword, options) => names.filter((_, index) => searchVisibleFlags(ranksFor(keyword), options)[index]);

test("课程搜索分级：前缀、中间包含、缩写按序全字、部分命中、不命中", () => {
  assert.equal(matchRank("高等数学a（上）", "高等数学"), 0);
  assert.equal(matchRank("大学高等数学", "高等数学"), 1);
  assert.equal(matchRank("高等数学a（上）", "高数"), 2, "缩写「高数」按序命中「高等数学」");
  assert.equal(matchRank("高等代数与解析几何2-1", "高数"), 2);
  assert.equal(matchRank("高等有机化学2", "高等数学"), 3, "只命中“高等学”，属于部分命中");
  assert.equal(matchRank("高等代数与解析几何2-1", "高等数学"), 3);
  assert.equal(matchRank("线性代数（工科大类）", "高等数学"), null, "命中字数不足");
  assert.equal(matchRank("大学物理（伯苓）", "高数"), null);
});

test("有更优结果时不再带出部分命中的课程", () => {
  // 搜「高等数学」：只有 4 门真正包含关键词的课程；「高等有机化学」「高等代数」是部分命中，不显示。
  assert.deepEqual(visibleNames("高等数学"), ["高等数学a（上）", "高等数学b（上）"]);
});

test("缩写按序全字命中的课程都算更优结果", () => {
  assert.deepEqual(visibleNames("高数"), ["高等数学a（上）", "高等数学b（上）", "高等代数与解析几何2-1"]);
});

test("没有任何更优结果时，部分命中才兜底显示，且最多 20 条", () => {
  // 「大学生物技术N」含“大、学、物”三个字，对「大学物理」只是部分命中。
  const many = Array.from({ length: 30 }, (_, index) => `大学生物技术${index}`);
  const ranks = many.map((name) => matchRank(name, "大学物理"));
  assert.ok(ranks.every((rank) => rank === 3), "这组课程名都只是部分命中");
  assert.equal(searchVisibleFlags(ranks).filter(Boolean).length, 20);
  assert.deepEqual(searchVisibleFlags(ranks).slice(0, 21), [...Array(20).fill(true), false]);
  // 与之相对，只要有一门更优的，其余部分命中全部不显示。
  assert.deepEqual(searchVisibleFlags([3, 1, 3, 3]), [false, true, false, false]);
});

test("全部不命中时什么都不显示；空关键词视为全部命中", () => {
  assert.deepEqual(searchVisibleFlags([null, null]), [false, false]);
  assert.deepEqual(searchVisibleFlags([0, 0, 0]), [true, true, true]);
});

test("被其它条件（如标签筛选）排除的课程不参与“有没有更优结果”的判断", () => {
  // 第一门被标签筛选排除后，剩下的只有部分命中，这时它们才作为兜底显示出来。
  assert.deepEqual(searchVisibleFlags([1, 3, 3], { eligible: (index) => index !== 0 }), [false, true, true]);
  assert.deepEqual(searchVisibleFlags([1, 3, 3], { eligible: () => true }), [true, false, false]);
  assert.deepEqual(searchVisibleFlags([1, 3], { eligible: () => false }), [false, false]);
});

test("课程页用这套规则：页面脚本从 lib 导入，不再自己拼部分命中的兜底", () => {
  const source = fs.readFileSync(new URL("../src/pages/courses/index.astro", import.meta.url), "utf8");
  assert.match(source, /import \{ matchRank, searchVisibleFlags \} from "\.\.\/\.\.\/lib\/course-search\.js";/);
  assert.match(source, /searchVisibleFlags\(ranks, \{ eligible: \(index\) => matchesTags\(listCards\[index\]\) \}\)/);
  assert.doesNotMatch(source, /partialShown/, "封顶 20 条与“仅当无更优结果时才兜底”的规则只在 lib 里实现一份");
});

test("课程资料页默认按更新时间从新到旧排列，没有更新时间的排在最后", () => {
  const source = fs.readFileSync(new URL("../src/pages/courses/index.astro", import.meta.url), "utf8");
  const sort = source.match(/const orderedCourses = \[\.\.\.courses\]\.sort\((\(a, b\) => [^\n]+)\);/);
  assert.ok(sort, "页面构建时对课程列表排序");
  const compare = Function(`return ${sort[1]}`)();
  const keep = (list) => [...list].sort(compare).map((course) => course.title);
  assert.deepEqual(keep([
    { title: "旧", updated: "2026-09-01" }, { title: "无", updated: "" }, { title: "新", updated: "2026-12-03" },
    { title: "中-甲", updated: "2026-11-01" }, { title: "中-乙", updated: "2026-11-01" },
  ]), ["新", "中-甲", "中-乙", "旧", "无"]);
  assert.match(source, /\{orderedCourses\.map\(\(course\) => \(/, "卡片列表用排好序的数组渲染");
  assert.match(source, /按更新时间从新到旧排列/, "页面上告诉访客当前顺序");
});
