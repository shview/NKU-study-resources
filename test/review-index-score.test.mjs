import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// 评价索引页（按课程归类）的浏览器端聚合：被标记「不计入均分」的评价不进入均分与评价数，但课程与老师仍然出现。
const source = fs.readFileSync(new URL("../src/pages/reviews.astro", import.meta.url), "utf8");
const script = [...source.matchAll(/<script>\s*([\s\S]*?)<\/script>/g)].map((match) => match[1]).find((code) => code.includes("function scoredGroups"));
assert.ok(script, "the course-grouped index script is present");
const ast = ts.createSourceFile("reviews.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const wanted = ["scoredGroups"];
const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && wanted.includes(node.name?.text));
assert.equal(selected.length, wanted.length);
const pageJs = ts.transpileModule(selected.map((node) => node.getText(ast)).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const libSource = fs.readFileSync(new URL("../src/lib/review-courses.ts", import.meta.url), "utf8");
const libJs = ts.transpileModule(libSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const mirrorSource = fs.readFileSync(new URL("../src/lib/review-page-types.ts", import.meta.url), "utf8");
const mirrorJs = ts.transpileModule(mirrorSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function load(path, code) {
  const context = vm.createContext({ exports: {}, module: { exports: {} } });
  vm.runInContext(code, context);
  return context.exports || context.module.exports;
}

const { normalizeKeyPart, averageOf } = load("review-courses", libJs);
const { countsTowardScore } = load("review-page-types", mirrorJs);
const context = vm.createContext({ exports: {}, normalizeKeyPart, averageOf, countsTowardScore });
vm.runInContext(pageJs, context);
const scoredGroups = context.scoredGroups;

const review = (courseTitle, teacher, rating, scoreExcluded = false) => ({ courseTitle, teacher, rating, content: "x", createdAt: "2026-12-03", id: `${courseTitle}-${teacher}-${rating}`, scoreExcluded });

test("excluded reviews stay in their course/teacher group but leave the average and count", () => {
  const groups = scoredGroups([
    review("高等数学", "张老师", 5),
    review("高等数学", "张老师", 4),
    review("高等数学", "张老师", 1, true),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].average, 4.5);
  assert.equal(groups[0].count, 2);
});

test("a teacher whose only reviews are excluded still appears with 0.0 and a count of 0", () => {
  const groups = scoredGroups([review("高等数学", "李老师", 1, true), review("高等数学", "张老师", 3)]);
  assert.deepEqual(Array.from(groups, (group) => [group.teacher, group.average, group.count]), [
    ["李老师", 0, 0],
    ["张老师", 3, 1],
  ]);
});

test("unmarked legacy reviews (no scoreExcluded field) count as before", () => {
  const legacy = { courseTitle: "大学英语", teacher: "王老师", rating: 4 };
  const [group] = scoredGroups([legacy]);
  assert.equal(group.average, 4);
  assert.equal(group.count, 1);
});

test("the build-time mapping reads the shared scoreCount instead of the raw review count", () => {
  assert.match(source, /count: group\.scoreCount,/, "the static index must use the count that excludes flagged reviews");
  assert.doesNotMatch(source, /count: group\.reviews\.length,/);
});
