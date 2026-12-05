/**
 * 校园网下载限制（campus-network gate）：任意 IP 可浏览全部内容，但下载文件仅限校园网 IP。
 *
 * - 默认关闭：运行数据目录下没有 campus-network.json 时等价于 mode: "off"，行为与上线前完全一致。
 * - 配置只由管理接口 PUT /admin-api/campus-network 写入（落盘前完整校验，0600，revision CAS）。
 * - 读取时若配置损坏（非法 JSON、非法网段等）不猜测意图：公开接口返回 503 并记录日志（fail closed）。
 * - mode: "enforced" 时，校园网 IP 可换取 10 分钟有效的下载链接，后端二选一（都未就绪时回退为公开直链并标记 unenforced）：
 *   - 本站域名转发（优先）：DOWNLOAD_LINK_ORIGIN 与 DOWNLOAD_LINK_SECRET 齐全时，签发 DOWNLOAD_LINK_ORIGIN 下的
 *     短期签名链接，由该域名前的 Cloudflare Worker（workers/resource-gate/worker.mjs）校验后从 R2 取文件；
 *   - R2 预签名：R2_PRIVATE_DOWNLOADS=1 且 R2 凭据齐全时，签发 S3 SigV4 预签名 URL（node:crypto 手写）。
 */
import { createHash, createHmac } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { normalizeIp } from "./client-identity.mjs";
import { ManifestConflictError, manifestRevision } from "./content-revision.mjs";
import { PublicApiError } from "./public-api-errors.mjs";

/** 运行数据目录下的配置文件名；文件不存在时等价于 mode: "off"。 */
export const CAMPUS_NETWORK_FILENAME = "campus-network.json";
export const CAMPUS_NETWORK_VERSION = 1;
export const CAMPUS_NETWORK_MODES = Object.freeze(["off", "enforced"]);
/** 预签名下载地址有效期（秒）：10 分钟。 */
export const DOWNLOAD_URL_TTL_SECONDS = 600;
/** 网段数量上限，足以覆盖校园网各出口与 IPv6 段，同时避免逐请求匹配被滥用。 */
export const CAMPUS_CIDR_LIMIT = 64;
export const CAMPUS_MESSAGE_LIMIT = 200;
export const DEFAULT_CAMPUS_NETWORK_MESSAGE = "文件下载仅限校园网环境，请连接校园网后再试。";
/** 提示标题：小程序弹窗的标题，与正文一样由后台配置；留空用默认值。 */
export const CAMPUS_TITLE_LIMIT = 40;
export const DEFAULT_CAMPUS_NETWORK_TITLE = "仅校园网可以下载";

const IPV4_BITS = 32;
const IPV6_BITS = 128;
const IPV6_GROUPS = 8;
// IPv4-mapped IPv6（::ffff:0:0/96）：高 96 位固定，低 32 位是 IPv4 地址。
const MAPPED_IPV4_MARKER = 0xffffn;
const MAX_S3_EXPIRES_SECONDS = 604_800;
const R2_CREDENTIAL_FIELDS = Object.freeze(["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]);
/** 本站域名转发：环境变量名与链接格式。改动其中任何一项，都必须同步改 workers/resource-gate/worker.mjs。 */
export const DOWNLOAD_LINK_ORIGIN_ENV = "DOWNLOAD_LINK_ORIGIN";
export const DOWNLOAD_LINK_SECRET_ENV = "DOWNLOAD_LINK_SECRET";
export const DOWNLOAD_LINK_SECRET_MIN_LENGTH = 32;
export const DOWNLOAD_LINK_EXPIRES_PARAM = "nk_exp";
export const DOWNLOAD_LINK_SIGNATURE_PARAM = "nk_sig";
/** 签名载荷的版本前缀：日后换格式时，旧链接自然失效。 */
export const DOWNLOAD_LINK_PAYLOAD_VERSION = "v1";

// ---------------------------------------------------------------------------
// IP 与 CIDR
// ---------------------------------------------------------------------------

function ipv4ToBigInt(address) {
  return address.split(".").reduce((result, part) => (result << 8n) | BigInt(part), 0n);
}

function bigIntToIpv4(value) {
  return [24, 16, 8, 0].map((shift) => Number((value >> BigInt(shift)) & 0xffn)).join(".");
}

function ipv6Groups(text) {
  if (!text) return [];
  return text.split(":").map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : Number.NaN));
}

/** 已通过 net.isIP 校验、且经 normalizeIp 规范化的 IPv6 转为 128 位整数。 */
function ipv6ToBigInt(address) {
  const [leftText = "", rightText] = address.split("::");
  const left = ipv6Groups(leftText);
  const right = rightText === undefined ? [] : ipv6Groups(rightText);
  const middle = rightText === undefined ? [] : Array(IPV6_GROUPS - left.length - right.length).fill(0);
  const groups = [...left, ...middle, ...right];
  if (groups.length !== IPV6_GROUPS || groups.some(Number.isNaN)) return null;
  return groups.reduce((result, group) => (result << 16n) | BigInt(group), 0n);
}

/**
 * 把 IP 文本解析为 { version, bits, value }；IPv4-mapped IPv6（::ffff:a.b.c.d 及等价十六进制写法）
 * 归一化为 IPv4，因此同一地址不会因为连接协议不同而得到不同的判定。非法输入返回 null。
 */
export function parseIp(value) {
  const address = normalizeIp(value);
  const version = net.isIP(address);
  if (version === 4) return { version: 4, bits: IPV4_BITS, value: ipv4ToBigInt(address) };
  if (version !== 6) return null;
  const big = ipv6ToBigInt(address);
  if (big === null) return null;
  if (big >> 32n === MAPPED_IPV4_MARKER) return { version: 4, bits: IPV4_BITS, value: big & 0xffff_ffffn };
  return { version: 6, bits: IPV6_BITS, value: big };
}

/**
 * 解析 CIDR 或单个 IP，非法输入抛出 TypeError（中文说明）。
 * - 支持 IPv4 与 IPv6；不带前缀的单个 IP 等价于 /32 或 /128。
 * - IPv4-mapped IPv6 归一化为 IPv4，此时前缀长度按 IPv4 计（0-32）。
 * - 拒绝带主机位的网段（如 10.1.2.3/8）与默认路由（0.0.0.0/0、::/0）：
 *   前者常是"想写单个 IP 却写成了大网段"的笔误，后者会让所有限制形同虚设。
 */
export function parseCidr(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new TypeError("IP 段不能为空。");
  const slash = text.indexOf("/");
  const addressText = slash === -1 ? text : text.slice(0, slash);
  const prefixText = slash === -1 ? "" : text.slice(slash + 1);
  const address = parseIp(addressText);
  if (!address) throw new TypeError(`IP 地址无效：${addressText}`);
  let prefix = address.bits;
  if (slash !== -1) {
    if (!/^(0|[1-9]\d{0,2})$/.test(prefixText)) throw new TypeError(`前缀长度必须是整数：${text}`);
    prefix = Number(prefixText);
    if (prefix > address.bits) throw new TypeError(`前缀长度超出范围（IPv4 为 0-32，IPv6 为 0-128）：${text}`);
  }
  if (prefix === 0) throw new TypeError(`IP 段过宽：默认路由会让所有地址都算作校园网：${text}`);
  const shift = BigInt(address.bits - prefix);
  const mask = ((1n << BigInt(prefix)) - 1n) << shift;
  if ((address.value & mask) !== address.value) throw new TypeError(`IP 段含有主机位，请填写网络地址（或改用 /${address.bits} 表示单个 IP）：${text}`);
  const network = address.value & mask;
  const canonical = address.version === 4 ? bigIntToIpv4(network) : normalizeIp(addressText);
  return Object.freeze({
    version: address.version,
    prefix,
    bits: address.bits,
    network,
    mask,
    key: `${address.version}/${network}/${prefix}`,
    text: slash === -1 ? canonical : `${canonical}/${prefix}`,
  });
}

const compiledRules = new WeakMap();

function compileCidrs(cidrs) {
  let rules = compiledRules.get(cidrs);
  if (!rules) {
    rules = Object.freeze(cidrs.map(parseCidr));
    compiledRules.set(cidrs, rules);
  }
  return rules;
}

/**
 * 判断 IP 是否命中校园网网段。config 为归一化后的设置对象（取其 cidrs）或网段数组。
 * 无法解析的 IP（含 "unknown"）一律视为非校园网；IPv4 与 IPv6 网段互不匹配。
 */
export function isCampusIp(ip, config) {
  const parsed = parseIp(ip);
  if (!parsed) return false;
  const cidrs = Array.isArray(config) ? config : config?.cidrs;
  if (!Array.isArray(cidrs) || !cidrs.length) return false;
  return compileCidrs(cidrs).some((rule) => rule.version === parsed.version && (parsed.value & rule.mask) === rule.network);
}

// ---------------------------------------------------------------------------
// 设置归一化
// ---------------------------------------------------------------------------

export class CampusNetworkSettingsError extends Error {
  constructor(message, field = "") {
    super(message);
    this.name = "CampusNetworkSettingsError";
    this.field = field;
    this.statusCode = 400;
    this.code = "CAMPUS_NETWORK_SETTINGS_INVALID";
  }
}

/** 提示文字统一成单行：去掉控制字符、合并空白、截断到上限。 */
function singleLine(value, limit) {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

function normalizeMessage(value) {
  if (value === undefined || value === null) return DEFAULT_CAMPUS_NETWORK_MESSAGE;
  if (typeof value !== "string") throw new CampusNetworkSettingsError("提示文案必须是字符串。", "message");
  return singleLine(value, CAMPUS_MESSAGE_LIMIT) || DEFAULT_CAMPUS_NETWORK_MESSAGE;
}

function normalizeTitle(value) {
  if (value === undefined || value === null) return DEFAULT_CAMPUS_NETWORK_TITLE;
  if (typeof value !== "string") throw new CampusNetworkSettingsError("提示标题必须是字符串。", "title");
  return singleLine(value, CAMPUS_TITLE_LIMIT) || DEFAULT_CAMPUS_NETWORK_TITLE;
}

function normalizeCidrs(value) {
  if (!Array.isArray(value)) throw new CampusNetworkSettingsError("cidrs 必须是 IP 段数组。", "cidrs");
  const seen = new Set();
  const cidrs = [];
  value.forEach((item, index) => {
    // 管理页里的空行不视为错误。
    if (typeof item === "string" && !item.trim()) return;
    if (typeof item !== "string") throw new CampusNetworkSettingsError(`第 ${index + 1} 个 IP 段必须是字符串。`, "cidrs");
    let rule;
    try {
      rule = parseCidr(item);
    } catch (error) {
      throw new CampusNetworkSettingsError(`第 ${index + 1} 个 IP 段无效：${error.message}`, "cidrs");
    }
    if (seen.has(rule.key)) return;
    seen.add(rule.key);
    cidrs.push(rule.text);
  });
  if (cidrs.length > CAMPUS_CIDR_LIMIT) throw new CampusNetworkSettingsError(`IP 段最多 ${CAMPUS_CIDR_LIMIT} 条。`, "cidrs");
  return Object.freeze(cidrs);
}

/**
 * 把输入归一化为 { version, enabled, mode, cidrs, title, message, updated }。
 * mode 是权威字段；未提供 mode 时接受布尔 enabled 作为等价写法，两者同时出现且矛盾则拒绝。
 * 非法 CIDR 在这里直接抛错，因此只有完整合法的设置才会落盘。
 * 旧配置文件里没有 title 时取默认标题；旧版本代码会忽略多出来的 title 字段，回退代码是安全的。
 */
export function normalizeCampusNetworkSettings(input, { updated } = {}) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (source.version !== undefined && source.version !== CAMPUS_NETWORK_VERSION) {
    throw new CampusNetworkSettingsError(`不支持的配置版本：${String(source.version)}。`, "version");
  }
  const hasMode = source.mode !== undefined && source.mode !== null;
  const hasEnabled = source.enabled !== undefined && source.enabled !== null;
  let mode = "off";
  if (hasMode) {
    if (!CAMPUS_NETWORK_MODES.includes(source.mode)) throw new CampusNetworkSettingsError("mode 必须为 off 或 enforced。", "mode");
    mode = source.mode;
  }
  if (hasEnabled) {
    if (typeof source.enabled !== "boolean") throw new CampusNetworkSettingsError("enabled 必须是布尔值。", "enabled");
    const fromEnabled = source.enabled ? "enforced" : "off";
    if (hasMode && mode !== fromEnabled) throw new CampusNetworkSettingsError("enabled 与 mode 不一致，请只修改 mode。", "mode");
    mode = fromEnabled;
  }
  const cidrs = source.cidrs === undefined ? Object.freeze([]) : normalizeCidrs(source.cidrs);
  if (mode === "enforced" && !cidrs.length) {
    throw new CampusNetworkSettingsError("启用 enforced 前请先填写至少一个校园网 IP 段，否则所有访客都无法下载。", "cidrs");
  }
  return Object.freeze({
    version: CAMPUS_NETWORK_VERSION,
    enabled: mode === "enforced",
    mode,
    cidrs,
    title: normalizeTitle(source.title),
    message: normalizeMessage(source.message),
    updated: typeof updated === "string" ? updated : (typeof source.updated === "string" ? source.updated : ""),
  });
}

/** 尚未写入过配置文件时的默认设置。 */
export function defaultCampusNetworkSettings() {
  return normalizeCampusNetworkSettings({});
}

// ---------------------------------------------------------------------------
// S3 SigV4 预签名（query string 认证，node:crypto 手写）
// ---------------------------------------------------------------------------

const UNRESERVED_BYTE = Array.from({ length: 256 }, (_, byte) =>
  (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39)
  || byte === 0x2d || byte === 0x2e || byte === 0x5f || byte === 0x7e);

/** RFC 3986 严格编码：仅保留 A-Z a-z 0-9 - _ . ~，按 UTF-8 字节逐个转义（不依赖 encodeURIComponent 的宽松字符集）。 */
function uriEncodeRfc3986(value) {
  return Array.from(Buffer.from(String(value), "utf8"), (byte) =>
    UNRESERVED_BYTE[byte] ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const hmacSha256 = (key, text) => createHmac("sha256", key).update(text, "utf8").digest();

function amzTimestamp(now) {
  const date = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(date.getTime())) throw new TypeError("签名时间无效。");
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * 生成 S3 GET 预签名 URL（AWS Signature Version 4 query string 认证）。
 * - path 为已解码的请求路径（以 "/" 开头），每个分段只编码一次，S3/R2 不做二次编码。
 * - path-style 寻址：host 为终端节点域名，path 为 /<bucket>/<key>。
 * 返回的 url 仅在 expiresInSeconds 内有效；调用方不得缓存或记录签名密钥。
 */
export function presignS3Get({ host, path, region, service, accessKeyId, secretAccessKey, now, expiresInSeconds }) {
  if (!host || typeof host !== "string") throw new TypeError("预签名缺少 host。");
  if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("预签名 path 必须以 / 开头。");
  for (const [label, value] of [["region", region], ["service", service], ["accessKeyId", accessKeyId], ["secretAccessKey", secretAccessKey]]) {
    if (typeof value !== "string" || !value) throw new TypeError(`预签名缺少 ${label}。`);
  }
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_S3_EXPIRES_SECONDS) {
    throw new TypeError(`预签名有效期需在 1-${MAX_S3_EXPIRES_SECONDS} 秒之间。`);
  }
  const amzDate = amzTimestamp(now);
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const encodedPath = path.split("/").map(uriEncodeRfc3986).join("/");
  // 规范查询串按参数名排序；这五个参数名首字母各不相同，排序后即下方固定顺序。
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresInSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const canonicalQuery = query.map(([name, value]) => `${uriEncodeRfc3986(name)}=${uriEncodeRfc3986(value)}`).join("&");
  const canonicalRequest = ["GET", encodedPath, canonicalQuery, `host:${host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmacSha256(hmacSha256(hmacSha256(hmacSha256(`AWS4${secretAccessKey}`, dateStamp), region), service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  const date = now instanceof Date ? now : new Date(now);
  return Object.freeze({
    url: `https://${host}${encodedPath}?${canonicalQuery}&X-Amz-Signature=${signature}`,
    signature,
    expiresInSeconds,
    expiresAt: new Date(date.getTime() + expiresInSeconds * 1000).toISOString(),
  });
}

/**
 * R2 预签名下载地址：endpoint 为 https://<account>.r2.cloudflarestorage.com/<bucket>/<key>，
 * region 为 auto、service 为 s3。key 为桶内对象键（已解码）。
 */
export function presignR2Get({ accountId, bucket, key, accessKeyId, secretAccessKey, now, expiresInSeconds = DOWNLOAD_URL_TTL_SECONDS }) {
  // 模板字符串会把 undefined 拼成字面量 "undefined"，因此逐项校验，绝不签发指向错误对象的地址。
  for (const [label, value] of [["accountId", accountId], ["bucket", bucket], ["key", key]]) {
    if (typeof value !== "string" || !value.trim()) throw new TypeError(`R2 预签名缺少 ${label}。`);
  }
  return presignS3Get({
    host: `${accountId}.r2.cloudflarestorage.com`,
    path: `/${bucket}/${key}`,
    region: "auto",
    service: "s3",
    accessKeyId,
    secretAccessKey,
    now,
    expiresInSeconds,
  });
}

/** 只接受 https://主机（可带端口），不带路径、查询串、片段或用户信息；返回规范化后的来源，不合法时返回空串。 */
function normalizeDownloadLinkOrigin(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    return "";
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) return "";
  if (url.pathname !== "/") return "";
  return `https://${url.host}`;
}

/**
 * 转发配置：两项都没配返回 null（未启用转发，沿用 R2 预签名）；只配了一项或格式不对返回 { error }；
 * 就绪返回 { origin, secret }。结果含密钥，只供服务器内部使用，不得并入任何接口响应。
 */
function downloadLinkConfig(env) {
  const rawOrigin = String(env[DOWNLOAD_LINK_ORIGIN_ENV] ?? "").trim();
  const secret = String(env[DOWNLOAD_LINK_SECRET_ENV] ?? "").trim();
  if (!rawOrigin && !secret) return null;
  const origin = normalizeDownloadLinkOrigin(rawOrigin);
  if (!origin || !secret) return { error: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" };
  if (secret.length < DOWNLOAD_LINK_SECRET_MIN_LENGTH) return { error: "DOWNLOAD_LINK_SECRET_WEAK" };
  return { origin, secret };
}

/**
 * 生成本站域名下的转发下载链接：DOWNLOAD_LINK_ORIGIN/<对象键，每个路径分段 RFC 3986 编码一次>
 * ?nk_exp=<过期时间（Unix 秒）>&nk_sig=<十六进制 HMAC-SHA256>。
 * 签名内容是 "v1\n<编码后的路径>\n<过期时间>"，与 Worker 的校验一致：路径或过期时间改动任何一位都会失效。
 * 有效期上限与 R2 预签名相同（10 分钟），Worker 也只接受这个上限。
 */
export function signDownloadLink({ origin, secret, key, now, expiresInSeconds = DOWNLOAD_URL_TTL_SECONDS }) {
  const normalizedOrigin = normalizeDownloadLinkOrigin(origin);
  if (!normalizedOrigin) throw new TypeError("下载链接来源必须是 https://主机名，不带路径。");
  if (typeof secret !== "string" || secret.trim().length < DOWNLOAD_LINK_SECRET_MIN_LENGTH) throw new TypeError(`下载链接密钥至少 ${DOWNLOAD_LINK_SECRET_MIN_LENGTH} 位。`);
  if (typeof key !== "string" || !key.trim() || key.startsWith("/")) throw new TypeError("下载链接缺少对象键。");
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > DOWNLOAD_URL_TTL_SECONDS) {
    throw new TypeError(`下载链接有效期需在 1-${DOWNLOAD_URL_TTL_SECONDS} 秒之间。`);
  }
  const date = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(date.getTime())) throw new TypeError("签名时间无效。");
  const expires = Math.floor(date.getTime() / 1000) + expiresInSeconds;
  const encodedPath = key.split("/").map(uriEncodeRfc3986).join("/");
  const signature = createHmac("sha256", secret).update(`${DOWNLOAD_LINK_PAYLOAD_VERSION}\n/${encodedPath}\n${expires}`, "utf8").digest("hex");
  return Object.freeze({
    url: `${normalizedOrigin}/${encodedPath}?${DOWNLOAD_LINK_EXPIRES_PARAM}=${expires}&${DOWNLOAD_LINK_SIGNATURE_PARAM}=${signature}`,
    signature,
    expiresInSeconds,
    expiresAt: new Date(expires * 1000).toISOString(),
  });
}

/** 私密下载是否就绪：转发配置优先（就绪时带 mode: "forwarded"），否则看 R2 预签名的条件。响应里不出现任何密钥。 */
export function privateDownloadStatus(env = process.env) {
  const link = downloadLinkConfig(env);
  if (link) {
    return link.error
      ? Object.freeze({ ready: false, reason: link.error })
      : Object.freeze({ ready: true, reason: "", mode: "forwarded", linkOrigin: link.origin });
  }
  if (String(env.R2_PRIVATE_DOWNLOADS ?? "").trim() !== "1") return Object.freeze({ ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" });
  const values = Object.fromEntries(R2_CREDENTIAL_FIELDS.map((name) => [name, String(env[name] ?? "").trim()]));
  if (R2_CREDENTIAL_FIELDS.some((name) => !values[name])) return Object.freeze({ ready: false, reason: "R2_CREDENTIALS_INCOMPLETE" });
  if (!/^[0-9a-f]{32}$/i.test(values.R2_ACCOUNT_ID)) return Object.freeze({ ready: false, reason: "R2_ACCOUNT_INVALID" });
  // R2 桶名：3-63 个字符，小写字母、数字、连字符（兼容含点的旧名称），首尾必须是字母或数字。
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(values.R2_BUCKET)) return Object.freeze({ ready: false, reason: "R2_BUCKET_INVALID" });
  return Object.freeze({ ready: true, reason: "" });
}

function privateDownloadCredentials(env) {
  const status = privateDownloadStatus(env);
  if (!status.ready) return null;
  return {
    accountId: String(env.R2_ACCOUNT_ID).trim(),
    accessKeyId: String(env.R2_ACCESS_KEY_ID).trim(),
    secretAccessKey: String(env.R2_SECRET_ACCESS_KEY).trim(),
    bucket: String(env.R2_BUCKET).trim(),
  };
}

// ---------------------------------------------------------------------------
// 运行时：公开路由使用的判定与下载地址换发
// ---------------------------------------------------------------------------

export class CampusNetworkConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "CampusNetworkConfigError";
    this.statusCode = 503;
    this.code = "CAMPUS_NETWORK_CONFIG_INVALID";
  }
}

/**
 * 公开路由与签名逻辑。store 为 CampusNetworkStore（或同接口对象），env 便于测试注入。
 * - access(ip)：{ campus, mode, ip, title?, message? }（title 与 message 只在 enforced 模式下返回，是后台配置的提示标题与正文）
 * - downloadUrl({ ip, target })：target 为 { publicUrl, key }（由 PublicApiService.downloadTarget 校验后给出）
 */
export function createCampusNetworkRuntime({ store, env = process.env, now = () => new Date() } = {}) {
  if (!store || typeof store.read !== "function") throw new Error("Campus network runtime requires a settings store.");
  // 配置损坏（读取时已记录日志）：公开接口统一返回 503，不基于不确定的配置放行或拦截。
  const readSettings = () => {
    try {
      return store.read().settings;
    } catch (error) {
      if (error instanceof CampusNetworkConfigError) throw new PublicApiError(503, "校园网下载策略暂不可用，请稍后再试。", "CAMPUS_NETWORK_UNAVAILABLE");
      throw error;
    }
  };
  return {
    access(ip) {
      const settings = readSettings();
      return {
        campus: isCampusIp(ip, settings),
        mode: settings.mode,
        ip: String(ip ?? ""),
        ...(settings.mode === "enforced" ? { title: settings.title, message: settings.message } : {}),
      };
    },
    async downloadUrl({ ip, target, now: signedAt = now() } = {}) {
      const settings = readSettings();
      if (settings.mode !== "enforced") return { url: target.publicUrl, unrestricted: true };
      if (!isCampusIp(ip, settings)) throw new PublicApiError(403, settings.message, "CAMPUS_NETWORK_REQUIRED");
      const link = downloadLinkConfig(env);
      if (link) {
        // 转发配置存在但有误：与后台显示的「未就绪」保持一致，按演示模式处理，不悄悄改用另一种签名。
        if (link.error) return { url: target.publicUrl, unenforced: true };
        const signed = signDownloadLink({ origin: link.origin, secret: link.secret, key: target.key, now: signedAt });
        return { url: signed.url, expiresInSeconds: signed.expiresInSeconds };
      }
      const credentials = privateDownloadCredentials(env);
      // 凭据未就绪：演示模式，仍返回公开直链，由调用方据此提示"尚未真正限制"。
      if (!credentials) return { url: target.publicUrl, unenforced: true };
      const signed = presignR2Get({ ...credentials, key: target.key, now: signedAt });
      return { url: signed.url, expiresInSeconds: signed.expiresInSeconds };
    },
  };
}

// ---------------------------------------------------------------------------
// 存储：campus-network.json（现有 JSON store，0600，revision CAS）
// ---------------------------------------------------------------------------

const ABSENT = Symbol("campus-network-file-absent");
const lastConfigErrorLog = { message: "", at: 0 };

function pickSettingsFields(source) {
  const input = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  return Object.fromEntries(["mode", "enabled", "cidrs", "title", "message"].filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
}

/** 把文件内容解析为统一结构：{ settings, revision, error }；settings 为 null 表示配置损坏。 */
function storedDocument(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { settings: null, raw: null, revision: null, error: `${CAMPUS_NETWORK_FILENAME} 必须是 JSON 对象。` };
  }
  try {
    const settings = normalizeCampusNetworkSettings(raw);
    return { settings, raw, revision: manifestRevision(settings), error: "" };
  } catch (error) {
    if (!(error instanceof CampusNetworkSettingsError)) throw error;
    return { settings: null, raw, revision: manifestRevision(raw), error: `${CAMPUS_NETWORK_FILENAME} 配置无效：${error.message}` };
  }
}

export class CampusNetworkStore {
  constructor({ store, filePath, nowIso = () => new Date().toISOString(), logError = (message) => console.error(`[campus-network] ${message}`) } = {}) {
    if (!store || typeof store.update !== "function" || typeof store.readSync !== "function") throw new Error("CampusNetworkStore requires a JSON store.");
    if (!filePath) throw new Error("CampusNetworkStore requires filePath.");
    this.store = store;
    this.filePath = path.resolve(filePath);
    this.nowIso = nowIso;
    this.logError = logError;
  }

  #reportInvalid(message) {
    const current = Date.now();
    // 访问接口不限流：同一条错误每分钟只记录一次，避免刷屏掩盖其他日志。
    if (lastConfigErrorLog.message === message && current - lastConfigErrorLog.at < 60_000) return;
    lastConfigErrorLog.message = message;
    lastConfigErrorLog.at = current;
    try { this.logError(message); } catch { /* 日志失败不能影响判定 */ }
  }

  /**
   * 读取当前文档。文件不存在时返回默认设置（mode: "off"）。
   * 返回 { settings, revision }（配置损坏时 settings 为 null，并带 raw 与 error）。
   */
  readDocument() {
    let raw;
    try {
      raw = this.store.readSync(this.filePath);
    } catch (error) {
      if (error.code === "ENOENT") {
        const settings = defaultCampusNetworkSettings();
        return { settings, raw: null, revision: manifestRevision(settings), error: "" };
      }
      const detail = error instanceof SyntaxError ? "不是有效的 JSON" : `无法读取（${error.code || error.message}）`;
      return this.#invalid(`${CAMPUS_NETWORK_FILENAME} ${detail}。`);
    }
    const document = storedDocument(raw);
    if (!document.error) return document;
    // 连 revision 都算不出（内容不是 JSON 对象）：无法做 CAS，只能由运维在服务器上修正文件。
    if (document.revision === null) return this.#invalid(document.error);
    // 可解析但内容有误：保留原值与 revision，管理接口据此让管理员修正。
    this.#reportInvalid(document.error);
    return document;
  }

  #invalid(message) {
    this.#reportInvalid(message);
    return { settings: null, raw: null, revision: null, error: message };
  }

  /** 供公开路由使用：配置损坏时抛出 CampusNetworkConfigError（调用方转换为 503）。 */
  read() {
    const document = this.readDocument();
    if (document.error) throw new CampusNetworkConfigError(document.error);
    return { settings: document.settings, revision: document.revision };
  }

  /**
   * 保存设置（revision CAS）。input 为 { mode?, enabled?, cidrs?, title?, message? } 中任意字段的补集更新；
   * expectedRevision 必须等于当前 revision，否则抛出 ManifestConflictError（409）。
   */
  async update(input, { expectedRevision } = {}) {
    if (typeof expectedRevision !== "string" || !expectedRevision) {
      throw Object.assign(new CampusNetworkSettingsError("缺少 expectedRevision；请先读取当前设置再保存。", "expectedRevision"), { code: "CAMPUS_NETWORK_REVISION_REQUIRED" });
    }
    const changes = pickSettingsFields(input);
    // 写入前先确认现有文件可解析：损坏时给出明确错误，而不是把底层 JSON 异常当作 500。
    const existing = this.readDocument();
    if (existing.revision === null) throw new CampusNetworkConfigError(existing.error);
    let outcome;
    await this.store.update(this.filePath, (current) => {
      const document = current && current[ABSENT] === true
        ? readDocumentOf(defaultCampusNetworkSettings())
        : storedDocument(current);
      if (document.revision === null) throw new CampusNetworkConfigError(document.error);
      if (expectedRevision !== document.revision) {
        throw new ManifestConflictError("校园网下载设置已被其他管理员修改，未写入任何更改。请刷新后重试。", document.revision);
      }
      // 现有配置可解析但有误时，仍以其原值为基底，管理员可以在页面上直接改正后保存。
      const base = pickSettingsFields(document.settings || document.raw);
      // mode 与 enabled 是同一开关的两种写法：请求改了其中一个，就不再沿用另一个的旧值。
      if (Object.hasOwn(changes, "mode") || Object.hasOwn(changes, "enabled")) {
        delete base.mode;
        delete base.enabled;
      }
      const next = normalizeCampusNetworkSettings({ ...base, ...changes }, { updated: this.nowIso() });
      outcome = { settings: next, revision: manifestRevision(next) };
      return next;
    }, { initialize: { [ABSENT]: true }, mode: 0o600 });
    return outcome;
  }
}

function readDocumentOf(settings) {
  return { settings, raw: null, revision: manifestRevision(settings), error: "" };
}

// ---------------------------------------------------------------------------
// 管理接口：GET / PUT /admin-api/campus-network
// ---------------------------------------------------------------------------

const DEMO_MODE_WARNING = "当前仍是演示模式：服务器未启用私密下载（DOWNLOAD_LINK_ORIGIN / DOWNLOAD_LINK_SECRET 未配好，或 R2_PRIVATE_DOWNLOADS 未设为 1、R2 凭据不完整）。校园网用户仍会拿到公开直链，非校园网用户虽被本站接口拦截，但仍可直接访问 resources.nkustudy.top 上已有的公开直链。";
const PRIVATE_DOWNLOADS_WARNING = "服务器已启用私密下载签名。只有把 R2 桶改为私有后限制才真正生效；桶保持公开期间，现存直链仍可被任意 IP 直接访问。";
const FORWARDED_DOWNLOADS_WARNING = "服务器已启用本站域名转发签名，下载链接由 resources.nkustudy.top 前的 Cloudflare Worker 校验。只有把该 Worker 的 GATE_MODE 设为 enforce 后限制才真正生效；在那之前，现存直链仍可被任意 IP 直接访问。";

/** 当前设置下的运维提示；切换到 enforced 但签名未就绪时明确提示"仍是演示模式"。 */
function campusNetworkWarnings(mode, privateDownloads) {
  if (mode !== "enforced") return [];
  if (!privateDownloads.ready) return [DEMO_MODE_WARNING];
  return [privateDownloads.mode === "forwarded" ? FORWARDED_DOWNLOADS_WARNING : PRIVATE_DOWNLOADS_WARNING];
}

function adminView(document, env) {
  const privateDownloads = privateDownloadStatus(env);
  const data = document.settings || document.raw;
  const mode = typeof data?.mode === "string" ? data.mode : "";
  return {
    ok: true,
    data,
    revision: document.revision,
    privateDownloads,
    // enforced 且签名未就绪：与公开接口的 unenforced 含义一致，表示限制尚未真正生效。
    ...(mode === "enforced" && !privateDownloads.ready ? { unenforced: true } : {}),
    warnings: campusNetworkWarnings(mode, privateDownloads),
    ...(document.error && document.raw ? { configError: document.error } : {}),
  };
}

/**
 * 管理接口的读写逻辑，返回 { status, body }；admin-server 只负责登录鉴权、权限点、请求体读取与审计。
 * - GET：{ ok, data, revision, privateDownloads, unenforced?, warnings, configError? }
   * - PUT：body 为 { data?: { mode?, enabled?, cidrs?, title?, message? }, expectedRevision }，成功返回与 GET 相同结构。
 */
export async function handleCampusNetworkAdmin({ store, method, body, env = process.env } = {}) {
  if (!store || typeof store.readDocument !== "function") throw new Error("Campus network admin requires a settings store.");
  if (method === "GET") {
    const document = store.readDocument();
    if (document.error && !document.raw) {
      return { status: 503, body: { ok: false, code: "CAMPUS_NETWORK_CONFIG_INVALID", error: document.error } };
    }
    // 文件可解析但内容非法：仍返回原值与 revision，方便管理员在页面上直接修正。
    return { status: 200, body: adminView(document, env) };
  }
  if (method !== "PUT") return { status: 405, body: { ok: false, error: "Method not allowed." } };
  const input = body && typeof body === "object" && body.data !== undefined ? body.data : body;
  try {
    const result = await store.update(input || {}, { expectedRevision: body?.expectedRevision });
    return { status: 200, body: adminView(result, env) };
  } catch (error) {
    if (error instanceof ManifestConflictError) {
      return { status: 409, body: { ok: false, code: "CAMPUS_NETWORK_REVISION_CONFLICT", error: error.message, currentRevision: error.currentRevision } };
    }
    if (error instanceof CampusNetworkSettingsError) {
      return { status: 400, body: { ok: false, code: error.code, error: error.message, field: error.field } };
    }
    if (error instanceof CampusNetworkConfigError) {
      return { status: 503, body: { ok: false, code: error.code, error: error.message } };
    }
    throw error;
  }
}
