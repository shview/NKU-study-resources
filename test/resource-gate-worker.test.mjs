import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import worker, {
  DEFAULT_CORS_ORIGINS,
  DEFAULT_MAX_TTL_SECONDS,
  DEFAULT_PRIVATE_PREFIXES,
  GATE_HEADER,
  canonicalizePath,
  handleRequest,
  parseCorsOrigins,
  parseMaxTtl,
  parseMode,
  parsePrefixes,
  verifyDownloadLink,
} from "../workers/resource-gate/worker.mjs";
import { signDownloadLink } from "../server/campus-network.mjs";

const ORIGIN = "https://resources.nkustudy.top";
const SECRET = "synthetic-forwarding-secret-0123456789abcdef";
const OTHER_SECRET = "another-synthetic-secret-0123456789abcdef";
const NOW_SECONDS = Date.parse("2026-12-03T01:05:00Z") / 1000;
const NOW = new Date(NOW_SECONDS * 1000);
const ETAG = "0123456789abcdef0123456789abcdef";
const COURSE_KEY = "resources/答案/3.10电磁.pptx";
const COURSE_PATH = "/resources/%E7%AD%94%E6%A1%88/3.10%E7%94%B5%E7%A3%81.pptx";
const COURSE_BODY = "0123456789ABCDEFGHIJ";
/** 课程页所在的来源；「打包下载选中」在浏览器里从这个来源跨域读取课程文件。 */
const SITE = "https://nkustudy.top";

/** 独立计算签名：HMAC-SHA256(密钥, "v1\n<编码后的路径>\n<过期时间>") 的十六进制。 */
function signatureFor(path, expires, secret = SECRET) {
  return createHmac("sha256", secret).update(`v1\n${path}\n${expires}`, "utf8").digest("hex");
}

/** 用网站服务器的签发函数生成一条链接（只取路径和查询串）。 */
function linkFor(key, { expiresInSeconds = 600, now = NOW, secret = SECRET } = {}) {
  const url = new URL(signDownloadLink({ origin: ORIGIN, secret, key, now, expiresInSeconds }).url);
  return url.pathname + url.search;
}

function tampered(link) {
  return link.replace(/([0-9a-f])$/, (char) => (char === "0" ? "1" : "0"));
}

/** 与 Workers 运行时的 R2Object / R2ObjectBody 同接口的内存实现：支持 Range 请求头与 If-None-Match。 */
function fakeBucket(catalog) {
  const objects = new Map(Object.entries(catalog).filter(([, value]) => value));
  const calls = [];
  function objectOf(key, slice, range) {
    const entry = objects.get(key);
    if (!entry) return null;
    const size = entry.body.byteLength;
    const base = {
      key,
      size,
      etag: entry.etag || ETAG,
      httpEtag: `"${entry.etag || ETAG}"`,
      uploaded: new Date("2026-09-28T04:12:10Z"),
      httpMetadata: { contentType: entry.contentType, ...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}) },
      writeHttpMetadata(headers) {
        headers.set("content-type", entry.contentType);
        if (entry.cacheControl) headers.set("cache-control", entry.cacheControl);
      },
    };
    if (!slice) return base;
    return {
      ...base,
      body: new ReadableStream({ start(controller) { controller.enqueue(slice); controller.close(); } }),
      range,
    };
  }
  function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || ""));
    if (!match) return {};
    const [, start, end] = match;
    if (start === "" && end === "") return {};
    if (start === "") return { range: { suffix: Math.min(Number(end), size) } };
    const offset = Number(start);
    if (offset >= size) return { unsatisfiable: true };
    return { range: { offset, length: Math.min(end === "" ? size - 1 : Number(end), size - 1) - offset + 1 } };
  }
  return {
    calls,
    async head(key) {
      calls.push({ method: "head", key });
      return objectOf(key);
    },
    async get(key, options = {}) {
      const range = options.range instanceof Headers && options.range.has("range") ? parseRange(options.range.get("range"), objects.get(key)?.body.byteLength || 0) : {};
      calls.push({ method: "get", key, range: Boolean(range.range), conditional: options.onlyIf instanceof Headers && options.onlyIf.has("if-none-match") });
      const entry = objects.get(key);
      if (!entry) return null;
      if (options.onlyIf instanceof Headers) {
        const noneMatch = options.onlyIf.get("if-none-match");
        if (noneMatch && (noneMatch === "*" || noneMatch.includes(entry.etag || ETAG))) return objectOf(key);
      }
      if (range.unsatisfiable) throw new Error("Requested range not satisfiable");
      if (!range.range) return objectOf(key, entry.body);
      const offset = "offset" in range.range ? range.range.offset : entry.body.byteLength - range.range.suffix;
      const length = "length" in range.range ? range.range.length : range.range.suffix;
      return objectOf(key, entry.body.slice(offset, offset + length), range.range);
    },
  };
}

function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(request) {
      const hit = store.get(typeof request === "string" ? request : request.url);
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(typeof request === "string" ? request : request.url, response.clone());
      return new Response("Stored");
    },
  };
}

function bytes(text) {
  return Uint8Array.from(Array.from(text), (char) => char.charCodeAt(0));
}

function catalog() {
  return {
    "content/about/a.png": { body: bytes("PNG-PUBLIC-IMAGE"), contentType: "image/png", cacheControl: "public, max-age=604800" },
    "avatars/0123456789abcdef0123.jpg": { body: bytes("AVATAR"), contentType: "image/jpeg" },
    "guide-sources/rules.pdf": { body: bytes("GUIDE"), contentType: "application/pdf" },
    [COURSE_KEY]: { body: bytes(COURSE_BODY), contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
    "resources/gone.pdf": null,
    "backups/2026.zip": { body: bytes("BACKUP"), contentType: "application/zip" },
    "backups/site-data/2026-07-14/server-config.json": { body: bytes("{\"private\":true}"), contentType: "application/json" },
    "temp/placeholder": { body: bytes(""), contentType: "application/octet-stream" },
    "other/file.pdf": { body: bytes("OTHER"), contentType: "application/pdf" },
  };
}

async function call(path, { method = "GET", headers = {}, mode = "enforce", bucket = fakeBucket(catalog()), env = {}, cache, now = NOW_SECONDS } = {}) {
  // Worker 在处理请求时读取全局 caches；没有注入缓存时保证它不存在（Node 本身也没有这个全局）。
  if (cache) globalThis.caches = { default: cache };
  else delete globalThis.caches;
  const context = { waits: [], waitUntil(promise) { this.waits.push(promise); } };
  const response = await handleRequest(
    new Request(`${ORIGIN}${path}`, { method, headers }),
    { BUCKET: bucket, GATE_SECRET: SECRET, GATE_MODE: mode, ...env },
    context,
    { now: () => now },
  );
  await Promise.all(context.waits);
  delete globalThis.caches;
  return response;
}

test("解析配置：模式、名单与有效期上限回落到文档里的默认值", () => {
  assert.equal(parseMode("enforce"), "enforce");
  assert.equal(parseMode(" Observe "), "observe");
  assert.equal(parseMode("Enforced"), "", "只认 observe 与 enforce");
  assert.equal(parseMode(undefined), "");
  assert.deepEqual(parsePrefixes(undefined, ["a/"]), ["a/"]);
  assert.deepEqual(parsePrefixes("  ", ["a/"]), ["a/"]);
  assert.deepEqual(parsePrefixes("static, /media ,files", []), ["static/", "media/", "files/"]);
  assert.deepEqual(DEFAULT_PRIVATE_PREFIXES, ["backups/", "temp/"]);
  assert.equal(parseMaxTtl(undefined), DEFAULT_MAX_TTL_SECONDS);
  assert.equal(parseMaxTtl("120"), 120);
  assert.equal(parseMaxTtl("0"), 0);
  assert.equal(parseMaxTtl("abc"), 0);
});

test("路径规范化：每个分段解码一次再编码，无法解析或带空分段、. 、.. 的路径拒绝", () => {
  assert.deepEqual(canonicalizePath(COURSE_PATH), { path: COURSE_PATH, key: COURSE_KEY });
  assert.equal(canonicalizePath("/resources/%E7%AC%94%E8%AE%B0%28v2%29%2B%E7%AD%94%E6%A1%88%20%21~._-%27%2A.pdf").key, "resources/笔记(v2)+答案 !~._-'*.pdf");
  // encodeURIComponent 会放过的字符一律转义，十六进制大写，与服务器签出来的形式一致。
  assert.equal(canonicalizePath("/resources/a!b'c(d)e*f.pdf").path, "/resources/a%21b%27c%28d%29e%2Af.pdf");
  assert.equal(canonicalizePath("/resources/%E7%AD%94%e6%a1%88/x.pdf").path, "/resources/%E7%AD%94%E6%A1%88/x.pdf", "十六进制小写的编码规范化成大写");
  assert.equal(canonicalizePath("/resources/a+b.pdf").path, "/resources/a%2Bb.pdf");
  assert.equal(canonicalizePath("/"), null);
  assert.equal(canonicalizePath("resources/a.pdf"), null);
  assert.equal(canonicalizePath("/resources//a.pdf"), null);
  assert.equal(canonicalizePath("/resources/./a.pdf"), null);
  assert.equal(canonicalizePath("/resources/../backups/a.pdf"), null);
  assert.equal(canonicalizePath("/resources/%E4%BD.pdf"), null, "不是合法的 UTF-8 百分号编码");
  assert.equal(canonicalizePath("/resources/100%.pdf"), null);
});

test("校验签名：只接受未过期、有效期不超上限、与路径绑定的签名", async () => {
  const path = "/resources/a.pdf";
  const check = (linkPath, expires, signature, secret = SECRET) => verifyDownloadLink({ secret, path: linkPath, expires: String(expires), signature, now: NOW_SECONDS });
  assert.equal(await check(path, NOW_SECONDS + 300, signatureFor(path, NOW_SECONDS + 300)), true);
  assert.equal(await check(path, NOW_SECONDS + DEFAULT_MAX_TTL_SECONDS + 30, signatureFor(path, NOW_SECONDS + DEFAULT_MAX_TTL_SECONDS + 30)), true, "时钟略有出入时照常放行");
  assert.equal(await check(path, NOW_SECONDS + DEFAULT_MAX_TTL_SECONDS + 600, signatureFor(path, NOW_SECONDS + DEFAULT_MAX_TTL_SECONDS + 600)), false, "有效期超过上限");
  assert.equal(await check(path, NOW_SECONDS, signatureFor(path, NOW_SECONDS)), false, "已到期");
  assert.equal(await check("/resources/b.pdf", NOW_SECONDS + 300, signatureFor(path, NOW_SECONDS + 300)), false, "签名对应别的路径");
  assert.equal(await check(path, NOW_SECONDS + 300, signatureFor(path, NOW_SECONDS + 300, OTHER_SECRET)), false, "密钥不同");
  assert.equal(await check(path, NOW_SECONDS + 299, signatureFor(path, NOW_SECONDS + 300)), false, "过期时间被改动");
  assert.equal(await check(path, "", signatureFor(path, NOW_SECONDS + 300)), false);
  assert.equal(await check(path, "1764723600.5", signatureFor(path, NOW_SECONDS + 300)), false);
  assert.equal(await check(path, NOW_SECONDS + 300, signatureFor(path, NOW_SECONDS + 300).toUpperCase()), false);
  assert.equal(await check(path, NOW_SECONDS + 300, ""), false);
  assert.equal(await verifyDownloadLink({ secret: SECRET, path, expires: null, signature: null, now: NOW_SECONDS }), false);
  assert.equal(await verifyDownloadLink({ secret: SECRET, path, expires: undefined, signature: undefined, now: NOW_SECONDS }), false);
});

test("配置不完整时一律 500 并说明缺什么，不碰存储桶；只接受 GET 与 HEAD", async () => {
  const bucket = fakeBucket(catalog());
  const run = (env) => handleRequest(new Request(`${ORIGIN}/content/about/a.png`), env, {}, { now: () => NOW_SECONDS });
  const missingMode = await run({ BUCKET: bucket, GATE_SECRET: SECRET });
  assert.equal(missingMode.status, 500);
  assert.match(await missingMode.text(), /GATE_MODE/);
  assert.equal(missingMode.headers.get(GATE_HEADER), "misconfigured");
  assert.match(await (await run({ BUCKET: bucket, GATE_SECRET: SECRET, GATE_MODE: "off" })).text(), /GATE_MODE/);
  assert.match(await (await run({ BUCKET: bucket, GATE_SECRET: "short", GATE_MODE: "enforce" })).text(), /GATE_SECRET/);
  assert.match(await (await run({ BUCKET: bucket, GATE_SECRET: SECRET, GATE_MODE: "enforce", GATE_MAX_TTL: "0" })).text(), /GATE_MAX_TTL/);
  assert.match(await (await run({ GATE_SECRET: SECRET, GATE_MODE: "enforce" })).text(), /BUCKET/);
  assert.equal(bucket.calls.length, 0, "配置有问题时不碰存储桶");

  const post = await call("/content/about/a.png", { method: "POST", bucket });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
  assert.equal(post.headers.get(GATE_HEADER), "method");
});

test("强制模式：公开目录照常取文件，保留对象自带的类型与缓存设置，没有则沿用 4 小时", async () => {
  const bucket = fakeBucket(catalog());
  const image = await call("/content/about/a.png", { bucket });
  assert.equal(image.status, 200);
  assert.equal(await image.text(), "PNG-PUBLIC-IMAGE");
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("cache-control"), "public, max-age=604800");
  assert.equal(image.headers.get("etag"), `"${ETAG}"`);
  assert.equal(image.headers.get("last-modified"), "Mon, 28 Sep 2026 04:12:10 GMT");
  assert.equal(image.headers.get("content-length"), "16");
  assert.equal(image.headers.get("accept-ranges"), "bytes");
  assert.equal(image.headers.get(GATE_HEADER), "enforce:allow-public");

  const avatar = await call("/avatars/0123456789abcdef0123.jpg", { bucket });
  assert.equal(avatar.status, 200);
  assert.equal(avatar.headers.get("cache-control"), "max-age=14400", "对象没有缓存设置时用默认值");

  const guide = await call("/guide-sources/rules.pdf?v=3", { bucket });
  assert.equal(guide.status, 200);
  assert.equal(await guide.text(), "GUIDE");

  const head = await call("/content/about/a.png", { method: "HEAD", bucket });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "16");
  assert.equal(await head.text(), "");

  const missing = await call("/content/about/missing.png", { bucket });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");
});

test("强制模式：课程文件必须带服务器签发的有效链接，取到的内容不缓存", async () => {
  const bucket = fakeBucket(catalog());
  const link = linkFor(COURSE_KEY);
  assert.equal(link.slice(0, COURSE_PATH.length), COURSE_PATH, "链接路径就是公开直链的路径");

  const allowed = await call(link, { bucket });
  assert.equal(allowed.status, 200);
  assert.equal(await allowed.text(), COURSE_BODY);
  assert.equal(allowed.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.equal(allowed.headers.get("cache-control"), "private, no-store");
  assert.equal(allowed.headers.get(GATE_HEADER), "enforce:allow-signed");
  assert.deepEqual(bucket.calls, [{ method: "get", key: COURSE_KEY, range: false, conditional: false }]);

  const head = await call(link, { method: "HEAD", bucket });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "20");
  assert.equal(await head.text(), "");

  const expired = linkFor(COURSE_KEY, { now: new Date((NOW_SECONDS - 700) * 1000) });
  // 服务器不会签出超过 10 分钟的链接；这里手工构造一条，确认 Worker 自己也拦。
  const tooLong = `${COURSE_PATH}?nk_exp=${NOW_SECONDS + 3600}&nk_sig=${signatureFor(COURSE_PATH, NOW_SECONDS + 3600)}`;
  for (const [label, path] of [
    ["没有签名", COURSE_PATH],
    ["签名被改动", tampered(link)],
    ["已过期", expired],
    ["有效期超过上限", tooLong],
    ["签名对应别的文件", `${COURSE_PATH}?nk_exp=${NOW_SECONDS + 300}&nk_sig=${signatureFor("/resources/gone.pdf", NOW_SECONDS + 300)}`],
    ["密钥不同", linkFor(COURSE_KEY, { secret: OTHER_SECRET })],
    ["过期时间被改动", link.replace(/nk_exp=\d+/, `nk_exp=${NOW_SECONDS + 299}`)],
    ["参数名不对", link.replace("nk_sig=", "sig=")],
  ]) {
    const response = await call(path, { bucket });
    assert.equal(response.status, 403, label);
    assert.match(await response.text(), /重新点击下载/, label);
    assert.equal(response.headers.get(GATE_HEADER), "enforce:block", label);
    assert.equal(response.headers.get("cache-control"), "no-store", label);
  }
  assert.equal(bucket.calls.filter((item) => item.method === "get").length, 1, "被拦截的请求不碰存储桶");

  const blockedHead = await call(COURSE_PATH, { method: "HEAD", bucket });
  assert.equal(blockedHead.status, 403);
  assert.equal(await blockedHead.text(), "");

  // 签名有效但文件已不存在：照实回 404。
  assert.equal((await call(linkFor("resources/gone.pdf"), { bucket })).status, 404);
});

test("强制模式：名单之外的路径一律 404，即使带着为它专门算出来的签名", async () => {
  const bucket = fakeBucket(catalog());
  for (const path of ["/", "/other/file.pdf", "/resources/", "/resources/%E4%BD.pdf", "/other/x?nk_exp=1&nk_sig=abc"]) {
    const response = await call(path, { bucket });
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get(GATE_HEADER), "enforce:block", path);
    assert.doesNotMatch(await response.text(), /OTHER/, path);
  }
  const forged = `/other/file.pdf?nk_exp=${NOW_SECONDS + 300}&nk_sig=${signatureFor("/other/file.pdf", NOW_SECONDS + 300)}`;
  assert.equal((await call(forged, { bucket })).status, 404, "签名目录之外的路径即使签名对也不放行");
  assert.equal(bucket.calls.length, 0, "名单之外不碰存储桶");

  const head = await call("/other/file.pdf", { method: "HEAD", bucket });
  assert.equal(head.status, 404);
  assert.equal(await head.text(), "");
});

test("私有目录：backups/、temp/ 两种模式下都回 404，不碰存储桶、不写缓存；带签名或换了编码也一样", async () => {
  const cache = fakeCache();
  const bucket = fakeBucket(catalog());
  const forged = `/backups/2026.zip?nk_exp=${NOW_SECONDS + 300}&nk_sig=${signatureFor("/backups/2026.zip", NOW_SECONDS + 300)}`;
  for (const mode of ["observe", "enforce"]) {
    for (const path of ["/backups/2026.zip", "/backups/site-data/2026-07-14/server-config.json", "/temp/placeholder", forged, "/%62ackups/2026.zip"]) {
      const response = await call(path, { mode, bucket, cache });
      assert.equal(response.status, 404, `${mode} ${path}`);
      assert.equal(response.headers.get(GATE_HEADER), "deny:private", `${mode} ${path}`);
      assert.equal(await response.text(), "Not found.", `${mode} ${path}`);
    }
    const head = await call("/backups/2026.zip", { mode, method: "HEAD", bucket, cache });
    assert.equal(head.status, 404, mode);
    assert.equal(head.headers.get(GATE_HEADER), "deny:private", mode);
    assert.equal(await head.text(), "", mode);
  }
  assert.equal(bucket.calls.length, 0, "私有目录不碰存储桶");
  assert.equal(cache.store.size, 0, "私有目录不写缓存");

  // 对象名区分大小写：换个大小写不在私有名单里，但桶里也没有这样的对象，照样取不到备份。
  const otherCase = await call("/Backups/2026.zip", { mode: "observe", bucket, cache });
  assert.equal(otherCase.status, 404);
  assert.doesNotMatch(await otherCase.text(), /BACKUP/);
});

test("强制模式：断点续传与条件请求交给 R2 处理，行为与 R2 自定义域一致", async () => {
  const bucket = fakeBucket(catalog());
  const link = linkFor(COURSE_KEY);
  const first = await call(link, { headers: { Range: "bytes=0-9" }, bucket });
  assert.equal(first.status, 206);
  assert.equal(first.headers.get("content-range"), "bytes 0-9/20");
  assert.equal(first.headers.get("content-length"), "10");
  assert.equal(await first.text(), "0123456789");

  const suffix = await call(link, { headers: { Range: "bytes=-5" }, bucket });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), "bytes 15-19/20");
  assert.equal(await suffix.text(), "FGHIJ");

  assert.equal((await call(link, { headers: { Range: "bytes=999-1000" }, bucket })).status, 416);

  const notModified = await call(link, { headers: { "If-None-Match": `"${ETAG}"` }, bucket });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("etag"), `"${ETAG}"`);
  assert.equal(await notModified.text(), "");

  const modified = await call(link, { headers: { "If-None-Match": '"other"' }, bucket });
  assert.equal(modified.status, 200);
  assert.equal(await modified.text(), COURSE_BODY);
});

test("强制模式：公开目录走 Cloudflare 缓存，凭签名取到的文件和带 Range、条件请求头的请求不缓存", async () => {
  const cache = fakeCache();
  const bucket = fakeBucket(catalog());
  const first = await call("/content/about/a.png?v=2", { bucket, cache });
  assert.equal(await first.text(), "PNG-PUBLIC-IMAGE");
  const second = await call("/content/about/a.png?v=9", { bucket, cache });
  assert.equal(await second.text(), "PNG-PUBLIC-IMAGE");
  assert.equal(second.headers.get(GATE_HEADER), "enforce:allow-public", "命中缓存也带上判定标记");
  assert.deepEqual([...cache.store.keys()], [`${ORIGIN}/content/about/a.png`], "缓存键不含查询串，同一文件只存一份");
  assert.equal(bucket.calls.length, 1, "第二次命中缓存，不再取 R2");
  assert.equal(cache.store.values().next().value.headers.get(GATE_HEADER), null, "缓存里的副本不带判定标记");

  const ranged = await call("/content/about/a.png", { headers: { Range: "bytes=0-2" }, bucket, cache });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), "PNG");
  assert.equal(bucket.calls.length, 2, "Range 请求不经过缓存");

  const head = await call("/content/about/a.png", { method: "HEAD", bucket, cache });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "16");
  assert.equal(bucket.calls.length, 2, "已缓存的文件 HEAD 也从缓存回答");

  const before = bucket.calls.length;
  const link = linkFor(COURSE_KEY);
  await call(link, { bucket, cache });
  await call(link, { bucket, cache });
  assert.equal(bucket.calls.length, before + 2, "凭签名取到的文件每次都从 R2 取");
  assert.equal(cache.store.size, 1, "签名内容不写入缓存");

  const conditional = await call("/content/about/a.png", { headers: { "If-None-Match": `"${ETAG}"` }, bucket, cache });
  assert.equal(conditional.status, 304);
  assert.equal(bucket.calls.length, before + 3, "条件请求不经过缓存");
});

test("观测模式：除私有目录外的请求照常放行并缓存，只在响应头里标出强制模式下的结果", async () => {
  const cache = fakeCache();
  const bucket = fakeBucket(catalog());
  const unsigned = await call(COURSE_PATH, { mode: "observe", bucket, cache });
  assert.equal(unsigned.status, 200);
  assert.equal(await unsigned.text(), COURSE_BODY);
  assert.equal(unsigned.headers.get(GATE_HEADER), "observe:would-block");
  assert.equal(unsigned.headers.get("cache-control"), "max-age=14400", "观测模式下沿用原来的缓存设置");

  // backups/、temp/ 是私有目录，观测模式下也不放行（见「私有目录」）；名单之外的其它路径才照常交给 R2。
  const outside = await call("/other/file.pdf", { mode: "observe", bucket, cache });
  assert.equal(outside.status, 200);
  assert.equal(await outside.text(), "OTHER");
  assert.equal(outside.headers.get(GATE_HEADER), "observe:would-block");

  const signed = await call(linkFor(COURSE_KEY), { mode: "observe", bucket, cache });
  assert.equal(signed.status, 200);
  assert.equal(signed.headers.get(GATE_HEADER), "observe:allow-signed");
  assert.equal(signed.headers.get("cache-control"), "max-age=14400", "观测模式下内容本来就是公开的，照常可缓存");

  const image = await call("/content/about/a.png", { mode: "observe", bucket, cache });
  assert.equal(image.headers.get(GATE_HEADER), "observe:allow-public");
  assert.equal(image.headers.get("cache-control"), "public, max-age=604800");
  assert.deepEqual([...cache.store.keys()].sort(), [`${ORIGIN}/other/file.pdf`, `${ORIGIN}/content/about/a.png`, `${ORIGIN}${COURSE_PATH}`].sort(), "每个文件一份缓存，同一文件的带签名与不带签名请求共用");

  assert.equal((await call("/content/about/missing.png", { mode: "observe", bucket, cache })).status, 404);
  assert.equal((await call("/resources/%E4%BD.pdf", { mode: "observe", bucket, cache })).status, 404);
});

test("服务器与 Worker 互通：网站签出的链接 Worker 两种模式下都能取到同一个文件，密钥不同则被拦", async () => {
  const key = "resources/笔记(v2)+答案 !~._-'*.pdf";
  const bucket = fakeBucket({ ...catalog(), [key]: { body: bytes("SPECIAL"), contentType: "application/pdf" } });
  const link = linkFor(key);
  for (const mode of ["observe", "enforce"]) {
    const response = await call(link, { mode, bucket });
    assert.equal(response.status, 200, mode);
    assert.equal(await response.text(), "SPECIAL", mode);
  }
  assert.equal((await call(linkFor(key, { secret: OTHER_SECRET }), { bucket })).status, 403);
});

test("名单可以用环境变量改写", async () => {
  const bucket = fakeBucket({ ...catalog(), "static/logo.svg": { body: bytes("SVG"), contentType: "image/svg+xml" } });
  const env = { GATE_PUBLIC_PREFIXES: "static", GATE_SIGNED_PREFIXES: "files, resources" };
  assert.equal((await call("/static/logo.svg", { bucket, env })).status, 200);
  assert.equal((await call("/avatars/0123456789abcdef0123.jpg", { bucket, env })).status, 404, "没列进名单的目录不再公开");
  assert.equal((await call(linkFor(COURSE_KEY), { bucket, env })).status, 200);
});

test("私有名单可以用 GATE_PRIVATE_PREFIXES 改写，并且优先于公开名单", async () => {
  const bucket = fakeBucket({ ...catalog(), "private-files/a.txt": { body: bytes("PRIVATE"), contentType: "text/plain" } });
  const env = { GATE_PRIVATE_PREFIXES: "private-files" };
  const both = await call("/private-files/a.txt", { mode: "observe", bucket, env: { ...env, GATE_PUBLIC_PREFIXES: "private-files" } });
  assert.equal(both.status, 404, "同时列进公开名单也不放行");
  assert.equal(both.headers.get(GATE_HEADER), "deny:private");
  assert.equal(bucket.calls.length, 0);

  const rewritten = await call("/backups/2026.zip", { mode: "observe", bucket, env });
  assert.equal(rewritten.status, 200);
  assert.equal(rewritten.headers.get(GATE_HEADER), "observe:would-block", "改写后默认的私有目录回到名单之外的待遇");
});

test("跨域：站点来源的响应带允许跨域读取的头，其它来源和不带来源的请求不带；全部带 Vary: Origin", async () => {
  const bucket = fakeBucket(catalog());
  const page = await call(COURSE_PATH, { mode: "observe", bucket, headers: { Origin: SITE } });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), COURSE_BODY);
  assert.equal(page.headers.get("access-control-allow-origin"), SITE, "课程页「打包下载选中」靠这一行读取文件");
  assert.equal(page.headers.get("vary"), "Origin");
  assert.equal(page.headers.get("access-control-allow-credentials"), null, "页面读取时不带凭据，不需要这一项");

  const preview = await call("/content/about/a.png", { mode: "observe", bucket, headers: { Origin: "https://new.nkustudy.top" } });
  assert.equal(preview.headers.get("access-control-allow-origin"), "https://new.nkustudy.top");

  const others = { "别的站点": "https://example.com", "伪装成子域名": "https://nkustudy.top.example.com", "只有域名": "nkustudy.top" };
  for (const [label, origin] of Object.entries(others)) {
    const response = await call(COURSE_PATH, { mode: "observe", bucket, headers: { Origin: origin } });
    assert.equal(response.status, 200, label);
    assert.equal(await response.text(), COURSE_BODY, label);
    assert.equal(response.headers.get("access-control-allow-origin"), null, label);
    assert.equal(response.headers.get("vary"), "Origin", label);
  }
  const anonymous = await call(COURSE_PATH, { mode: "observe", bucket });
  assert.equal(anonymous.headers.get("access-control-allow-origin"), null, "不带来源的请求");
  assert.equal(anonymous.headers.get("vary"), "Origin", "不带来源的请求");
});

test("跨域：名单内来源的预检回 204 并说明允许的方法与请求头；其它来源和其它方法照旧 405，都不碰存储桶", async () => {
  const bucket = fakeBucket(catalog());
  const preflight = await call(COURSE_PATH, {
    mode: "observe",
    method: "OPTIONS",
    bucket,
    headers: { Origin: SITE, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "range" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(await preflight.text(), "");
  assert.equal(preflight.headers.get("access-control-allow-origin"), SITE);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
  assert.equal(preflight.headers.get("access-control-allow-headers"), "range");
  assert.equal(preflight.headers.get("access-control-max-age"), "86400");
  assert.equal(preflight.headers.get("cache-control"), "no-store");

  const stranger = await call(COURSE_PATH, { mode: "observe", method: "OPTIONS", bucket, headers: { Origin: "https://example.com", "Access-Control-Request-Method": "GET" } });
  assert.equal(stranger.status, 405);
  assert.equal(stranger.headers.get("access-control-allow-origin"), null);
  assert.equal(stranger.headers.get(GATE_HEADER), "method");

  const sitePost = await call(COURSE_PATH, { mode: "observe", method: "POST", bucket, headers: { Origin: SITE } });
  assert.equal(sitePost.status, 405, "名单内来源也不代表能写入");
  assert.equal(sitePost.headers.get("access-control-allow-origin"), SITE, "拒绝的响应同样让站点脚本读到状态");
  assert.equal(bucket.calls.length, 0, "预检和被拒绝的方法都不碰存储桶");
});

test("跨域：错误响应也带跨域头，页面脚本才读得到失败原因；命中缓存、304、HEAD 同样带，缓存里的副本不带", async () => {
  const cache = fakeCache();
  const bucket = fakeBucket(catalog());
  const blocked = await call(COURSE_PATH, { bucket, headers: { Origin: SITE } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("access-control-allow-origin"), SITE, "否则页面脚本只能看到 Failed to fetch");
  assert.equal((await call("/backups/2026.zip", { bucket, headers: { Origin: SITE } })).headers.get("access-control-allow-origin"), SITE);
  const broken = await handleRequest(
    new Request(`${ORIGIN}/content/about/a.png`, { headers: { Origin: SITE } }),
    { GATE_SECRET: SECRET, GATE_MODE: "enforce" },
    {},
    { now: () => NOW_SECONDS },
  );
  assert.equal(broken.status, 500);
  assert.equal(broken.headers.get("access-control-allow-origin"), SITE, "配置不完整的说明也让站点读得到");

  await call("/content/about/a.png", { bucket, cache });
  const stored = cache.store.values().next().value;
  assert.equal(stored.headers.get("access-control-allow-origin"), null, "缓存里的副本不带跨域头");
  assert.equal(stored.headers.get("vary"), null);
  const hit = await call("/content/about/a.png?v=5", { bucket, cache, headers: { Origin: SITE } });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("access-control-allow-origin"), SITE, "命中缓存也按当次请求的来源回答");
  assert.equal((await call("/content/about/a.png?v=6", { bucket, cache })).headers.get("access-control-allow-origin"), null);
  assert.equal(bucket.calls.length, 1, "这几次都来自缓存");

  const notModified = await call("/content/about/a.png", { bucket, cache, headers: { Origin: SITE, "If-None-Match": `"${ETAG}"` } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("access-control-allow-origin"), SITE);
  const head = await call(linkFor(COURSE_KEY), { bucket, method: "HEAD", headers: { Origin: SITE } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("access-control-allow-origin"), SITE);
});

test("跨域：名单可以用 GATE_CORS_ORIGINS 改写（完整来源，忽略大小写与末尾斜杠）", async () => {
  const bucket = fakeBucket(catalog());
  const env = { GATE_CORS_ORIGINS: "https://demo.example/, https://nkustudy.top" };
  const headerFor = (origin, extra = {}) => call("/guide-sources/rules.pdf", { bucket, env: { ...env, ...extra }, headers: { Origin: origin } }).then((response) => response.headers.get("access-control-allow-origin"));
  assert.equal(await headerFor("https://demo.example"), "https://demo.example");
  assert.equal(await headerFor("HTTPS://NKUSTUDY.TOP"), "https://nkustudy.top");
  assert.equal(await headerFor("https://new.nkustudy.top"), null, "改写后默认名单不再生效");
  assert.equal(await headerFor("https://new.nkustudy.top", { GATE_CORS_ORIGINS: "  " }), "https://new.nkustudy.top", "留空回落到默认名单");
  assert.equal(await headerFor(SITE, { GATE_CORS_ORIGINS: " , " }), null, "只写了分隔符就是谁都不允许，与目录名单的写法一致");
  assert.deepEqual(parseCorsOrigins("https://a.top, https://a.top/, https://b.top/"), ["https://a.top", "https://b.top"]);
  assert.deepEqual(parseCorsOrigins(undefined), DEFAULT_CORS_ORIGINS);
});

test("默认导出就是处理函数", async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/guide-sources/rules.pdf`), { BUCKET: fakeBucket(catalog()), GATE_SECRET: SECRET, GATE_MODE: "enforce" }, { waitUntil() {} });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(GATE_HEADER), "enforce:allow-public");
});
