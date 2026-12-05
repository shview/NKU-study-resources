/**
 * NKUStudy 资源域名门卫（Cloudflare Worker），挂在 resources.nkustudy.top 前面。
 *
 * 代替 R2 自定义域把桶里的文件发给访问者，并决定谁能取课程文件：
 * - avatars/、content/、guide-sources/：公开，任何人都能取，可以缓存。
 * - resources/（课程资源）：必须带本站服务器签发的短期签名链接，签名校验通过才从 R2 取，不缓存。
 * - backups/、temp/（备份与临时文件）：两种模式下一律不给，观测模式下也不交给 R2。
 * - 其它路径：观测模式照常交给 R2（多半是 404），强制模式返回 404。
 *
 * 两种模式：
 * - observe：只观测。除 backups/、temp/ 外的请求照常从 R2 取文件，和挂在 Worker 之前的行为一致，
 *   只在响应头 x-nk-gate 里标出「换成强制模式后会怎样」（would-block）。
 * - enforce：真正拦截。没有有效签名的课程文件返回 403，名单之外的路径返回 404。
 *
 * 绑定与变量（在 Cloudflare 控制台配置，见同目录 README.md）：
 * - R2 绑定，名称必须是 BUCKET，指向资源桶。
 * - GATE_SECRET：与本站服务器 DOWNLOAD_LINK_SECRET 相同的共享密钥（设为加密变量），至少 32 位。
 * - GATE_MODE：observe 或 enforce。
 * 可选：GATE_PUBLIC_PREFIXES（逗号分隔，默认 avatars/,content/,guide-sources/）、
 *       GATE_SIGNED_PREFIXES（默认 resources/）、GATE_MAX_TTL（签名链接的最长有效期秒数，默认 600）、
 *       GATE_PRIVATE_PREFIXES（两种模式下都不给的目录，逗号分隔，默认 backups/,temp/；优先于公开与签名名单）、
 *       GATE_CORS_ORIGINS（允许用脚本跨域读取文件的站点来源，逗号分隔，默认 https://nkustudy.top 和
 *       https://new.nkustudy.top）。课程页「打包下载选中」要在浏览器里跨域读取课程文件，靠的就是这个：
 *       来源在名单里的请求，响应带 Access-Control-Allow-Origin；R2 存储桶自己的跨域配置在 Worker 后面不再生效。
 *
 * 本文件没有依赖。签名格式与 server/campus-network.mjs 的 signDownloadLink 一致，
 * 由 test/resource-gate-worker.test.mjs 做两边互通验证；改动任何一边都要同时改另一边。
 */

export const DEFAULT_PUBLIC_PREFIXES = Object.freeze(["avatars/", "content/", "guide-sources/"]);
export const DEFAULT_SIGNED_PREFIXES = Object.freeze(["resources/"]);
/** 从来不该公开的目录：备份与临时文件。观测模式下别的路径都放行，只有这些始终回 404。 */
export const DEFAULT_PRIVATE_PREFIXES = Object.freeze(["backups/", "temp/"]);
export const DEFAULT_MAX_TTL_SECONDS = 600;
/** 服务器与 Cloudflare 的时钟可能有出入；有效期超出上限不到这么多秒的链接照常放行。 */
export const CLOCK_SKEW_SECONDS = 60;
export const GATE_HEADER = "x-nk-gate";
/** 可以用脚本跨域读取文件的站点来源（协议 + 域名 + 端口，完整匹配）。 */
export const DEFAULT_CORS_ORIGINS = Object.freeze(["https://nkustudy.top", "https://new.nkustudy.top"]);
const CORS_METHODS = "GET, HEAD, OPTIONS";
/** 浏览器记住预检结果的时间（秒）。 */
const CORS_MAX_AGE_SECONDS = "86400";

const MODES = Object.freeze(["observe", "enforce"]);
const EXPIRES_PARAM = "nk_exp";
const SIGNATURE_PARAM = "nk_sig";
/** 签名载荷的版本前缀，与服务器 DOWNLOAD_LINK_PAYLOAD_VERSION 相同。 */
const PAYLOAD_VERSION = "v1";
/** 出现这些请求头时不去缓存里取，直接交给 R2 按请求头处理（断点续传、缓存校验）。 */
const CONDITIONAL_HEADERS = Object.freeze(["range", "if-match", "if-none-match", "if-modified-since", "if-unmodified-since"]);
/** 对象没有自带缓存设置时沿用 R2 自定义域的默认值（4 小时）。 */
const DEFAULT_CACHE_CONTROL = "max-age=14400";
const PRIVATE_CACHE_CONTROL = "private, no-store";
const EXPIRED_MESSAGE = "下载链接无效或已过期，请回到 NKUStudy 的课程页面重新点击下载。";
const NOT_FOUND_MESSAGE = "Not found.";
const encoder = new TextEncoder();

export function parseMode(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  return MODES.includes(mode) ? mode : "";
}

/** "avatars/, content" → ["avatars/", "content/"]；空值回落到默认名单。 */
export function parsePrefixes(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  return Object.freeze(String(value)
    .split(",")
    .map((item) => item.trim().replace(/^\/+/, ""))
    .filter(Boolean)
    .map((item) => (item.endsWith("/") ? item : `${item}/`)));
}

export function parseMaxTtl(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_MAX_TTL_SECONDS;
  const seconds = Number(String(value).trim());
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 604_800 ? seconds : 0;
}

/** "https://a.top, https://b.top/" → ["https://a.top", "https://b.top"]（小写、去掉末尾斜杠、去重）；空值回落到默认名单。 */
export function parseCorsOrigins(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_CORS_ORIGINS;
  return Object.freeze([...new Set(String(value)
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean))]);
}

/**
 * 请求的来源（Origin 头）在名单里时返回这个来源，否则返回空串。
 * 凭据不参与（页面以 credentials: "omit" 读取），所以不需要 Access-Control-Allow-Credentials。
 */
export function allowedOrigin(request, env) {
  const origin = String(request.headers.get("origin") || "").trim().toLowerCase();
  return origin && parseCorsOrigins(env?.GATE_CORS_ORIGINS).includes(origin) ? origin : "";
}

function isPreflight(request, env) {
  return request.method === "OPTIONS" && Boolean(allowedOrigin(request, env)) && request.headers.has("access-control-request-method");
}

/** 响应是否带允许跨域读取的头取决于请求的来源，所以一律带 Vary: Origin。 */
function withCors(response, origin) {
  const headers = new Headers(response.headers);
  const vary = (headers.get("vary") || "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!vary.some((item) => item.toLowerCase() === "origin")) vary.push("Origin");
  headers.set("vary", vary.join(", "));
  if (origin) headers.set("access-control-allow-origin", origin);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** RFC 3986 严格编码：只保留 A-Z a-z 0-9 - _ . ~（encodeURIComponent 会放过的 !'()* 也转义）。 */
function encodeSegment(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * 把请求路径规范化：每个路径分段解码一次再重新编码。
 * 返回 { path（编码后的路径，用来验签）, key（解码后的 R2 对象键）}；
 * 不是合法的百分号编码、含有空分段或 . / .. 分段时返回 null。
 */
export function canonicalizePath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return null;
  const keys = [];
  const segments = [];
  for (const raw of pathname.slice(1).split("/")) {
    let decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!decoded || decoded === "." || decoded === "..") return null;
    keys.push(decoded);
    segments.push(encodeSegment(decoded));
  }
  return { path: `/${segments.join("/")}`, key: keys.join("/") };
}

function timingSafeEqualText(left, right) {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return mismatch === 0;
}

/**
 * 校验签名链接：签名是 HMAC-SHA256(密钥, "v1\n<编码后的路径>\n<过期时间>") 的十六进制。
 * 过期、有效期超过上限、位数或格式不对都判为无效。
 */
export async function verifyDownloadLink({ secret, path, expires, signature, now = Date.now() / 1000, maxTtl = DEFAULT_MAX_TTL_SECONDS }) {
  const expiresText = String(expires ?? "");
  const signatureText = String(signature ?? "");
  if (!/^[0-9]{1,12}$/.test(expiresText) || !/^[0-9a-f]{64}$/.test(signatureText)) return false;
  const expiresAt = Number(expiresText);
  if (!(expiresAt > now) || expiresAt - now > maxTtl + CLOCK_SKEW_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${PAYLOAD_VERSION}\n${path}\n${expiresText}`));
  const expected = Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return timingSafeEqualText(expected, signatureText);
}

/**
 * 判定一个请求：allow-public（公开目录）、allow-signed（签名目录且签名有效）或 block。
 * block 时 reason 为 private（两种模式下都不给的目录）、signature（签名目录但签名无效）或 outside（名单之外）。
 */
export async function decide({ canonical, searchParams, secret, publicPrefixes, signedPrefixes, privatePrefixes = DEFAULT_PRIVATE_PREFIXES, now, maxTtl }) {
  if (!canonical || !canonical.key) return { verdict: "block", reason: "outside" };
  if (privatePrefixes.some((prefix) => canonical.key.startsWith(prefix))) return { verdict: "block", reason: "private" };
  if (publicPrefixes.some((prefix) => canonical.key.startsWith(prefix))) return { verdict: "allow-public", reason: "public" };
  if (signedPrefixes.some((prefix) => canonical.key.startsWith(prefix))) {
    const valid = await verifyDownloadLink({
      secret,
      path: canonical.path,
      expires: searchParams.get(EXPIRES_PARAM),
      signature: searchParams.get(SIGNATURE_PARAM),
      now,
      maxTtl,
    });
    return valid ? { verdict: "allow-signed", reason: "signed" } : { verdict: "block", reason: "signature" };
  }
  return { verdict: "block", reason: "outside" };
}

function textResponse(request, status, message, label, extraHeaders = {}) {
  return new Response(request.method === "HEAD" ? null : message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", [GATE_HEADER]: label, ...extraHeaders },
  });
}

function cacheStore() {
  return typeof caches !== "undefined" && caches && caches.default ? caches.default : null;
}

function hasPrefix(key, prefixes) {
  return prefixes.some((prefix) => key.startsWith(prefix));
}

/** R2 按请求头返回的分段范围：{ offset, length } 或 { suffix } 两种写法。 */
function partialRange(object) {
  const range = object.range;
  if (!range || typeof range !== "object") return null;
  if (Number.isFinite(range.offset) && Number.isFinite(range.length)) return { offset: range.offset, length: range.length };
  if (Number.isFinite(range.suffix) && Number.isFinite(object.size)) {
    return { offset: Math.max(object.size - range.suffix, 0), length: Math.min(range.suffix, object.size) };
  }
  return null;
}

function objectHeaders(object, { privateContent }) {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("last-modified", object.uploaded.toUTCString());
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", privateContent ? PRIVATE_CACHE_CONTROL : (headers.get("cache-control") || DEFAULT_CACHE_CONTROL));
  return headers;
}

/**
 * 从 R2 取对象并组装响应，保留 R2 自定义域原有的行为：Content-Type 等 HTTP 元数据、ETag、
 * 断点续传（Range → 206）、条件请求（If-None-Match 等 → 304 / 412）、HEAD 不带正文。
 * cacheable 时先查 Cloudflare 缓存，未命中再取 R2 并写回缓存；缓存键不含查询串，同一文件只存一份。
 */
async function serveFromBucket(request, env, ctx, { canonical, cacheable, privateContent }) {
  const conditional = CONDITIONAL_HEADERS.some((name) => request.headers.has(name));
  const cache = cacheable && !conditional ? cacheStore() : null;
  const cacheKey = new Request(`${new URL(request.url).origin}${canonical.path}`, { method: "GET" });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return new Response(request.method === "HEAD" ? null : hit.body, { status: hit.status, headers: new Headers(hit.headers) });
  }

  let object;
  try {
    object = request.method === "HEAD"
      ? await env.BUCKET.head(canonical.key)
      : await env.BUCKET.get(canonical.key, { range: request.headers, onlyIf: request.headers });
  } catch (error) {
    // 满足不了的分段范围（例如超出了文件末尾）按 S3 的惯例回 416，不当作内部错误。
    if (request.headers.has("range")) return textResponse(request, 416, "Requested range not satisfiable.", "range");
    throw error;
  }
  if (!object) return textResponse(request, 404, NOT_FOUND_MESSAGE, "missing");

  const headers = objectHeaders(object, { privateContent });
  if (!object.body) {
    // HEAD，或者条件请求未满足：只回元数据。
    const status = request.method === "HEAD" ? 200 : (request.headers.has("if-none-match") || request.headers.has("if-modified-since") ? 304 : 412);
    headers.set("content-length", String(object.size));
    return new Response(null, { status, headers });
  }

  const range = request.headers.has("range") ? partialRange(object) : null;
  if (range) {
    headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
    headers.set("content-length", String(range.length));
  } else {
    headers.set("content-length", String(object.size));
  }
  const response = new Response(object.body, { status: range ? 206 : 200, headers });
  if (cache && !range && !privateContent) {
    const stored = cache.put(cacheKey, response.clone()).catch(() => undefined);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(stored);
  }
  return response;
}

function configurationError(env) {
  if (!parseMode(env.GATE_MODE)) return "GATE_MODE 必须设为 observe 或 enforce。";
  if (typeof env.GATE_SECRET !== "string" || env.GATE_SECRET.trim().length < 32) return "GATE_SECRET 未设置或不足 32 位。";
  if (!parseMaxTtl(env.GATE_MAX_TTL)) return "GATE_MAX_TTL 必须是 1 到 604800 之间的整数秒。";
  if (!env.BUCKET || typeof env.BUCKET.get !== "function" || typeof env.BUCKET.head !== "function") return "缺少名为 BUCKET 的 R2 绑定。";
  return "";
}

/** 判定一个请求并取文件。deps.now 用于测试注入时间。 */
async function handleGateRequest(request, env, ctx, { now = () => Date.now() / 1000 } = {}) {
  const problem = configurationError(env);
  if (problem) return textResponse(request, 500, `资源域名门卫没有配置完整：${problem}`, "misconfigured");
  if (request.method !== "GET" && request.method !== "HEAD") {
    // 浏览器脚本跨域读取前的预检：来源在名单里就直接放行，不碰存储桶；其它方法照旧 405。
    if (isPreflight(request, env)) {
      const requestedHeaders = request.headers.get("access-control-request-headers");
      return new Response(null, {
        status: 204,
        headers: {
          "cache-control": "no-store",
          "access-control-allow-methods": CORS_METHODS,
          "access-control-max-age": CORS_MAX_AGE_SECONDS,
          ...(requestedHeaders ? { "access-control-allow-headers": requestedHeaders } : {}),
        },
      });
    }
    return textResponse(request, 405, "Method not allowed.", "method", { allow: "GET, HEAD" });
  }

  try {
    const url = new URL(request.url);
    const mode = parseMode(env.GATE_MODE);
    const canonical = canonicalizePath(url.pathname);
    const { verdict, reason } = await decide({
      canonical,
      searchParams: url.searchParams,
      secret: env.GATE_SECRET,
      publicPrefixes: parsePrefixes(env.GATE_PUBLIC_PREFIXES, DEFAULT_PUBLIC_PREFIXES),
      signedPrefixes: parsePrefixes(env.GATE_SIGNED_PREFIXES, DEFAULT_SIGNED_PREFIXES),
      privatePrefixes: parsePrefixes(env.GATE_PRIVATE_PREFIXES, DEFAULT_PRIVATE_PREFIXES),
      now: now(),
      maxTtl: parseMaxTtl(env.GATE_MAX_TTL),
    });
    const enforced = mode === "enforce";
    const label = reason === "private"
      ? "deny:private"
      : verdict === "block" ? (enforced ? "enforce:block" : "observe:would-block") : `${mode}:${verdict}`;
    // 备份与临时文件从来不该公开：观测模式下也不交给 R2，不查缓存，带签名也不放行。
    if (reason === "private") return textResponse(request, 404, NOT_FOUND_MESSAGE, label);
    if (verdict === "block" && enforced) {
      return reason === "signature"
        ? textResponse(request, 403, EXPIRED_MESSAGE, label)
        : textResponse(request, 404, NOT_FOUND_MESSAGE, label);
    }
    // 观测模式下名单之外、无法解析的路径也照旧交给 R2（多半是 404），只有解析不了的路径直接回 404。
    if (!canonical || !canonical.key) return textResponse(request, 404, NOT_FOUND_MESSAGE, label);

    // 观测模式下走到这里的请求照常放行并且可以缓存，和挂在 Worker 之前一样；
    // 强制模式下只有公开目录走缓存，凭签名取到的文件不缓存。
    const cacheable = !enforced || verdict === "allow-public";
    const response = await serveFromBucket(request, env, ctx, { canonical, cacheable, privateContent: enforced && verdict === "allow-signed" });
    const headers = new Headers(response.headers);
    headers.set(GATE_HEADER, label);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    return textResponse(request, 500, "资源域名门卫处理请求时出错。", "error");
  }
}

/**
 * 处理一个请求：按请求的来源决定要不要带允许跨域读取的头。
 * 头是取到文件之后才加的，缓存里存的副本不带它，所以命中缓存和没命中都按当次请求的来源回答。
 */
export async function handleRequest(request, env, ctx, deps = {}) {
  return withCors(await handleGateRequest(request, env, ctx, deps), allowedOrigin(request, env));
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
