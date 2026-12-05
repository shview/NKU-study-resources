import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AtomicJsonStore } from "../server/atomic-json-store.mjs";
import { ADMIN_PERMISSION_POINTS, ADMIN_ROLE_PRESETS, hasAdminPermission } from "../server/admin-accounts-store.mjs";
import { ADMIN_ROUTE_PERMISSIONS } from "../server/admin-route-permissions.mjs";
import { clientIp } from "../server/client-identity.mjs";
import {
  CAMPUS_CIDR_LIMIT,
  CAMPUS_NETWORK_FILENAME,
  CAMPUS_TITLE_LIMIT,
  CampusNetworkConfigError,
  CampusNetworkSettingsError,
  CampusNetworkStore,
  DEFAULT_CAMPUS_NETWORK_MESSAGE,
  DEFAULT_CAMPUS_NETWORK_TITLE,
  DOWNLOAD_URL_TTL_SECONDS,
  createCampusNetworkRuntime,
  defaultCampusNetworkSettings,
  handleCampusNetworkAdmin,
  isCampusIp,
  normalizeCampusNetworkSettings,
  parseCidr,
  parseIp,
  presignR2Get,
  presignS3Get,
  privateDownloadStatus,
  signDownloadLink,
} from "../server/campus-network.mjs";
import { ManifestConflictError, manifestRevision } from "../server/content-revision.mjs";
import { createPublicApiHandler } from "../server/public-api-router.mjs";
import { PublicApiService } from "../server/public-api-service.mjs";

const ORIGIN = "https://resources.nkustudy.top";
const uidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const uidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAMPUS_CIDRS = ["202.113.16.0/20", "2001:da8::/32"];
const CAMPUS_IP = "202.113.20.7";
const OFF_CAMPUS_IP = "203.0.113.9";
const SIGNED_AT = new Date("2026-12-03T01:02:03Z");
const R2_ENV = Object.freeze({
  R2_PRIVATE_DOWNLOADS: "1",
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_ACCESS_KEY_ID: "synthetic-access-key",
  R2_SECRET_ACCESS_KEY: "synthetic-secret-key",
  R2_BUCKET: "nkustudy-resources",
});
// 中文课程第一份文件：公开直链里编码后的路径与解码后的 R2 对象 key。
const FILE_A_PATH = "resources/%E5%A4%A7%E4%B8%80%E4%B8%8B/%E9%80%9A%E8%AF%86%E9%80%89%E4%BF%AE%E8%AF%BE/%E4%B8%AD%E6%96%87%E8%AF%BE%E7%A8%8B/%E5%BE%80%E5%B9%B4%E7%9C%9F%E9%A2%98/%E8%AF%95%E9%A2%98%20%E4%B8%80.pdf";
const FILE_A_KEY = "resources/大一下/通识选修课/中文课程/往年真题/试题 一.pdf";
const FILE_A_URL = `${ORIGIN}/${FILE_A_PATH}`;
const LINK_SECRET = "synthetic-forwarding-secret-0123456789abcdef";
const LINK_ENV = Object.freeze({ DOWNLOAD_LINK_ORIGIN: ORIGIN, DOWNLOAD_LINK_SECRET: LINK_SECRET });
const SIGNED_AT_UNIX = Math.floor(SIGNED_AT.getTime() / 1000);

/** 与 AtomicJsonStore 同接口的内存实现：按文件串行、ENOENT 时用 initialize、返回深拷贝。 */
class MemoryJsonStore {
  #files = new Map();
  #queues = new Map();
  writeOptions = [];

  #text(filePath) {
    const entry = this.#files.get(path.resolve(filePath));
    if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return entry.text ?? JSON.stringify(entry.value);
  }

  readSync(filePath) {
    return JSON.parse(this.#text(filePath));
  }

  async read(filePath) {
    return this.readSync(filePath);
  }

  async #enqueue(filePath, operation) {
    const key = path.resolve(filePath);
    const queued = (this.#queues.get(key) || Promise.resolve()).catch(() => {}).then(operation);
    this.#queues.set(key, queued);
    return queued;
  }

  write(filePath, value, options = {}) {
    this.writeOptions.push(options);
    return this.#enqueue(filePath, () => { this.#files.set(path.resolve(filePath), { value: structuredClone(value) }); });
  }

  update(filePath, updater, { initialize, ...options } = {}) {
    this.writeOptions.push(options);
    return this.#enqueue(filePath, async () => {
      let current;
      try {
        current = this.readSync(filePath);
      } catch (error) {
        if (error.code !== "ENOENT" || initialize === undefined) throw error;
        current = structuredClone(initialize);
      }
      const next = await updater(structuredClone(current));
      if (next === undefined) throw new Error("AtomicJsonStore updater must return the next JSON value.");
      this.#files.set(path.resolve(filePath), { value: structuredClone(next) });
      return structuredClone(next);
    });
  }

  seedRaw(filePath, text) {
    this.#files.set(path.resolve(filePath), { text });
  }

  contents(filePath) {
    return this.#text(filePath);
  }
}

function campusFixture({ env = {}, logs = [], limiter = () => true, now = () => SIGNED_AT } = {}) {
  const store = new MemoryJsonStore();
  const filePath = path.join(os.tmpdir(), "campus-network-test", CAMPUS_NETWORK_FILENAME);
  const campusNetworkStore = new CampusNetworkStore({ store, filePath, nowIso: () => "2026-12-03T01:00:00.000Z", logError: (message) => logs.push(message) });
  const campusNetwork = createCampusNetworkRuntime({ store: campusNetworkStore, env, now });
  const limited = [];
  const service = serviceFixture({ assertDownloadUrlAttempt: (ip) => { limited.push(ip); return limiter(ip); } });
  const handler = createPublicApiHandler({ service, readBody: async () => ({}), clientIp, campusNetwork });
  const save = (settings) => campusNetworkStore.update(settings, { expectedRevision: campusNetworkStore.readDocument().revision });
  return { store, campusNetworkStore, campusNetwork, handler, service, limited, save, logs };
}

function serviceFixture({ assertDownloadUrlAttempt = () => true } = {}) {
  const manifest = {
    version: 1,
    repository: "private/repository",
    resourceRoot: `${ORIGIN}/resources/`,
    hiddenMetaTags: [],
    courses: [
      {
        uid: uidA, id: "old-route-a", title: "中文课程", summary: "课程摘要", term: "大一下", group: "通识选修课", assessment: "绩点制", tags: [],
        basePath: "大一下/通识选修课/中文课程/", updated: "2026-12-01",
        sections: [
          { title: "往年真题", files: [
            { title: "试题 一.pdf", path: "往年真题/试题 一.pdf", size: 2048, description: "期末试题" },
            { title: "笔记(v2)+答案.pdf", path: "往年真题/笔记(v2)+答案.pdf", size: 4096, description: "" },
          ] },
          { title: "目录", files: [{ title: ".openlist", path: ".openlist", size: 0, description: "" }] },
        ],
      },
      {
        uid: uidB, id: "old-route-b", title: "另一课程", summary: "第二门课", term: "大二上", group: "专业必修课", assessment: "通过制", tags: [],
        basePath: "大二上/专业必修课/另一课程/", updated: "2026-11-01",
        sections: [{ title: "讲义", files: [{ title: "讲义.pdf", path: "讲义.pdf", size: 1024, description: "" }] }],
      },
    ],
  };
  const reviews = { rules: { submissionOpen: true, moderationRequired: true, minLength: 12 }, reviews: [] };
  const reviewSubmissionService = { assertAttempt() {}, readRules: () => ({}), async submit() { return {}; } };
  return new PublicApiService({
    readManifest: () => structuredClone(manifest),
    readReviews: () => structuredClone(reviews),
    readHome: () => ({ announcement: "" }),
    reviewSubmissionService,
    publicResourceOrigin: ORIGIN,
    assertDownloadUrlAttempt,
  });
}

async function invoke(handler, method, pathname, { headers = {}, remoteAddress = OFF_CAMPUS_IP } = {}) {
  const req = { method, headers, socket: { remoteAddress } };
  const response = { status: null, headers: {}, body: "", writableEnded: false, destroyed: false };
  const res = {
    get writableEnded() { return response.writableEnded; },
    get destroyed() { return response.destroyed; },
    writeHead(status, responseHeaders) { response.status = status; response.headers = responseHeaders; },
    end(body = "") { response.body = body; response.writableEnded = true; },
  };
  response.handled = await handler(req, res, new URL(pathname, "https://nkustudy.top"));
  return response;
}

const downloadUrlRoute = (course, resourcePath) => `/api/v1/resources/download-url?course=${encodeURIComponent(course)}&path=${encodeURIComponent(resourcePath)}`;

// ---------------------------------------------------------------------------
// CIDR 解析与匹配
// ---------------------------------------------------------------------------

test("parseCidr 解析 IPv4 段、单个 IP 与 IPv6 段，并给出规范化文本", () => {
  const v4 = parseCidr("202.113.16.0/20");
  assert.equal(v4.version, 4);
  assert.equal(v4.prefix, 20);
  assert.equal(v4.text, "202.113.16.0/20");

  const single = parseCidr("10.0.0.1");
  assert.equal(single.prefix, 32);
  assert.equal(single.text, "10.0.0.1");
  assert.equal(single.key, parseCidr("10.0.0.1/32").key, "单个 IP 与 /32 是同一网段");

  const v6 = parseCidr("2001:0DB8:ABCD:0000:0000:0000:0000:0000/48");
  assert.equal(v6.version, 6);
  assert.equal(v6.prefix, 48);
  assert.equal(v6.text, "2001:db8:abcd::/48");
  assert.equal(parseCidr("2001:db8::1").text, "2001:db8::1");
  assert.equal(parseCidr("[2001:db8::1]").text, "2001:db8::1", "方括号写法被归一化");
});

test("IPv4-mapped IPv6 归一化为 IPv4 后再匹配，十六进制与点分写法等价", () => {
  assert.deepEqual(parseIp("::ffff:202.113.20.7"), parseIp("202.113.20.7"));
  assert.deepEqual(parseIp("::ffff:0a00:001"), { version: 4, bits: 32, value: parseIp("10.0.0.1").value });
  assert.equal(parseIp("2001:db8::ffff:10.0.0.1").version, 6, "只有 ::ffff:0:0/96 才算 mapped");

  const config = { cidrs: CAMPUS_CIDRS };
  assert.equal(isCampusIp("::ffff:202.113.20.7", config), true, "mapped 形式的校园网地址命中 IPv4 段");
  assert.equal(isCampusIp("::ffff:ca71:1407", config), true);
  assert.equal(isCampusIp("::ffff:203.0.113.9", config), false);

  const mappedRule = normalizeCampusNetworkSettings({ cidrs: ["::ffff:10.0.0.0/8", "::ffff:10.1.2.3"] });
  assert.deepEqual(mappedRule.cidrs, ["10.0.0.0/8", "10.1.2.3"]);
  assert.equal(isCampusIp("10.9.9.9", mappedRule), true);
  assert.equal(isCampusIp("::ffff:10.9.9.9", mappedRule), true);
  assert.equal(isCampusIp("::10.9.9.9", mappedRule), false, "非 mapped 的 IPv6 地址不会命中 IPv4 段");
});

test("isCampusIp 按 IPv4 段、单个 IP、IPv6 段匹配，不同地址族互不匹配", () => {
  const config = { cidrs: CAMPUS_CIDRS };
  for (const [ip, expected] of [
    ["202.113.16.1", true], ["202.113.31.254", true], ["202.113.32.1", false], ["202.112.255.255", false],
    ["2001:da8::1", true], ["2001:DA8:0:0:0:0:0:5", true], ["2001:da9::1", false], ["2001:db8:abcd::1", false],
  ]) assert.equal(isCampusIp(ip, config), expected, ip);

  const single = { cidrs: ["10.0.0.1"] };
  assert.equal(isCampusIp("10.0.0.1", single), true);
  assert.equal(isCampusIp("10.0.0.2", single), false);
  assert.equal(isCampusIp("::ffff:10.0.0.1", single), true);
  assert.equal(isCampusIp("::1", { cidrs: ["::1"] }), true);
  assert.equal(isCampusIp("127.0.0.1", { cidrs: ["::1"] }), false);
  assert.equal(isCampusIp("2001:da8::1", { cidrs: ["202.113.0.0/16"] }), false);
  assert.equal(isCampusIp("202.113.0.1", { cidrs: ["2001:da8::/32"] }), false);
  // 也接受直接传网段数组。
  assert.equal(isCampusIp("202.113.20.7", CAMPUS_CIDRS), true);
});

test("非法 CIDR 与无法识别的 IP 一律不命中", () => {
  for (const ip of ["unknown", "", null, undefined, "garbage", "256.1.1.1", "1.2.3", "10.0.0.1:80"]) {
    assert.equal(isCampusIp(ip, { cidrs: CAMPUS_CIDRS }), false, String(ip));
    assert.equal(parseIp(ip), null, String(ip));
  }
  for (const config of [{}, { cidrs: [] }, { cidrs: "202.113.0.0/16" }, null, undefined]) {
    assert.equal(isCampusIp(CAMPUS_IP, config), false);
  }

  const invalid = [
    "", "   ", "10.0.0.0/33", "10.0.0.0/128", "10.0.0.0/-1", "10.0.0.0/abc", "10.0.0.0/ 8", "10.0.0.0/8/2", "10.0.0.0/",
    "1.2.3", "256.0.0.0/8", "10.1.2.3/8", "2001:db8::1/32", "0.0.0.0/0", "::/0", "::ffff:10.0.0.0/96", "abc", null, 42, {},
    "2001:db8::/129", "/8", "10.0.0.0/024",
  ];
  for (const value of invalid) {
    assert.throws(() => parseCidr(value), TypeError, String(value));
  }
  for (const value of invalid.filter((item) => typeof item === "string" && item.trim())) {
    assert.throws(() => normalizeCampusNetworkSettings({ cidrs: [value] }), CampusNetworkSettingsError, String(value));
  }
  assert.throws(() => parseCidr("0.0.0.0/0"), /默认路由/);
  assert.throws(() => parseCidr("10.1.2.3/8"), /主机位/);
  assert.throws(() => normalizeCampusNetworkSettings({ cidrs: ["10.0.0.0/8", 42] }), /第 2 个 IP 段必须是字符串/);
});

// ---------------------------------------------------------------------------
// 设置归一化
// ---------------------------------------------------------------------------

test("缺省设置为 off，等价于文件不存在", () => {
  assert.deepEqual(defaultCampusNetworkSettings(), {
    version: 1, enabled: false, mode: "off", cidrs: [], title: DEFAULT_CAMPUS_NETWORK_TITLE, message: DEFAULT_CAMPUS_NETWORK_MESSAGE, updated: "",
  });
  assert.equal(defaultCampusNetworkSettings().cidrs.length, 0, "IP 段初始为空，待校园网出口 IP 实测后填写");
  assert.equal(isCampusIp(CAMPUS_IP, defaultCampusNetworkSettings()), false);
});

test("normalizeCampusNetworkSettings 规范化 mode、cidrs 与文案", () => {
  const settings = normalizeCampusNetworkSettings({
    mode: "enforced",
    cidrs: ["10.0.0.1", "10.0.0.1/32", "", "  2001:0DB8::/32 ", "::ffff:10.0.0.1"],
    message: "  请连接\n校园网\t后下载  ",
    title: "  仅 校园网\n可以下载  ",
  }, { updated: "2026-12-03T00:00:00.000Z" });
  assert.deepEqual(settings, {
    version: 1, enabled: true, mode: "enforced", cidrs: ["10.0.0.1", "2001:db8::/32"], title: "仅 校园网 可以下载", message: "请连接 校园网 后下载", updated: "2026-12-03T00:00:00.000Z",
  });
  assert.ok(Object.isFrozen(settings) && Object.isFrozen(settings.cidrs));

  assert.equal(normalizeCampusNetworkSettings({ enabled: true, cidrs: ["10.0.0.0/8"] }).mode, "enforced", "未给 mode 时接受布尔 enabled");
  assert.equal(normalizeCampusNetworkSettings({ enabled: false }).mode, "off");
  assert.equal(normalizeCampusNetworkSettings({ message: "   " }).message, DEFAULT_CAMPUS_NETWORK_MESSAGE, "空文案回退默认值");
  assert.equal(normalizeCampusNetworkSettings({ message: "字".repeat(500) }).message.length, 200);
  // 提示标题：旧配置文件里没有这一项，或留空，都用默认标题。
  assert.equal(normalizeCampusNetworkSettings({}).title, DEFAULT_CAMPUS_NETWORK_TITLE, "旧配置没有 title 时用默认标题");
  assert.equal(normalizeCampusNetworkSettings({ title: "   " }).title, DEFAULT_CAMPUS_NETWORK_TITLE, "空标题回退默认值");
  assert.equal(normalizeCampusNetworkSettings({ title: "字".repeat(100) }).title.length, CAMPUS_TITLE_LIMIT);
});

test("非法设置在写入前被拒绝", () => {
  const rejected = (input, pattern) => assert.throws(() => normalizeCampusNetworkSettings(input), (error) => error instanceof CampusNetworkSettingsError && pattern.test(error.message));
  rejected({ mode: "on" }, /mode 必须为 off 或 enforced/);
  rejected({ mode: "enforced", enabled: false, cidrs: ["10.0.0.0/8"] }, /enabled 与 mode 不一致/);
  rejected({ enabled: "yes", cidrs: ["10.0.0.0/8"] }, /enabled 必须是布尔值/);
  rejected({ mode: "enforced", cidrs: [] }, /至少一个校园网 IP 段/);
  rejected({ mode: "enforced" }, /至少一个校园网 IP 段/);
  rejected({ cidrs: "202.113.0.0/16" }, /cidrs 必须是 IP 段数组/);
  rejected({ cidrs: [42] }, /第 1 个 IP 段必须是字符串/);
  rejected({ cidrs: ["202.113.0.0/16", "10.1.2.3/8"] }, /第 2 个 IP 段无效/);
  rejected({ message: 123 }, /提示文案必须是字符串/);
  rejected({ title: 123 }, /提示标题必须是字符串/);
  rejected({ version: 2 }, /不支持的配置版本/);
  // 空白条目视为管理页里的空行，直接忽略。
  assert.deepEqual(normalizeCampusNetworkSettings({ cidrs: ["", "   ", "10.0.0.0/8"] }).cidrs, ["10.0.0.0/8"]);
  // 去重后仍超过上限才拒绝；上限内允许。
  const many = Array.from({ length: CAMPUS_CIDR_LIMIT + 1 }, (_, index) => `10.${Math.floor(index / 256)}.${index % 256}.0/24`);
  rejected({ cidrs: many }, /最多/);
  assert.equal(normalizeCampusNetworkSettings({ cidrs: many.slice(0, CAMPUS_CIDR_LIMIT) }).cidrs.length, CAMPUS_CIDR_LIMIT);
});

// ---------------------------------------------------------------------------
// SigV4 预签名
// ---------------------------------------------------------------------------

/** 测试内独立编写的参考实现：用 encodeURIComponent 派生的编码与循环派生密钥，不复用被测代码。 */
function referencePresignedUrl({ host, canonicalPath, region, service, accessKeyId, secretAccessKey, amzDate, expires }) {
  const strict = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const scope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`;
  const params = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  };
  const canonicalQuery = Object.keys(params).sort().map((name) => `${strict(name)}=${strict(params[name])}`).join("&");
  const canonicalUri = canonicalPath.split("/").map(strict).join("/");
  const canonicalRequest = `GET\n${canonicalUri}\n${canonicalQuery}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${createHash("sha256").update(canonicalRequest, "utf8").digest("hex")}`;
  let signingKey = `AWS4${secretAccessKey}`;
  for (const part of [amzDate.slice(0, 8), region, service, "aws4_request"]) signingKey = createHmac("sha256", signingKey).update(part, "utf8").digest();
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function signatureOfCanonicalRequest({ canonicalRequest, amzDate, region, service, secretAccessKey }) {
  const scope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${createHash("sha256").update(canonicalRequest, "utf8").digest("hex")}`;
  let signingKey = `AWS4${secretAccessKey}`;
  for (const part of [amzDate.slice(0, 8), region, service, "aws4_request"]) signingKey = createHmac("sha256", signingKey).update(part, "utf8").digest();
  return createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
}

test("预签名复现 AWS 文档中的 query string 认证示例（外部已知答案）", () => {
  // AWS S3 文档 “Example: Using query parameters”：virtual-hosted 形式 GET /test.txt，有效期 86400 秒。
  const signed = presignS3Get({
    host: "examplebucket.s3.amazonaws.com", path: "/test.txt", region: "us-east-1", service: "s3",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    now: new Date("2013-05-24T00:00:00Z"), expiresInSeconds: 86_400,
  });
  const expectedSignature = "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404";
  assert.equal(signed.signature, expectedSignature);
  assert.equal(signed.url, `https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=${expectedSignature}`);
  assert.equal(signed.expiresInSeconds, 86_400);
  assert.equal(signed.expiresAt, "2013-05-25T00:00:00.000Z");
});

test("R2 预签名：host、key、查询参数齐全，签名与独立参考实现及手写 canonical request 一致", () => {
  const input = { ...R2_CREDENTIALS(), key: FILE_A_KEY, accessKeyId: R2_ENV.R2_ACCESS_KEY_ID, secretAccessKey: R2_ENV.R2_SECRET_ACCESS_KEY };
  const signed = presignR2Get({ ...input, now: SIGNED_AT });
  const host = `${R2_ENV.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;

  // 手写的 canonical request（path-style，各分段只编码一次，payload 为 UNSIGNED-PAYLOAD）。
  const canonicalQuery = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=synthetic-access-key%2F20261203%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261203T010203Z&X-Amz-Expires=600&X-Amz-SignedHeaders=host";
  const canonicalRequest = [
    "GET",
    `/nkustudy-resources/${FILE_A_PATH}`,
    canonicalQuery,
    `host:${host}`,
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const handWritten = signatureOfCanonicalRequest({ canonicalRequest, amzDate: "20261203T010203Z", region: "auto", service: "s3", secretAccessKey: R2_ENV.R2_SECRET_ACCESS_KEY });
  const reference = referencePresignedUrl({ host, canonicalPath: `/nkustudy-resources/${FILE_A_KEY}`, region: "auto", service: "s3", accessKeyId: R2_ENV.R2_ACCESS_KEY_ID, secretAccessKey: R2_ENV.R2_SECRET_ACCESS_KEY, amzDate: "20261203T010203Z", expires: 600 });

  assert.equal(signed.signature, handWritten);
  assert.equal(signed.url, reference);
  assert.equal(signed.url, `https://${host}/nkustudy-resources/${FILE_A_PATH}?${canonicalQuery}&X-Amz-Signature=${handWritten}`);
  assert.equal(signed.expiresInSeconds, DOWNLOAD_URL_TTL_SECONDS);
  assert.equal(DOWNLOAD_URL_TTL_SECONDS, 600, "有效期 10 分钟");
  assert.equal(signed.expiresAt, "2026-12-03T01:12:03.000Z");

  const url = new URL(signed.url);
  assert.equal(url.protocol, "https:");
  assert.equal(url.host, host);
  assert.equal(decodeURIComponent(url.pathname), `/${R2_ENV.R2_BUCKET}/${FILE_A_KEY}`);
  assert.deepEqual([...url.searchParams.keys()].sort(), ["X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-Expires", "X-Amz-Signature", "X-Amz-SignedHeaders"]);
  assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(url.searchParams.get("X-Amz-Credential"), "synthetic-access-key/20261203/auto/s3/aws4_request", "region 为 auto、service 为 s3");
  assert.equal(url.searchParams.get("X-Amz-Date"), "20261203T010203Z");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
  assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.match(url.searchParams.get("X-Amz-Signature"), /^[0-9a-f]{64}$/);
  assert.equal(signed.url.includes(R2_ENV.R2_SECRET_ACCESS_KEY), false, "URL 中不出现密钥");
});

function R2_CREDENTIALS() {
  return { accountId: R2_ENV.R2_ACCOUNT_ID, bucket: R2_ENV.R2_BUCKET };
}

test("签名随 key、密钥与时间变化；特殊字符按 RFC 3986 编码；非法参数拒绝签名", () => {
  const base = { ...R2_CREDENTIALS(), key: FILE_A_KEY, accessKeyId: "key", secretAccessKey: "secret", now: SIGNED_AT };
  const first = presignR2Get(base);
  assert.notEqual(presignR2Get({ ...base, key: "resources/other.pdf" }).signature, first.signature);
  assert.notEqual(presignR2Get({ ...base, secretAccessKey: "another-secret" }).signature, first.signature);
  assert.notEqual(presignR2Get({ ...base, accessKeyId: "another-key" }).signature, first.signature);
  assert.notEqual(presignR2Get({ ...base, now: new Date("2026-12-03T01:02:04Z") }).signature, first.signature);
  assert.notEqual(presignR2Get({ ...base, bucket: "another-bucket" }).signature, first.signature);
  assert.equal(presignR2Get({ ...base, key: FILE_A_KEY }).signature, first.signature, "相同输入结果确定");

  const special = presignR2Get({ ...base, key: "resources/笔记(v2)+答案 !~._-'*.pdf" });
  const specialUrl = new URL(special.url);
  assert.equal(specialUrl.pathname, "/nkustudy-resources/resources/%E7%AC%94%E8%AE%B0%28v2%29%2B%E7%AD%94%E6%A1%88%20%21~._-%27%2A.pdf");
  assert.equal(special.url, referencePresignedUrl({ host: specialUrl.host, canonicalPath: `/nkustudy-resources/resources/笔记(v2)+答案 !~._-'*.pdf`, region: "auto", service: "s3", accessKeyId: "key", secretAccessKey: "secret", amzDate: "20261203T010203Z", expires: 600 }));

  for (const override of [{ expiresInSeconds: 0 }, { expiresInSeconds: 604_801 }, { expiresInSeconds: 600.5 }, { expiresInSeconds: "600" }, { secretAccessKey: "" }, { accessKeyId: undefined }, { accountId: "" }, { bucket: "" }, { key: undefined }]) {
    assert.throws(() => presignR2Get({ ...base, key: FILE_A_KEY, ...override }), TypeError, JSON.stringify(override));
  }
});

test("privateDownloadStatus：只有 R2_PRIVATE_DOWNLOADS=1 且凭据齐全时才就绪", () => {
  const notEnabled = privateDownloadStatus({ ...R2_ENV, R2_PRIVATE_DOWNLOADS: "0" });
  assert.deepEqual(notEnabled, { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" });
  assert.deepEqual(privateDownloadStatus({}), notEnabled);
  assert.deepEqual(privateDownloadStatus({ ...R2_ENV, R2_PRIVATE_DOWNLOADS: "true" }), notEnabled, "只认精确的 1");
  for (const field of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]) {
    const env = { ...R2_ENV };
    delete env[field];
    assert.deepEqual(privateDownloadStatus(env), { ready: false, reason: "R2_CREDENTIALS_INCOMPLETE" }, field);
    assert.deepEqual(privateDownloadStatus({ ...R2_ENV, [field]: "  " }), { ready: false, reason: "R2_CREDENTIALS_INCOMPLETE" }, field);
  }
  assert.deepEqual(privateDownloadStatus({ ...R2_ENV, R2_ACCOUNT_ID: "not-an-account" }), { ready: false, reason: "R2_ACCOUNT_INVALID" });
  assert.deepEqual(privateDownloadStatus({ ...R2_ENV, R2_BUCKET: "bad/bucket" }), { ready: false, reason: "R2_BUCKET_INVALID" });
  assert.deepEqual(privateDownloadStatus(R2_ENV), { ready: true, reason: "" });
});

test("signDownloadLink：本站域名下的签名链接，格式与 Worker 的校验约定一致", () => {
  const base = { origin: "https://resources.nkustudy.top/", secret: LINK_SECRET, key: FILE_A_KEY, now: SIGNED_AT };
  const first = signDownloadLink(base);
  const url = new URL(first.url);
  assert.equal(url.origin, ORIGIN, "末尾的斜杠被规范化掉");
  assert.equal(url.pathname, `/${FILE_A_PATH}`, "对象键按路径分段各编码一次，与公开直链的路径一致");
  assert.equal(url.searchParams.get("nk_exp"), String(SIGNED_AT_UNIX + 600));
  assert.equal(url.searchParams.get("nk_sig"), first.signature);
  assert.deepEqual([...url.searchParams.keys()].sort(), ["nk_exp", "nk_sig"]);
  // 独立计算：HMAC-SHA256(密钥, "v1\n<编码后的路径>\n<过期时间>") 的十六进制。
  assert.equal(first.signature, createHmac("sha256", LINK_SECRET).update(`v1\n/${FILE_A_PATH}\n${SIGNED_AT_UNIX + 600}`, "utf8").digest("hex"));
  assert.equal(first.expiresInSeconds, DOWNLOAD_URL_TTL_SECONDS);
  assert.equal(first.expiresAt, "2026-12-03T01:12:03.000Z");
  assert.equal(signDownloadLink(base).url, first.url, "相同输入结果确定");

  const special = signDownloadLink({ ...base, key: "resources/笔记(v2)+答案 !~._-'*.pdf" });
  const specialUrl = new URL(special.url);
  assert.equal(specialUrl.pathname, "/resources/%E7%AC%94%E8%AE%B0%28v2%29%2B%E7%AD%94%E6%A1%88%20%21~._-%27%2A.pdf");
  assert.equal(special.signature, createHmac("sha256", LINK_SECRET).update(`v1\n${specialUrl.pathname}\n${SIGNED_AT_UNIX + 600}`, "utf8").digest("hex"));

  for (const override of [{ key: `${FILE_A_KEY}x` }, { secret: `${LINK_SECRET}x` }, { now: new Date("2026-12-03T01:02:04Z") }, { expiresInSeconds: 300 }]) {
    assert.notEqual(signDownloadLink({ ...base, ...override }).signature, first.signature, JSON.stringify(override));
  }
  assert.equal(signDownloadLink({ ...base, expiresInSeconds: 300 }).url.includes(`nk_exp=${SIGNED_AT_UNIX + 300}&`), true);

  assert.equal(new URL(signDownloadLink({ ...base, origin: "HTTPS://Resources.NKUStudy.top:443" }).url).origin, ORIGIN, "主机名不分大小写，默认端口省略");
  assert.equal(new URL(signDownloadLink({ ...base, origin: "https://files.example.com:8443" }).url).origin, "https://files.example.com:8443", "非默认端口保留");

  for (const override of [
    { origin: "http://resources.nkustudy.top" }, { origin: "https://resources.nkustudy.top/resources" }, { origin: "https://user:pw@resources.nkustudy.top" },
    { origin: "https://resources.nkustudy.top?x=1" }, { origin: "" }, { origin: undefined },
    { secret: "short" }, { secret: " ".repeat(40) }, { secret: 42 }, { secret: undefined },
    { key: "" }, { key: "/resources/a.pdf" }, { key: undefined },
    { expiresInSeconds: 0 }, { expiresInSeconds: 601 }, { expiresInSeconds: 600.5 }, { expiresInSeconds: "600" },
    { now: new Date("invalid") }, { now: NaN },
  ]) {
    assert.throws(() => signDownloadLink({ ...base, ...override }), TypeError, JSON.stringify(override));
  }
});

test("privateDownloadStatus：配置了本站域名转发时优先使用它，两项缺一或格式不对时明确给出原因", () => {
  const ready = privateDownloadStatus(LINK_ENV);
  assert.deepEqual(ready, { ready: true, reason: "", mode: "forwarded", linkOrigin: ORIGIN });
  assert.equal(JSON.stringify(ready).includes(LINK_SECRET), false, "状态里不出现密钥");
  assert.deepEqual(privateDownloadStatus({ ...LINK_ENV, DOWNLOAD_LINK_ORIGIN: " HTTPS://Resources.NKUStudy.top/ " }), ready, "来源规范化后相同");
  assert.deepEqual(privateDownloadStatus({ ...LINK_ENV, ...R2_ENV }), ready, "两种后端都配好时用转发");
  assert.deepEqual(privateDownloadStatus({ DOWNLOAD_LINK_SECRET: LINK_SECRET }), { ready: false, reason: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" });
  assert.deepEqual(privateDownloadStatus({ DOWNLOAD_LINK_ORIGIN: ORIGIN }), { ready: false, reason: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" });
  assert.deepEqual(privateDownloadStatus({ ...LINK_ENV, DOWNLOAD_LINK_ORIGIN: "http://resources.nkustudy.top" }), { ready: false, reason: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" });
  assert.deepEqual(privateDownloadStatus({ ...LINK_ENV, DOWNLOAD_LINK_ORIGIN: "https://resources.nkustudy.top/resources" }), { ready: false, reason: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" });
  assert.deepEqual(privateDownloadStatus({ ...LINK_ENV, DOWNLOAD_LINK_SECRET: "too-short" }), { ready: false, reason: "DOWNLOAD_LINK_SECRET_WEAK" });
  // 转发配置有误时不悄悄退回已配好的 R2 预签名，与后台显示的「未就绪」一致。
  assert.deepEqual(privateDownloadStatus({ ...R2_ENV, DOWNLOAD_LINK_ORIGIN: ORIGIN }), { ready: false, reason: "DOWNLOAD_LINK_CONFIG_INCOMPLETE" });
  // 两项都没配：沿用原来的 R2 判断。
  assert.deepEqual(privateDownloadStatus({ DOWNLOAD_LINK_ORIGIN: " ", DOWNLOAD_LINK_SECRET: " " }), { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" });
});

test("运行时：转发配置就绪时 enforced 下发本站域名的签名链接；配置有误时按演示模式处理", async () => {
  const fixture = campusFixture({ env: LINK_ENV });
  const target = fixture.service.downloadTarget(uidA, FILE_A_URL);
  await fixture.save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  await assert.rejects(fixture.campusNetwork.downloadUrl({ ip: OFF_CAMPUS_IP, target }), (error) => error.code === "CAMPUS_NETWORK_REQUIRED");
  const signed = await fixture.campusNetwork.downloadUrl({ ip: CAMPUS_IP, target });
  assert.deepEqual(signed, { url: signDownloadLink({ origin: ORIGIN, secret: LINK_SECRET, key: FILE_A_KEY, now: SIGNED_AT }).url, expiresInSeconds: 600 });
  assert.equal(new URL(signed.url).pathname, `/${FILE_A_PATH}`);
  assert.equal(JSON.stringify(signed).includes(LINK_SECRET), false);

  const broken = campusFixture({ env: { ...R2_ENV, DOWNLOAD_LINK_ORIGIN: ORIGIN } });
  await broken.save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  assert.deepEqual(await broken.campusNetwork.downloadUrl({ ip: CAMPUS_IP, target }), { url: FILE_A_URL, unenforced: true });
});

test("管理处理函数：转发就绪时带 mode: forwarded，提示改为需要把 Worker 切到强制模式，且不回显任何密钥", async () => {
  const env = { ...LINK_ENV, ...R2_ENV };
  const fixture = campusFixture({ env });
  const call = (options) => handleCampusNetworkAdmin({ store: fixture.campusNetworkStore, env, ...options });
  await fixture.save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  const view = await call({ method: "GET" });
  assert.equal("unenforced" in view.body, false);
  assert.deepEqual(view.body.privateDownloads, { ready: true, reason: "", mode: "forwarded", linkOrigin: ORIGIN });
  assert.deepEqual(view.body.warnings.length, 1);
  assert.match(view.body.warnings[0], /GATE_MODE/);
  assert.doesNotMatch(view.body.warnings[0], /R2 桶改为私有/);
  assert.equal(JSON.stringify(view.body).includes(LINK_SECRET), false, "管理接口不回显转发密钥");
  assert.equal(JSON.stringify(view.body).includes(R2_ENV.R2_SECRET_ACCESS_KEY), false);
});

// ---------------------------------------------------------------------------
// 存储：缺省 off、0600、revision CAS
// ---------------------------------------------------------------------------

test("文件不存在时等价于 mode: off，首次保存用默认文档的 revision 做 CAS", async () => {
  const store = new MemoryJsonStore();
  const filePath = path.join("data", CAMPUS_NETWORK_FILENAME);
  const campusStore = new CampusNetworkStore({ store, filePath, nowIso: () => "2026-12-03T01:00:00.000Z" });

  const document = campusStore.readDocument();
  assert.deepEqual(document.settings, defaultCampusNetworkSettings());
  assert.equal(document.revision, manifestRevision(defaultCampusNetworkSettings()));
  assert.equal(campusStore.read().settings.mode, "off");
  await assert.rejects(store.read(filePath), { code: "ENOENT" }, "读取不会创建文件");

  const saved = await campusStore.update({ mode: "off", cidrs: ["202.113.0.0/16"] }, { expectedRevision: document.revision });
  assert.deepEqual(saved.settings.cidrs, ["202.113.0.0/16"]);
  assert.equal(saved.settings.updated, "2026-12-03T01:00:00.000Z");
  assert.equal(saved.revision, manifestRevision(saved.settings));
  assert.equal(campusStore.read().revision, saved.revision);
  assert.deepEqual(store.writeOptions, [{ mode: 0o600 }], "写入固定使用 0600");
  assert.deepEqual(JSON.parse(store.contents(filePath)), saved.settings, "落盘内容即归一化后的设置文档");
});

test("保存需要 revision CAS：过期或缺失 expectedRevision 都不写入", async () => {
  const store = new MemoryJsonStore();
  const filePath = path.join("data", CAMPUS_NETWORK_FILENAME);
  const campusStore = new CampusNetworkStore({ store, filePath, nowIso: () => "2026-12-03T01:00:00.000Z" });
  const initial = campusStore.readDocument().revision;

  await assert.rejects(campusStore.update({ mode: "off" }, {}), (error) => error instanceof CampusNetworkSettingsError && error.code === "CAMPUS_NETWORK_REVISION_REQUIRED" && error.statusCode === 400);
  await assert.rejects(campusStore.update({ mode: "off" }, { expectedRevision: "" }), /expectedRevision/);
  const first = await campusStore.update({ cidrs: ["202.113.0.0/16"] }, { expectedRevision: initial });

  // 两个管理员基于同一 revision 并发保存：只有一个成功，另一个 409 且拿到当前 revision。
  const attempts = await Promise.allSettled([
    campusStore.update({ message: "甲的文案" }, { expectedRevision: first.revision }),
    campusStore.update({ message: "乙的文案" }, { expectedRevision: first.revision }),
  ]);
  assert.equal(attempts.filter((item) => item.status === "fulfilled").length, 1);
  const conflict = attempts.find((item) => item.status === "rejected").reason;
  assert.ok(conflict instanceof ManifestConflictError);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.currentRevision, campusStore.read().revision);

  await assert.rejects(campusStore.update({ mode: "enforced", message: "不应写入" }, { expectedRevision: initial }), (error) => error instanceof ManifestConflictError);
  await assert.rejects(campusStore.update({ cidrs: ["10.1.2.3/8"] }, { expectedRevision: campusStore.read().revision }), (error) => error instanceof CampusNetworkSettingsError && /主机位/.test(error.message));
  assert.equal(campusStore.read().settings.message !== "不应写入", true);
  assert.equal(campusStore.read().settings.cidrs.join(","), "202.113.0.0/16", "被拒绝的保存不改变已存配置");

  // 部分字段更新保留其余字段。
  const latest = campusStore.read();
  const partial = await campusStore.update({ mode: "enforced" }, { expectedRevision: latest.revision });
  assert.deepEqual(partial.settings, { ...latest.settings, enabled: true, mode: "enforced", updated: "2026-12-03T01:00:00.000Z" });
});

test("配置损坏时读取抛出明确错误并限频记录日志；可解析但有误时保留原值与 revision 供修正", async () => {
  const logs = [];
  const store = new MemoryJsonStore();
  const filePath = path.join("data", CAMPUS_NETWORK_FILENAME);
  const campusStore = new CampusNetworkStore({ store, filePath, logError: (message) => logs.push(message) });
  store.seedRaw(filePath, "{ not json");
  assert.throws(() => campusStore.read(), (error) => error instanceof CampusNetworkConfigError && error.code === "CAMPUS_NETWORK_CONFIG_INVALID" && error.statusCode === 503 && /不是有效的 JSON/.test(error.message));
  assert.throws(() => campusStore.read(), /不是有效的 JSON/);
  assert.equal(logs.length, 1, "同一错误每分钟只记录一次");
  await assert.rejects(campusStore.update({ mode: "off" }, { expectedRevision: "any" }), CampusNetworkConfigError, "文件无法解析时无法做 CAS，返回明确错误");

  store.seedRaw(filePath, JSON.stringify([]));
  const notObject = campusStore.readDocument();
  assert.equal(notObject.revision, null);
  assert.match(notObject.error, /必须是 JSON 对象/);
  await assert.rejects(campusStore.update({ mode: "off" }, { expectedRevision: "any" }), CampusNetworkConfigError);

  // 手改文件留下的笔误：公开接口拒绝使用，但管理接口能读出原值与 revision 并直接改正。
  store.seedRaw(filePath, JSON.stringify({ version: 1, enabled: true, mode: "enforced", cidrs: ["202.113.0.0/16", "10.1.2.3/8"], message: "手改文案", updated: "2026-12-02T00:00:00.000Z" }));
  const damaged = campusStore.readDocument();
  assert.equal(damaged.settings, null);
  assert.equal(damaged.raw.message, "手改文案");
  assert.equal(typeof damaged.revision, "string");
  assert.match(damaged.error, /第 2 个 IP 段无效/);
  assert.throws(() => campusStore.read(), CampusNetworkConfigError);
  await assert.rejects(campusStore.update({ cidrs: ["202.113.0.0/16"] }, { expectedRevision: "stale" }), ManifestConflictError);
  const repaired = await campusStore.update({ cidrs: ["202.113.0.0/16"] }, { expectedRevision: damaged.revision });
  assert.deepEqual(repaired.settings.cidrs, ["202.113.0.0/16"]);
  assert.equal(repaired.settings.message, "手改文案");
  assert.equal(repaired.settings.mode, "enforced");
  assert.equal(campusStore.read().settings.mode, "enforced");
});

// ---------------------------------------------------------------------------
// 运行时与管理处理函数
// ---------------------------------------------------------------------------

test("运行时：access 如实返回 campus 判定，downloadUrl 按 off / enforced / 凭据就绪情况分流", async () => {
  const off = campusFixture();
  const target = off.service.downloadTarget(uidA, FILE_A_URL);
  assert.deepEqual(target, { publicUrl: FILE_A_URL, key: FILE_A_KEY });
  assert.deepEqual(await off.campusNetwork.access(CAMPUS_IP), { campus: false, mode: "off", ip: CAMPUS_IP }, "未配置网段时 campus 如实为 false");
  await off.save({ cidrs: CAMPUS_CIDRS });
  assert.deepEqual(await off.campusNetwork.access(CAMPUS_IP), { campus: true, mode: "off", ip: CAMPUS_IP }, "off 模式也如实返回 campus");
  assert.deepEqual(await off.campusNetwork.access(OFF_CAMPUS_IP), { campus: false, mode: "off", ip: OFF_CAMPUS_IP });
  assert.deepEqual(await off.campusNetwork.downloadUrl({ ip: OFF_CAMPUS_IP, target }), { url: FILE_A_URL, unrestricted: true }, "off 模式与今天完全等价");

  await off.save({ mode: "enforced", message: "请连接校园网后下载" });
  assert.deepEqual(await off.campusNetwork.access(OFF_CAMPUS_IP), { campus: false, mode: "enforced", ip: OFF_CAMPUS_IP, title: DEFAULT_CAMPUS_NETWORK_TITLE, message: "请连接校园网后下载" });
  await assert.rejects(off.campusNetwork.downloadUrl({ ip: OFF_CAMPUS_IP, target }), (error) => error.statusCode === 403 && error.code === "CAMPUS_NETWORK_REQUIRED" && error.message === "请连接校园网后下载");
  await assert.rejects(off.campusNetwork.downloadUrl({ ip: "unknown", target }), (error) => error.code === "CAMPUS_NETWORK_REQUIRED");
  assert.deepEqual(await off.campusNetwork.downloadUrl({ ip: CAMPUS_IP, target }), { url: FILE_A_URL, unenforced: true }, "未启用私密下载：演示模式回退公开直链");

  const ready = campusFixture({ env: R2_ENV });
  await ready.save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  const signed = await ready.campusNetwork.downloadUrl({ ip: CAMPUS_IP, target });
  assert.deepEqual(Object.keys(signed).sort(), ["expiresInSeconds", "url"]);
  assert.equal(signed.expiresInSeconds, 600);
  assert.equal(signed.url, presignR2Get({ ...R2_CREDENTIALS(), key: FILE_A_KEY, accessKeyId: R2_ENV.R2_ACCESS_KEY_ID, secretAccessKey: R2_ENV.R2_SECRET_ACCESS_KEY, now: SIGNED_AT }).url);
  assert.equal(signed.url.startsWith(`https://${R2_ENV.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_ENV.R2_BUCKET}/`), true);
});

test("管理处理函数：GET 返回设置与 revision，PUT 需要 CAS，切换 enforced 时给出演示模式警告", async () => {
  const logs = [];
  const env = {};
  const fixture = campusFixture({ env, logs });
  const { campusNetworkStore } = fixture;
  const call = (options) => handleCampusNetworkAdmin({ store: campusNetworkStore, env, ...options });

  const read = await call({ method: "GET" });
  assert.equal(read.status, 200);
  assert.equal(read.body.ok, true);
  assert.deepEqual(read.body.data, defaultCampusNetworkSettings());
  assert.equal(read.body.revision, manifestRevision(defaultCampusNetworkSettings()));
  assert.deepEqual(read.body.privateDownloads, { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" });
  assert.deepEqual(read.body.warnings, []);
  assert.equal("unenforced" in read.body, false);

  const missingRevision = await call({ method: "PUT", body: { data: { cidrs: ["202.113.0.0/16"] } } });
  assert.equal(missingRevision.status, 400);
  assert.equal(missingRevision.body.code, "CAMPUS_NETWORK_REVISION_REQUIRED");

  const invalid = await call({ method: "PUT", body: { data: { cidrs: ["202.113.0.0/16", "bad"] }, expectedRevision: read.body.revision } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "CAMPUS_NETWORK_SETTINGS_INVALID");
  assert.equal(invalid.body.field, "cidrs");
  assert.match(invalid.body.error, /第 2 个 IP 段无效/);
  assert.equal(campusNetworkStore.read().settings.cidrs.length, 0, "被拒绝的保存不落盘");

  const enforcedTooEarly = await call({ method: "PUT", body: { data: { mode: "enforced" }, expectedRevision: read.body.revision } });
  assert.equal(enforcedTooEarly.status, 400, "网段为空时不能切换到 enforced");

  // 只填网段、保持 off：无警告。
  const filled = await call({ method: "PUT", body: { data: { cidrs: CAMPUS_CIDRS, message: "请连接校园网后下载" }, expectedRevision: read.body.revision } });
  assert.equal(filled.status, 200);
  assert.deepEqual(filled.body.data.cidrs, CAMPUS_CIDRS);
  assert.deepEqual(filled.body.warnings, []);
  assert.equal("unenforced" in filled.body, false);
  assert.equal(filled.body.revision, campusNetworkStore.read().revision);

  // 切换到 enforced 但 R2_PRIVATE_DOWNLOADS 未开启：明确提示仍是演示模式。
  const stale = await call({ method: "PUT", body: { data: { mode: "enforced" }, expectedRevision: read.body.revision } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "CAMPUS_NETWORK_REVISION_CONFLICT");
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.currentRevision, filled.body.revision);
  assert.equal(campusNetworkStore.read().settings.mode, "off");

  const demo = await call({ method: "PUT", body: { data: { mode: "enforced" }, expectedRevision: filled.body.revision } });
  assert.equal(demo.status, 200);
  assert.equal(demo.body.data.mode, "enforced");
  assert.equal(demo.body.data.enabled, true);
  assert.equal(demo.body.unenforced, true, "明确的演示模式标记");
  assert.deepEqual(demo.body.privateDownloads, { ready: false, reason: "R2_PRIVATE_DOWNLOADS_NOT_ENABLED" });
  assert.equal(demo.body.warnings.length, 1);
  assert.match(demo.body.warnings[0], /演示模式/);
  assert.match(demo.body.warnings[0], /R2_PRIVATE_DOWNLOADS/);

  // 开关打开但凭据不全：同样提示演示模式。
  env.R2_PRIVATE_DOWNLOADS = "1";
  const incomplete = await call({ method: "GET" });
  assert.equal(incomplete.body.unenforced, true);
  assert.deepEqual(incomplete.body.privateDownloads, { ready: false, reason: "R2_CREDENTIALS_INCOMPLETE" });
  assert.match(incomplete.body.warnings[0], /演示模式/);

  // 凭据齐全：不再标记 unenforced，改为提醒"桶仍公开时限制尚未真正生效"。
  Object.assign(env, R2_ENV);
  const ready = await call({ method: "GET" });
  assert.equal("unenforced" in ready.body, false);
  assert.deepEqual(ready.body.privateDownloads, { ready: true, reason: "" });
  assert.deepEqual(ready.body.warnings.length, 1);
  assert.match(ready.body.warnings[0], /桶改为私有/);
  assert.equal(JSON.stringify(ready.body).includes(R2_ENV.R2_SECRET_ACCESS_KEY), false, "管理接口不回显密钥");

  // 回到 off：保存成功且警告清空（回退方法）。
  const off = await call({ method: "PUT", body: { data: { mode: "off" }, expectedRevision: ready.body.revision } });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.mode, "off");
  assert.deepEqual(off.body.warnings, []);
  assert.equal(off.body.data.cidrs.join(","), CAMPUS_CIDRS.join(","), "回退不会清空已填写的网段");
});

test("管理处理函数：配置损坏时返回 503，可解析但有误时返回原值、revision 与 configError", async () => {
  const logs = [];
  const fixture = campusFixture({ logs });
  const { campusNetworkStore, store } = fixture;
  const call = (options) => handleCampusNetworkAdmin({ store: campusNetworkStore, ...options });

  store.seedRaw(campusNetworkStore.filePath, "broken");
  const broken = await call({ method: "GET" });
  assert.equal(broken.status, 503);
  assert.equal(broken.body.ok, false);
  assert.equal(broken.body.code, "CAMPUS_NETWORK_CONFIG_INVALID");
  assert.match(broken.body.error, /不是有效的 JSON/);
  const brokenPut = await call({ method: "PUT", body: { data: { mode: "off" }, expectedRevision: "any" } });
  assert.equal(brokenPut.status, 503);
  assert.equal(brokenPut.body.code, "CAMPUS_NETWORK_CONFIG_INVALID");

  const raw = { version: 1, enabled: true, mode: "enforced", cidrs: ["10.1.2.3/8"], message: "手改文案", updated: "" };
  store.seedRaw(campusNetworkStore.filePath, JSON.stringify(raw));
  const damaged = await call({ method: "GET" });
  assert.equal(damaged.status, 200);
  assert.deepEqual(damaged.body.data, raw);
  assert.equal(damaged.body.revision, manifestRevision(raw));
  assert.match(damaged.body.configError, /配置无效/);
  const repaired = await call({ method: "PUT", body: { data: { cidrs: ["202.113.0.0/16"] }, expectedRevision: damaged.body.revision } });
  assert.equal(repaired.status, 200);
  assert.equal("configError" in repaired.body, false);
  assert.deepEqual(repaired.body.data.cidrs, ["202.113.0.0/16"]);

  assert.equal((await call({ method: "DELETE" })).status, 405);
});

// ---------------------------------------------------------------------------
// 公开路由
// ---------------------------------------------------------------------------

test("路由：off 模式返回现有公开直链，响应 no-store 且不受 If-None-Match 影响", async () => {
  const { handler, service } = campusFixture();
  const listed = service.resources(uidA).items.find((item) => item.title === "试题 一.pdf").download_url;
  assert.equal(listed, FILE_A_URL);

  for (const resourcePath of [FILE_A_URL, FILE_A_PATH, `/${FILE_A_PATH}`, FILE_A_KEY]) {
    const response = await invoke(handler, "GET", downloadUrlRoute(uidA, resourcePath), { headers: { "if-none-match": '"old"' } });
    assert.equal(response.status, 200, resourcePath);
    assert.equal(response.headers["cache-control"], "no-store", resourcePath);
    assert.equal(response.headers.etag, undefined, resourcePath);
    assert.deepEqual(JSON.parse(response.body), { code: 0, data: { url: listed, unrestricted: true } }, resourcePath);
  }
  // 映射 IPv6 形式的连接地址在 off 模式下同样返回直链。
  const mapped = await invoke(handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), { remoteAddress: "::ffff:127.0.0.1" });
  assert.equal(JSON.parse(mapped.body).data.url, listed);
});

test("路由：enforced 且非校园 IP 返回 403 CAMPUS_NETWORK_REQUIRED，文案取自配置", async () => {
  const { handler, save } = campusFixture({ env: R2_ENV });
  await save({ mode: "enforced", cidrs: CAMPUS_CIDRS, message: "请在校园网内下载课程资料" });
  const response = await invoke(handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), { remoteAddress: OFF_CAMPUS_IP });
  assert.equal(response.status, 403);
  assert.deepEqual(JSON.parse(response.body), { code: "CAMPUS_NETWORK_REQUIRED", message: "请在校园网内下载课程资料" });
  assert.equal(response.headers["cache-control"], "no-store");
});

test("路由：enforced 且校园 IP，无凭据时返回公开直链并标记 unenforced", async () => {
  const { handler, save } = campusFixture();
  await save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  const response = await invoke(handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), { remoteAddress: CAMPUS_IP });
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(response.body), { code: 0, data: { url: FILE_A_URL, unenforced: true } });
  assert.equal(JSON.parse(response.body).data.expiresInSeconds, undefined);
});

test("路由：enforced 且校园 IP，凭据齐全时返回 10 分钟有效的预签名 URL", async () => {
  const { handler, save } = campusFixture({ env: R2_ENV });
  await save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  // 经可信代理（本机 Caddy）传入的 X-Forwarded-For 才是客户端 IP；mapped IPv6 也按 IPv4 判定。
  const response = await invoke(handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), {
    remoteAddress: "::ffff:127.0.0.1", headers: { "x-forwarded-for": `198.51.100.2, ${CAMPUS_IP}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  const data = JSON.parse(response.body).data;
  assert.deepEqual(Object.keys(data).sort(), ["expiresInSeconds", "url"]);
  assert.equal(data.expiresInSeconds, 600);

  const url = new URL(data.url);
  assert.equal(url.protocol, "https:");
  assert.equal(url.host, `${R2_ENV.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  assert.equal(decodeURIComponent(url.pathname), `/${R2_ENV.R2_BUCKET}/${FILE_A_KEY}`);
  assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(url.searchParams.get("X-Amz-Credential"), "synthetic-access-key/20261203/auto/s3/aws4_request");
  assert.equal(url.searchParams.get("X-Amz-Date"), "20261203T010203Z");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
  assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.match(url.searchParams.get("X-Amz-Signature"), /^[0-9a-f]{64}$/);
  assert.equal(data.url, referencePresignedUrl({ host: url.host, canonicalPath: `/${R2_ENV.R2_BUCKET}/${FILE_A_KEY}`, region: "auto", service: "s3", accessKeyId: R2_ENV.R2_ACCESS_KEY_ID, secretAccessKey: R2_ENV.R2_SECRET_ACCESS_KEY, amzDate: "20261203T010203Z", expires: 600 }));

  // 非校园 IP 不会被 X-Forwarded-For 之外的来源放行：直连的非校园地址仍 403。
  const denied = await invoke(handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), { remoteAddress: OFF_CAMPUS_IP, headers: { "x-forwarded-for": CAMPUS_IP } });
  assert.equal(denied.status, 403, "非可信代理直连时忽略 X-Forwarded-For");
});

test("路由：课程或文件不存在返回 404，缺少参数返回 400，且都不会签发任意 key", async () => {
  const { handler, save } = campusFixture({ env: R2_ENV });
  await save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  const others = campusFixture();
  const listed = others.service.resources(uidB).items[0].download_url;

  const cases = [
    [downloadUrlRoute("missing-course", FILE_A_PATH), 404, "COURSE_NOT_FOUND"],
    [downloadUrlRoute(uidB, FILE_A_PATH), 404, "RESOURCE_NOT_FOUND", "文件不属于该课程"],
    [downloadUrlRoute(uidA, listed), 404, "RESOURCE_NOT_FOUND", "别的课程的文件"],
    [downloadUrlRoute(uidA, "resources/大一下/通识选修课/中文课程/.openlist"), 404, "RESOURCE_NOT_FOUND", "不可见的占位文件"],
    [downloadUrlRoute(uidA, "resources/大一下/通识选修课/中文课程/往年真题/../目录/.openlist"), 404, "RESOURCE_NOT_FOUND"],
    [downloadUrlRoute(uidA, "resources/secret/内部资料.pdf"), 404, "RESOURCE_NOT_FOUND", "manifest 之外的 key"],
    [downloadUrlRoute(uidA, FILE_A_PATH.replace("%E8%AF%95%E9%A2%98", "%E8%AF%95%E9%A2%98x")), 404, "RESOURCE_NOT_FOUND", "前缀相同也不行"],
    [downloadUrlRoute(uidA, FILE_A_PATH + "x"), 404, "RESOURCE_NOT_FOUND"],
    [downloadUrlRoute(uidA, "x" + FILE_A_PATH), 404, "RESOURCE_NOT_FOUND"],
    [downloadUrlRoute(uidA, `https://attacker.example/${FILE_A_PATH}`), 404, "RESOURCE_NOT_FOUND", "域名不符"],
    [downloadUrlRoute(uidA, `${FILE_A_URL}?x=1`), 404, "RESOURCE_NOT_FOUND"],
    [downloadUrlRoute(uidA, "x".repeat(2049)), 404, "RESOURCE_NOT_FOUND"],
    [downloadUrlRoute(uidA, ""), 400, "INVALID_DOWNLOAD_REQUEST"],
    [downloadUrlRoute("", FILE_A_PATH), 400, "INVALID_DOWNLOAD_REQUEST"],
    ["/api/v1/resources/download-url", 400, "INVALID_DOWNLOAD_REQUEST"],
  ];
  for (const [route, status, code] of cases) {
    const response = await invoke(handler, "GET", route, { remoteAddress: CAMPUS_IP });
    assert.equal(response.status, status, route);
    assert.equal(JSON.parse(response.body).code, code, route);
    assert.equal(response.headers["cache-control"], "no-store", route);
    assert.equal(/X-Amz-Signature/.test(response.body), false, route);
  }
  // POST 不注册。
  assert.equal((await invoke(handler, "POST", "/api/v1/resources/download-url")).status, 404);
});

test("路由：download-url 命中按 IP 的现有限流，限流器拿到的是可信代理解析后的客户端 IP", async () => {
  const blocked = campusFixture({ limiter: () => false });
  await blocked.save({ mode: "enforced", cidrs: CAMPUS_CIDRS });
  const response = await invoke(blocked.handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), { remoteAddress: CAMPUS_IP });
  assert.equal(response.status, 429);
  assert.deepEqual(JSON.parse(response.body), { code: "DOWNLOAD_URL_RATE_LIMITED", message: "下载链接请求过于频繁，请稍后再试。" });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(blocked.limited, [CAMPUS_IP]);
  assert.equal((await invoke(blocked.handler, "GET", downloadUrlRoute("missing", "x"))).status, 429, "限流先于参数与文件校验");

  const allowed = campusFixture({ limiter: () => true });
  await invoke(allowed.handler, "GET", downloadUrlRoute(uidA, FILE_A_URL), { remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": `198.51.100.2, ${OFF_CAMPUS_IP}` } });
  assert.deepEqual(allowed.limited, [OFF_CAMPUS_IP], "走可信代理规则取最右侧的非可信地址");
});

test("路由：GET /api/v1/network/access 在 off 与 enforced 下都如实返回 campus 判定", async () => {
  const { handler, save } = campusFixture();
  const before = await invoke(handler, "GET", "/api/v1/network/access", { headers: { "if-none-match": '"old"' } });
  assert.equal(before.status, 200);
  assert.equal(before.headers["cache-control"], "no-store", "因请求方 IP 而异，不能被缓存");
  assert.equal(before.headers.etag, undefined);
  assert.deepEqual(JSON.parse(before.body), { code: 0, data: { campus: false, mode: "off", ip: OFF_CAMPUS_IP } });

  await save({ cidrs: CAMPUS_CIDRS });
  const campus = await invoke(handler, "GET", "/api/v1/network/access", { remoteAddress: CAMPUS_IP });
  assert.deepEqual(JSON.parse(campus.body), { code: 0, data: { campus: true, mode: "off", ip: CAMPUS_IP } });
  const mapped = await invoke(handler, "GET", "/api/v1/network/access", { remoteAddress: "::ffff:ca71:1407" });
  assert.equal(JSON.parse(mapped.body).data.campus, true, "mapped IPv6 归一化后命中 IPv4 段");
  const v6 = await invoke(handler, "GET", "/api/v1/network/access", { remoteAddress: "2001:DA8::5" });
  assert.deepEqual(JSON.parse(v6.body).data, { campus: true, mode: "off", ip: "2001:da8::5" });

  await save({ mode: "enforced", message: "请在校园网内下载课程资料" });
  const enforced = await invoke(handler, "GET", "/api/v1/network/access", { remoteAddress: OFF_CAMPUS_IP });
  assert.deepEqual(JSON.parse(enforced.body), { code: 0, data: { campus: false, mode: "enforced", ip: OFF_CAMPUS_IP, title: DEFAULT_CAMPUS_NETWORK_TITLE, message: "请在校园网内下载课程资料" } });
  assert.equal("message" in JSON.parse((await invoke(handler, "GET", "/api/v1/network/access", { remoteAddress: CAMPUS_IP })).body).data, true, "enforced 模式下校园网 IP 也返回文案");
});

test("路由：配置损坏时两个公开接口都返回 503 CAMPUS_NETWORK_UNAVAILABLE（fail closed）", async () => {
  const fixture = campusFixture({ env: R2_ENV });
  fixture.store.seedRaw(fixture.campusNetworkStore.filePath, JSON.stringify({ version: 1, mode: "enforced", cidrs: ["bad"] }));
  for (const route of [downloadUrlRoute(uidA, FILE_A_URL), "/api/v1/network/access"]) {
    const response = await invoke(fixture.handler, "GET", route, { remoteAddress: CAMPUS_IP });
    assert.equal(response.status, 503, route);
    assert.equal(JSON.parse(response.body).code, "CAMPUS_NETWORK_UNAVAILABLE", route);
    assert.equal(response.headers["cache-control"], "no-store", route);
  }
  assert.deepEqual(fixture.limited, [CAMPUS_IP], "配置损坏不影响限流计数");
});

test("路由：未注入 campusNetwork 时两个接口返回 503，而不是放行或崩溃", async () => {
  const handler = createPublicApiHandler({ service: serviceFixture(), readBody: async () => ({}), clientIp: () => "203.0.113.9" });
  for (const route of [downloadUrlRoute(uidA, FILE_A_PATH), "/api/v1/network/access"]) {
    const response = await invoke(handler, "GET", route);
    assert.equal(response.status, 503, route);
    assert.equal(JSON.parse(response.body).code, "CAMPUS_NETWORK_UNAVAILABLE", route);
  }
});

// ---------------------------------------------------------------------------
// 静态接线契约
// ---------------------------------------------------------------------------

test("管理接口在权限注册表与 admin-server 中都使用独立权限点 campus-network.manage（不再是 R2 同步的 storage.manage），并委托给同一处理函数", async () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["GET /admin-api/campus-network"], "campus-network.manage");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["PUT /admin-api/campus-network"], "campus-network.manage");
  // R2 发布与同步仍归 storage.manage：两件事可以分别授权。
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/r2-publish"], "storage.manage");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/sync-r2"], "storage.manage");
  assert.equal(ADMIN_ROUTE_PERMISSIONS["POST /admin-api/sync-r2-all"], "storage.manage");
  assert.equal(ADMIN_PERMISSION_POINTS.includes("campus-network.manage"), true);
  assert.equal(ADMIN_ROLE_PRESETS.super_admin.includes("campus-network.manage"), true, "超管预设包含新权限点");
  const source = await fs.readFile(new URL("../server/admin-server.mjs", import.meta.url), "utf8");
  for (const method of ["GET", "PUT"]) {
    const start = source.indexOf(`if (req.method === "${method}" && url.pathname === "/admin-api/campus-network") {`);
    assert.notEqual(start, -1, `${method} 路由已注册`);
    const block = source.slice(start, source.indexOf("\n    }\n", start));
    assert.match(block, /requirePermission\(req, account, "campus-network\.manage", res\)/, `${method} 先校验权限点`);
    assert.equal(block.includes("storage.manage"), false, `${method} 不再按 R2 同步的权限放行`);
    assert.equal(block.includes(`handleCampusNetworkAdmin({ store: campusNetworkStore, method: "${method}"`), true, `${method} 委托给处理函数`);
    if (method === "PUT") assert.equal(block.indexOf("requirePermission(") < block.indexOf("readBody("), true, "先鉴权后读请求体");
  }
  // 配置落在运行数据目录，并通过现有 JSON store 读写；公开路由拿到运行时依赖。
  assert.match(source, /new CampusNetworkStore\(\{ store: jsonStore, filePath: path\.join\(dataDir, CAMPUS_NETWORK_FILENAME\) \}\)/);
  assert.match(source, /const campusNetwork = createCampusNetworkRuntime\(\{ store: campusNetworkStore, env: process\.env \}\)/);
  assert.match(source, /communitySupport, campusNetwork,/);
  assert.match(source, /assertDownloadUrlAttempt: \(ip\) => consumeLayeredAttempt\("resource-download-url", ip, \{ perIp: [\d_]+, global: [\d_]+ \}\)/);
});

/** 从 admin-server 源码中取出路由代码块并编译成可执行函数：直接执行真实路由语句，而不是复述它。 */
async function loadAdminRoute(method, dependencies) {
  const source = await fs.readFile(new URL("../server/admin-server.mjs", import.meta.url), "utf8");
  const start = source.indexOf(`if (req.method === "${method}" && url.pathname === "/admin-api/campus-network") {`);
  assert.notEqual(start, -1);
  const block = source.slice(start, source.indexOf("\n    }\n", start) + "\n    }\n".length);
  const names = ["req", "url", "account", "res", "requirePermission", "handleCampusNetworkAdmin", "readBody", "json", "campusNetworkStore", "process"];
  // 代码块只含 `return;`，命中并以任意路径结束时解析为 undefined；未命中时落到末尾返回 false。
  const route = new Function(...names, `return (async () => { ${block}\n return false; })();`);
  const res = {};
  return async (req, account) => {
    const outcome = await route({ method, ...req }, new URL(`/admin-api/campus-network?x=1`, "https://nkustudy.top"), account, res, ...names.slice(4).map((name) => dependencies[name]));
    assert.notEqual(outcome, false, `${method} 路由被命中`);
    return res;
  };
}

test("执行 admin-server 的真实路由代码块：没有 campus-network.manage 时拒绝且不读请求体（只有 R2 同步权限也不行），有权限时走处理函数并记录审计摘要", async () => {
  const env = {};
  const { campusNetworkStore, store } = campusFixture({ env });
  const written = [];
  const bodies = [];
  const audit = () => ({ action: "PUT /admin-api/campus-network", summary: {} });
  const dependencies = {
    requirePermission: (req, account, permission) => hasAdminPermission(account, permission),
    handleCampusNetworkAdmin,
    readBody: async (req) => { bodies.push(req); return { data: { cidrs: ["192.0.2.0/24"] }, expectedRevision: campusNetworkStore.readDocument().revision }; },
    json: (res, status, body) => { written.push({ status, body }); },
    campusNetworkStore,
    process: { env },
  };
  const viewer = { username: "viewer1", enabled: true, permissions: ["content.read"] };
  // 只有 R2 同步权限的账号：拆分后不再能改下载限制。
  const r2Operator = { username: "r2ops", enabled: true, permissions: ["storage.manage"] };
  const superAdmin = { username: "Shview", enabled: true, permissions: [...ADMIN_PERMISSION_POINTS] };

  // 仅 content.read：GET 与 PUT 都在权限检查处返回，既不读请求体也不触碰处理函数。
  await (await loadAdminRoute("GET", dependencies))({}, viewer);
  await (await loadAdminRoute("PUT", dependencies))({}, viewer);
  await (await loadAdminRoute("GET", dependencies))({}, r2Operator);
  await (await loadAdminRoute("PUT", dependencies))({}, r2Operator);
  assert.equal(written.length, 0);
  assert.equal(bodies.length, 0);
  await assert.rejects(store.read(campusNetworkStore.filePath), { code: "ENOENT" }, "未授权请求不会创建配置文件");

  // 与 admin-server 的真实 requirePermission 一致：无权限时由它直接写出 403 并返回 false。
  const denied = { statusCode: 200, payloads: [] };
  const forbidding = { ...dependencies, requirePermission: (req, account, permission) => { if (hasAdminPermission(account, permission)) return true; denied.statusCode = 403; denied.payloads.push({ ok: false, error: "没有执行该操作的权限。" }); return false; } };
  await (await loadAdminRoute("PUT", forbidding))({}, viewer);
  await (await loadAdminRoute("PUT", forbidding))({}, r2Operator);
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.payloads.length, 2, "只读账号和只有 R2 同步权限的账号各被拒绝一次");
  assert.equal(bodies.length, 0, "鉴权失败后立即返回，不读取请求体");
  assert.equal(written.length, 0, "鉴权失败后不会进入处理函数");

  // 超管：GET 返回默认设置。
  const req = { __audit: audit() };
  await (await loadAdminRoute("GET", dependencies))(req, superAdmin);
  assert.equal(written.length, 1);
  assert.equal(written[0].status, 200);
  assert.equal(written[0].body.data.mode, "off");
  assert.equal(req.__audit.action, "PUT /admin-api/campus-network", "GET 不改动审计动作");

  // 超管：PUT 成功，审计动作与摘要由路由代码写入。
  await (await loadAdminRoute("PUT", dependencies))(req, superAdmin);
  assert.equal(bodies.length, 1);
  assert.equal(written.at(-1).status, 200);
  assert.deepEqual(written.at(-1).body.data.cidrs, ["192.0.2.0/24"]);
  assert.equal(req.__audit.action, "campus-network.updated");
  assert.deepEqual(req.__audit.summary, { mode: { before: "off", after: "off" }, cidrCount: 1, cidrsChanged: true, signing: "unenforced" }, "审计摘要写出变化前后的模式、网段数量、网段是否变化和签名后端");
  assert.equal(JSON.stringify(req.__audit.summary).includes("192.0.2.0/24"), false, "审计摘要不记录网段本身");
  assert.equal(JSON.stringify(written.at(-1).body).includes(LINK_SECRET), false, "响应不回显任何密钥");

  // 再切到 enforced（已配置本站域名转发）：摘要写出从 off 到 enforced 的变化、网段未变、签名后端是转发。
  const forwarded = { ...dependencies, process: { env: LINK_ENV }, readBody: async () => ({ data: { mode: "enforced" }, expectedRevision: campusNetworkStore.readDocument().revision }) };
  const switchReq = { __audit: audit() };
  await (await loadAdminRoute("PUT", forwarded))(switchReq, superAdmin);
  assert.equal(written.at(-1).status, 200);
  assert.equal(switchReq.__audit.action, "campus-network.updated");
  assert.deepEqual(switchReq.__audit.summary, { mode: { before: "off", after: "enforced" }, cidrCount: 1, cidrsChanged: false, signing: "forwarded" });
  assert.equal(JSON.stringify(switchReq.__audit.summary).includes(LINK_SECRET), false, "审计摘要不回显任何密钥");

  // 过期 revision：409 交给调用方，且不被误记为已更新。
  const staleReq = { __audit: audit() };
  const stale = { ...dependencies, readBody: async () => ({ data: { mode: "off" }, expectedRevision: "stale" }) };
  await (await loadAdminRoute("PUT", stale))(staleReq, superAdmin);
  assert.equal(written.at(-1).status, 409);
  assert.equal(written.at(-1).body.code, "CAMPUS_NETWORK_REVISION_CONFLICT");
  assert.equal(staleReq.__audit.action, "PUT /admin-api/campus-network");
});

// ---------------------------------------------------------------------------
// 真实文件系统（现有 AtomicJsonStore）
// ---------------------------------------------------------------------------

test("真实文件：campus-network.json 以 0600 原子落盘，缺省 off，CAS 与读取结果一致", { skip: process.platform === "win32" && "Windows 上目录 fsync 返回 EPERM，AtomicJsonStore 无法写入（已知环境限制）" }, async (t) => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nkustudy-campus-network-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const jsonStore = new AtomicJsonStore({ allowedRoot: directory });
  const filePath = path.join(directory, CAMPUS_NETWORK_FILENAME);
  const campusStore = new CampusNetworkStore({ store: jsonStore, filePath, nowIso: () => "2026-12-03T01:00:00.000Z" });

  assert.equal(campusStore.read().settings.mode, "off", "文件不存在时等价于 off");
  const initial = campusStore.readDocument().revision;
  const saved = await campusStore.update({ mode: "off", cidrs: CAMPUS_CIDRS }, { expectedRevision: initial });

  const stat = await fs.stat(filePath);
  assert.equal(stat.mode & 0o777, 0o600);
  const text = await fs.readFile(filePath, "utf8");
  assert.equal(text, `${JSON.stringify(saved.settings, null, 2)}\n`);
  assert.deepEqual(campusStore.read(), { settings: saved.settings, revision: saved.revision });
  await assert.rejects(campusStore.update({ mode: "off" }, { expectedRevision: initial }), ManifestConflictError);
});
