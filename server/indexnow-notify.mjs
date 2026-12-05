import { createHash } from "node:crypto";

// IndexNow：内容发布后主动通知搜索引擎（Bing/Yandex/Naver 等）重新抓取。
// 未配置 INDEXNOW_KEY 时完全停用；通知失败只记录，不影响发布结果，留待下次发布重试。

const KEY_RE = /^[a-f0-9]{8,128}$/i;
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_MAX_URLS = 10_000;

/** 运行数据文件 → 受其影响的公开页面路径（评价页默认不收录，不在其中）。 */
export const DATA_FILE_PAGES = Object.freeze({
  "manifest.json": ["/"],
  "home.json": ["/"],
  "about.json": ["/about/"],
  "participate.json": ["/participate/"],
  "links.json": ["/friends/"],
  "privacy.json": ["/privacy/"],
  "donate.json": ["/donate/"],
  "announcements.json": ["/announcements/"],
  "campus-map-page.json": ["/map/"],
});
// 水印（watermark.json）作用于全站每一个页面，没有“受影响的某一页”可通知；为它提交整站重抓不划算，所以不在表里。

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 24);
}

export function coursePublicPath(courseId) {
  return `/courses/${encodeURIComponent(String(courseId))}/`;
}

/**
 * 发布前后比对运行数据签名，找出受影响的公开页面。
 * readDataFile(name) 返回解析后的 JSON；读不到时按空对象处理。
 */
export function createIndexNowChanges({ readDataFile }) {
  if (typeof readDataFile !== "function") throw new Error("createIndexNowChanges requires readDataFile.");
  const fileSignatures = new Map();
  const courseSignatures = new Map();
  let manifestRest = "";
  let primed = false;

  function read(name) {
    try {
      return readDataFile(name) ?? {};
    } catch {
      return {};
    }
  }

  function trackManifest() {
    const manifest = read("manifest.json");
    const { courses, ...rest } = manifest && typeof manifest === "object" ? manifest : {};
    const restSignature = digest(rest);
    const changedIds = new Set();
    const next = new Map();
    for (const course of Array.isArray(courses) ? courses : []) {
      const id = String(course?.id ?? "");
      const signature = digest(course);
      next.set(id, signature);
      // 新增或内容变化的课程通知对应课程页；被删除的课程不再通知。
      if (primed && courseSignatures.get(id) !== signature) changedIds.add(id);
    }
    const restChanged = primed && restSignature !== manifestRest;
    manifestRest = restSignature;
    courseSignatures.clear();
    for (const [id, signature] of next) courseSignatures.set(id, signature);
    return { restChanged, changedIds };
  }

  return {
    /** 启动时调用一次：记录基线，不产生通知。 */
    prime() {
      trackManifest();
      for (const file of Object.keys(DATA_FILE_PAGES)) {
        if (file !== "manifest.json") fileSignatures.set(file, digest(read(file)));
      }
      primed = true;
    },
    /** 每次静态发布成功后调用：返回需要重新抓取的站内路径，并更新基线。 */
    flush() {
      if (!primed) this.prime();
      const pages = new Set();
      const { restChanged, changedIds } = trackManifest();
      if (restChanged) {
        for (const page of DATA_FILE_PAGES["manifest.json"]) pages.add(page);
        pages.add("/courses/");
      }
      for (const id of changedIds) pages.add(coursePublicPath(id));
      for (const file of Object.keys(DATA_FILE_PAGES)) {
        if (file === "manifest.json") continue;
        const signature = digest(read(file));
        if (fileSignatures.get(file) !== signature) {
          fileSignatures.set(file, signature);
          for (const page of DATA_FILE_PAGES[file]) pages.add(page);
        }
      }
      return [...pages];
    },
  };
}

export function normalizeIndexNowOptions({ key, origin, endpoint = INDEXNOW_ENDPOINT, fetchImpl = globalThis.fetch } = {}) {
  let host = "";
  try {
    host = new URL(String(origin || "")).host;
  } catch {
    host = "";
  }
  const normalizedKey = String(key || "").trim();
  const enabled = KEY_RE.test(normalizedKey) && Boolean(host) && typeof fetchImpl === "function";
  return {
    enabled,
    key: normalizedKey,
    host,
    keyLocation: host ? `https://${host}/indexnow-key.txt` : "",
    endpoint,
    fetchImpl,
  };
}

export function createIndexNowNotifier(options = {}) {
  const settings = normalizeIndexNowOptions(options);
  return {
    enabled: settings.enabled,
    /** urls 为完整地址；只提交本站地址，失败不抛出。 */
    async notify(urls) {
      if (!settings.enabled) return { skipped: "disabled" };
      const urlList = [];
      for (const raw of Array.isArray(urls) ? urls : []) {
        const value = String(raw || "").trim();
        try {
          if (new URL(value).host === settings.host) urlList.push(value);
        } catch {
          // 非法地址直接忽略。
        }
      }
      const unique = [...new Set(urlList)].slice(0, INDEXNOW_MAX_URLS);
      if (!unique.length) return { skipped: "empty" };
      try {
        const response = await settings.fetchImpl(settings.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ host: settings.host, key: settings.key, keyLocation: settings.keyLocation, urlList: unique }),
          signal: AbortSignal.timeout(8_000),
        });
        // 200/202 表示已受理；其余状态不重试，留待下次发布。
        return { ok: response.ok || response.status === 202, status: response.status, count: unique.length };
      } catch {
        return { ok: false, error: "network" };
      }
    },
  };
}
