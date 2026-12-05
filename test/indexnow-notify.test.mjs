import assert from "node:assert/strict";
import test from "node:test";
import {
  INDEXNOW_ENDPOINT,
  coursePublicPath,
  createIndexNowChanges,
  createIndexNowNotifier,
  normalizeIndexNowOptions,
} from "../server/indexnow-notify.mjs";

test("indexnow: 未配置密钥或来源非法时停用，不发起请求", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 200 });
  };
  for (const options of [
    {},
    { key: "abc", origin: "https://nkustudy.top", fetchImpl },
    { key: "g".repeat(32), origin: "https://nkustudy.top", fetchImpl },
    { key: "a".repeat(32), origin: "not-a-url", fetchImpl },
  ]) {
    const notifier = createIndexNowNotifier(options);
    assert.equal(notifier.enabled, false);
    assert.deepEqual(await notifier.notify(["https://nkustudy.top/"]), { skipped: "disabled" });
  }
  assert.equal(calls, 0);
});

test("indexnow: 提交体包含 host/key/keyLocation，只保留本站地址并去重", async () => {
  const requests = [];
  const notifier = createIndexNowNotifier({
    key: "0123456789abcdef0123456789abcdef",
    origin: "https://nkustudy.top/",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(notifier.enabled, true);
  const result = await notifier.notify([
    "https://nkustudy.top/",
    " https://nkustudy.top/courses/a/ ",
    "https://nkustudy.top/courses/a/",
    "https://example.com/other",
    "not a url",
  ]);
  assert.deepEqual(result, { ok: true, status: 202, count: 2 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, INDEXNOW_ENDPOINT);
  assert.equal(requests[0].init.method, "POST");
  const body = JSON.parse(requests[0].init.body);
  assert.deepEqual(body, {
    host: "nkustudy.top",
    key: "0123456789abcdef0123456789abcdef",
    keyLocation: "https://nkustudy.top/indexnow-key.txt",
    urlList: ["https://nkustudy.top/", "https://nkustudy.top/courses/a/"],
  });
});

test("indexnow: 网络错误与非受理状态不抛出，空列表不请求", async () => {
  const failing = createIndexNowNotifier({ key: "a".repeat(32), origin: "https://nkustudy.top", fetchImpl: async () => { throw new Error("offline"); } });
  assert.deepEqual(await failing.notify(["https://nkustudy.top/about/"]), { ok: false, error: "network" });
  let calls = 0;
  const rejecting = createIndexNowNotifier({ key: "a".repeat(32), origin: "https://nkustudy.top", fetchImpl: async () => { calls += 1; return new Response(null, { status: 422 }); } });
  assert.deepEqual(await rejecting.notify(["https://nkustudy.top/about/"]), { ok: false, status: 422, count: 1 });
  assert.deepEqual(await rejecting.notify([]), { skipped: "empty" });
  assert.deepEqual(await rejecting.notify(["https://evil.example/"]), { skipped: "empty" });
  assert.equal(calls, 1);
});

test("indexnow changes: 启动基线不通知；课程变化、新增与内容页变化分别通知对应页面", () => {
  const data = {
    "manifest.json": { version: 1, updated: "2026-12-01", courses: [{ id: "a", title: "A", sections: [] }, { id: "b/2", title: "B", sections: [] }] },
    "home.json": { announcement: "hello" },
    "about.json": { title: "关于", content: "x" },
  };
  const changes = createIndexNowChanges({ readDataFile: (name) => data[name] });
  changes.prime();
  assert.deepEqual(changes.flush(), []);

  data["manifest.json"].courses[0].sections.push({ title: "new", files: [] });
  assert.deepEqual(changes.flush(), [coursePublicPath("a")]);
  assert.deepEqual(changes.flush(), []);

  data["manifest.json"].courses.push({ id: "c", title: "C", sections: [] });
  data["home.json"].announcement = "changed";
  assert.deepEqual(changes.flush().sort(), ["/", coursePublicPath("c")]);

  data["manifest.json"].updated = "2026-12-03";
  assert.deepEqual(changes.flush().sort(), ["/", "/courses/"]);

  // 删除课程不会产生通知，也不会在后续发布中复活。
  data["manifest.json"].courses = data["manifest.json"].courses.filter((course) => course.id !== "c");
  assert.deepEqual(changes.flush(), []);
  data["about.json"].content = "y";
  assert.deepEqual(changes.flush(), ["/about/"]);

  // 发布或修改网站公告后通知公告页；水印作用于全站，不在通知范围内。
  data["announcements.json"] = { items: [{ id: "n1", title: "新公告" }] };
  assert.deepEqual(changes.flush(), ["/announcements/"]);
  data["watermark.json"] = { enabled: true, line1: "NKUStudy" };
  assert.deepEqual(changes.flush(), []);
});

test("indexnow options: 课程路径编码与来源规范化", () => {
  assert.equal(coursePublicPath("高等数学 B"), "/courses/" + encodeURIComponent("高等数学 B") + "/");
  const settings = normalizeIndexNowOptions({ key: " A1B2C3D4E5F6A7B8 ", origin: "https://new.nkustudy.top" });
  assert.equal(settings.enabled, true);
  assert.equal(settings.host, "new.nkustudy.top");
  assert.equal(settings.keyLocation, "https://new.nkustudy.top/indexnow-key.txt");
});
