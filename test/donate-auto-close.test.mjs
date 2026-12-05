import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import Database from "better-sqlite3";
import { DonateOrderStore } from "../server/donate-order-store.mjs";
import { DEFAULT_ORDER_TIMEOUT_MINUTES, DonatePayStore, normalizeOrderTimeoutMinutes, orderTimeoutMs } from "../server/donate-pay-store.mjs";
import { DonateOrderAutoCloser } from "../server/donate-order-auto-close.mjs";
import { closeOrder, formatTimeExpire, jsapiPrepay, nativePrepay, queryOrder, rsaVerifySha256 } from "../server/wxpay-v3.mjs";
import { PublicApiService } from "../server/public-api-service.mjs";
import { createPublicApiHandler } from "../server/public-api-router.mjs";
import { PublicApiError } from "../server/public-api-errors.mjs";

const MINUTE = 60_000;
/** 固定"现在"：2026-12-03T12:00:00Z（北京时间 20:00）。所有时间判断都走注入的 now()，不依赖真实时钟。 */
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const ZERO = Object.freeze({ closed: 0, failed: 0, review: 0, skipped: 0 });

const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" });
const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" });
const merchantConfig = (extra = {}) => ({ mchid: "1900000109", appid: "wx1234567890abcdef", serialNo: "SERIAL", privateKey: privateKeyPem, apiV3Key: "k".repeat(32), publicKey: publicKeyPem, ...extra });

/** 等待一轮里由微任务驱动的异步处理落定。 */
async function settle() {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openOrders(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-autoclose-"));
  const orders = new DonateOrderStore({ dbPath: path.join(dir, "o.sqlite") });
  t.after(() => { orders.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return orders;
}

/** 内存版 JSON 存储：替代依赖目录 fsync 的 AtomicJsonStore（Windows 上该落盘路径不可用），DonatePayStore 的读写逻辑保持真实。 */
function memoryJsonStore(initial = undefined) {
  let document = initial;
  const read = () => {
    if (document === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return structuredClone(document);
  };
  return {
    readSync: read,
    update: async (_filePath, updater, { initialize } = {}) => {
      let current;
      try { current = read(); } catch (error) {
        if (initialize === undefined) throw error;
        current = structuredClone(initialize);
      }
      const next = await updater(structuredClone(current));
      document = structuredClone(next);
      return structuredClone(next);
    },
    get document() { return structuredClone(document); },
  };
}

/**
 * 自动关单夹具：真实 SQLite 订单表 + 微信接口桩（默认"查单=未支付、关单=204"，用例可改写 wxpay.respond）。
 * 全程不访问真实微信；时间由 clock.now 控制。
 */
function closerFixture(t, { ready = true, clock = { now: NOW }, orderTimeoutMinutes = 30, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-autoclose-"));
  const orders = new DonateOrderStore({ dbPath: path.join(dir, "o.sqlite") });
  const calls = [];
  const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const wxpay = {
    calls,
    json,
    respond: null,
    methods: () => calls.map((call) => call.method),
    noContent: () => ({ ok: true, status: 204, text: async () => "" }),
    notPaid: () => json(200, { trade_state: "NOTPAY" }),
    fetchImpl: async (url, options = {}) => {
      const call = { url, method: options.method, body: typeof options.body === "string" ? options.body : undefined, authorization: options.headers.Authorization, signal: options.signal };
      calls.push(call);
      return (wxpay.respond || (({ method }) => (method === "GET" ? wxpay.notPaid() : wxpay.noContent())))(call);
    },
  };
  const logs = [];
  const closer = new DonateOrderAutoCloser({
    orderStore: orders,
    payStore: { ready: () => ready, config: () => merchantConfig({ orderTimeoutMinutes }) },
    fetchImpl: wxpay.fetchImpl,
    now: () => clock.now,
    log: { log: (line) => logs.push(["log", line]), error: (line) => logs.push(["error", line]) },
    ...options,
  });
  t.after(() => { orders.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { orders, wxpay, logs, closer, calls, clock };
}

/** 下单 31 分钟前、1 分钟前到期的订单。 */
function expiredOrder(orders, outTradeNo, extra = {}) {
  return orders.create({ outTradeNo, userId: 0, amountTotal: 500, source: "native", now: NOW - 31 * MINUTE, expireAt: NOW - MINUTE, ...extra });
}

function serviceDeps(orders, payStore, extra = {}) {
  return {
    readManifest: () => ({ resourceRoot: "https://resources.nkustudy.top/resources/", courses: [] }),
    readReviews: () => ({ version: 1, rules: {}, reviews: [] }),
    readHome: () => ({}),
    reviewSubmissionService: { assertAttempt() {}, async submit() { return { pending: true }; } },
    donatePayStore: payStore,
    donateOrderStore: orders,
    notifyBase: "https://nkustudy.top",
    ...extra,
  };
}

// ---------- 配置 ----------

test("未付订单超时配置：默认 30 分钟，5 分钟–24 小时以内有效，非法或越界回落默认", () => {
  assert.equal(DEFAULT_ORDER_TIMEOUT_MINUTES, 30);
  assert.equal(normalizeOrderTimeoutMinutes(undefined), 30, "未配置用默认");
  for (const valid of [5, 30, 45, 1440, "60"]) assert.equal(normalizeOrderTimeoutMinutes(valid), Number(valid), `${valid} 分钟有效`);
  for (const invalid of [0, 4, 1441, -30, NaN, Infinity, null, "", "abc", {}, [], true]) {
    assert.equal(normalizeOrderTimeoutMinutes(invalid), 30, `非法值 ${String(invalid)} 回落默认`);
  }
  assert.equal(orderTimeoutMs(45), 45 * MINUTE);
  assert.equal(orderTimeoutMs(undefined), 30 * MINUTE, "旧调用方未传超时按默认计算");
});

test("DonatePayStore 读取：现有配置文件缺该字段时用默认，手改成非法值时在读取处回落", (t) => {
  const dir = tempDir(t, "nkustudy-autoclose-pay-");
  const file = path.join(dir, "donate-pay-settings.json");
  const existing = { version: 1, enabled: false, mchid: "", appid: "", serialNo: "", privateKey: "", apiV3Key: "", publicKey: "" };
  fs.writeFileSync(file, JSON.stringify(existing));
  const store = new DonatePayStore({ dataDir: dir });
  assert.equal(store.masked().orderTimeoutMinutes, 30, "上线前已保存的商户配置不需要迁移");
  assert.equal(store.config().orderTimeoutMinutes, 30);

  fs.writeFileSync(file, JSON.stringify({ ...existing, orderTimeoutMinutes: 120 }));
  assert.equal(store.masked().orderTimeoutMinutes, 120);
  assert.equal(store.config().orderTimeoutMinutes, 120);
  assert.equal(store.ready(), false, "超时配置不影响就绪判断");

  fs.writeFileSync(file, JSON.stringify({ ...existing, orderTimeoutMinutes: 2 }));
  assert.equal(store.masked().orderTimeoutMinutes, 30, "越界值回落默认");

  const missing = new DonatePayStore({ dataDir: tempDir(t, "nkustudy-autoclose-pay-empty-") });
  assert.equal(missing.masked().orderTimeoutMinutes, 30, "配置文件不存在时用默认");
});

test("DonatePayStore 保存：未传保持原值，合法值生效，非法值回落默认，不影响其他字段", async (t) => {
  const store = new DonatePayStore({ dataDir: tempDir(t, "nkustudy-autoclose-pay-update-") });
  const memory = memoryJsonStore();
  store.store = memory;

  let masked = await store.update({ mchid: "1900000109" });
  assert.equal(masked.orderTimeoutMinutes, 30, "首次保存未传超时 → 默认");
  assert.equal(memory.document.orderTimeoutMinutes, 30);

  masked = await store.update({ orderTimeoutMinutes: 45 });
  assert.equal(masked.orderTimeoutMinutes, 45);
  assert.equal(store.config().orderTimeoutMinutes, 45);

  // 旧版后台 / 其他调用方不传该字段：不能把已配置的值悄悄改回默认
  await store.update({ enabled: false });
  assert.equal(memory.document.orderTimeoutMinutes, 45, "未传保持原值");
  assert.equal(memory.document.mchid, "1900000109", "其他字段不受影响");

  for (const invalid of [0, 4, 1441, NaN, "abc", null, ""]) {
    masked = await store.update({ orderTimeoutMinutes: invalid });
    assert.equal(masked.orderTimeoutMinutes, 30, `非法值 ${String(invalid)} 回落默认`);
    assert.equal(memory.document.orderTimeoutMinutes, 30);
  }
  assert.equal((await store.update({ orderTimeoutMinutes: 5 })).orderTimeoutMinutes, 5);
  assert.equal((await store.update({ orderTimeoutMinutes: 1440 })).orderTimeoutMinutes, 1440);
});

// ---------- 微信 APIv3 客户端 ----------

test("wxpay-v3 time_expire：RFC3339 北京时间，毫秒截断，非法输入返回空串", () => {
  assert.equal(formatTimeExpire(Date.UTC(2026, 11, 3, 2, 34, 56)), "2026-12-03T10:34:56+08:00");
  assert.equal(formatTimeExpire(Date.UTC(2026, 11, 3, 18, 0, 0, 789)), "2026-12-04T02:00:00+08:00", "跨日且截断毫秒");
  assert.equal(formatTimeExpire(NaN), "");
  assert.equal(formatTimeExpire(undefined), "");
});

test("wxpay-v3 下单可选携带 time_expire；未传或格式不符时不带该字段", async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(JSON.parse(options.body));
    return { ok: true, text: async () => JSON.stringify(url.endsWith("/jsapi") ? { prepay_id: "pp" } : { code_url: "weixin://wxpay/synthetic" }) };
  };
  const base = { config: merchantConfig(), description: "NKUStudy 捐助支持", outTradeNo: "DON1", amountTotal: 500, notifyUrl: "https://nkustudy.top/api/v1/donate/notify", fetchImpl };
  await jsapiPrepay({ ...base, appid: "wx1234567890abcdef", openid: "openid-x", timeExpire: "2026-12-03T20:30:00+08:00" });
  await nativePrepay({ ...base, timeExpire: "2026-12-03T20:30:00+08:00" });
  assert.deepEqual(seen.map((body) => body.time_expire), ["2026-12-03T20:30:00+08:00", "2026-12-03T20:30:00+08:00"]);

  await nativePrepay({ ...base });
  await nativePrepay({ ...base, timeExpire: "2026/12/03 20:30" });
  assert.deepEqual(seen.slice(2).map((body) => "time_expire" in body), [false, false], "格式不符时宁可不传，也不让整笔下单被微信拒绝");
});

test("wxpay-v3 查单 / 关单：请求形状、签名可验、204 与错误对象，网络异常原样抛出", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1
      ? { ok: true, status: 200, text: async () => JSON.stringify({ out_trade_no: "DON1", trade_state: "NOTPAY" }) }
      : { ok: true, status: 204, text: async () => "" };
  };
  const config = merchantConfig();
  assert.deepEqual(await queryOrder({ config, outTradeNo: "DON1", fetchImpl }), { out_trade_no: "DON1", trade_state: "NOTPAY" });
  assert.equal(await closeOrder({ config, outTradeNo: "DON1", fetchImpl }), true, "关单成功为 204 无正文");

  const [query, close] = calls;
  assert.equal(query.url, "https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/DON1?mchid=1900000109");
  assert.equal(query.options.method, "GET");
  assert.equal(query.options.body, undefined, "GET 不带请求体");
  assert.equal(close.url, "https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/DON1/close");
  assert.equal(close.options.method, "POST");
  assert.deepEqual(JSON.parse(close.options.body), { mchid: "1900000109" });

  const verified = ({ url, options }) => {
    const match = options.headers.Authorization.match(/^WECHATPAY2-SHA256-RSA2048 mchid="1900000109",nonce_str="([0-9a-f]+)",signature="([A-Za-z0-9+/=]+)",timestamp="(\d+)",serial_no="SERIAL"$/);
    assert.ok(match, "Authorization 头格式正确");
    const target = new URL(url);
    return rsaVerifySha256(publicKeyPem, `${options.method}\n${target.pathname}${target.search}\n${match[3]}\n${match[1]}\n${options.body || ""}\n`, match[2]);
  };
  assert.equal(verified(query), true, "查单签名覆盖方法、路径与查询串");
  assert.equal(verified(close), true, "关单签名覆盖请求体");

  const limited = async () => ({ ok: false, status: 429, text: async () => JSON.stringify({ code: "FREQUENCY_LIMITED", message: "请求过频" }) });
  await assert.rejects(
    () => queryOrder({ config, outTradeNo: "DON1", fetchImpl: limited }),
    (error) => error.status === 429 && error.code === "FREQUENCY_LIMITED" && error.detail === "请求过频" && error.message === "WXPAY_QUERY_FAILED:429:FREQUENCY_LIMITED",
  );
  await assert.rejects(() => closeOrder({ config, outTradeNo: "DON1", fetchImpl: limited }), /WXPAY_CLOSE_FAILED:429:FREQUENCY_LIMITED/);
  const network = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(() => queryOrder({ config, outTradeNo: "DON1", fetchImpl: network }), /fetch failed/);
  await assert.rejects(() => closeOrder({ config, outTradeNo: "DON1", fetchImpl: network }), /fetch failed/);
});

// ---------- 订单表 ----------

test("DonateOrderStore 旧表自动补齐 expire_at / closed_at / close_reason，原有付款事实不变，重复启动不报错", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nkustudy-autoclose-legacy-"));
  // Windows 上数据库未关闭时目录无法删除：清理时先关库再删目录
  let store = null;
  t.after(() => { store?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const dbPath = path.join(dir, "o.sqlite");
  const legacy = new Database(dbPath);
  try {
    legacy.exec("CREATE TABLE donate_orders (out_trade_no TEXT PRIMARY KEY,user_id INTEGER NOT NULL,amount_total INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',transaction_id TEXT,created_at INTEGER NOT NULL,paid_at INTEGER)");
    legacy.exec("INSERT INTO donate_orders VALUES ('LEGACY-PAID',7,500,'paid','legacy-transaction',10,20)");
    legacy.exec("INSERT INTO donate_orders VALUES ('LEGACY-PENDING',7,300,'pending',NULL,15,NULL)");
  } finally {
    legacy.close();
  }

  store = new DonateOrderStore({ dbPath });
  const paid = store.get("LEGACY-PAID");
  assert.deepEqual([paid.status, paid.transaction_id, paid.paid_at, paid.amount_total], ["paid", "legacy-transaction", 20, 500]);
  assert.deepEqual([paid.expire_at, paid.closed_at, paid.close_reason], [null, null, ""]);
  const pending = store.get("LEGACY-PENDING");
  assert.deepEqual([pending.status, pending.expire_at, pending.closed_at, pending.close_reason], ["pending", null, null, ""]);
  store.close();

  store = new DonateOrderStore({ dbPath });
  assert.equal(store.get("LEGACY-PAID").status, "paid", "重复启动不重复加列、不报错");
  assert.deepEqual(store.listExpiredPending({ now: NOW, fallbackTimeoutMs: 30 * MINUTE }).map((row) => row.out_trade_no), ["LEGACY-PENDING"]);
});

test("DonateOrderStore 下单记录 expire_at；超时扫描只取待支付且已到期的订单，旧订单按创建时间 + 回退超时推算", (t) => {
  const orders = openOrders(t);
  orders.create({ outTradeNo: "EXPIRED", userId: 0, amountTotal: 100, now: NOW - 31 * MINUTE, expireAt: NOW - MINUTE });
  orders.create({ outTradeNo: "DUE-NOW", userId: 0, amountTotal: 100, now: NOW - 30 * MINUTE, expireAt: NOW });
  orders.create({ outTradeNo: "FRESH", userId: 0, amountTotal: 100, now: NOW - 5 * MINUTE, expireAt: NOW + 25 * MINUTE });
  // 下单更早，但当时配置的超时更长：按订单自己的失效时间判断，不按创建时间一刀切
  orders.create({ outTradeNo: "OLDER-BUT-LONGER", userId: 0, amountTotal: 100, now: NOW - 50 * MINUTE, expireAt: NOW + 10 * MINUTE });
  orders.create({ outTradeNo: "LEGACY-OLD", userId: 0, amountTotal: 100, now: NOW - 3 * 24 * 60 * MINUTE });
  orders.create({ outTradeNo: "LEGACY-RECENT", userId: 0, amountTotal: 100, now: NOW - 10 * MINUTE });
  orders.create({ outTradeNo: "PAID", userId: 0, amountTotal: 100, now: NOW - 60 * MINUTE, expireAt: NOW - 30 * MINUTE });
  orders.markPaid({ outTradeNo: "PAID", amountTotal: 100, transactionId: "t-paid" });
  orders.create({ outTradeNo: "CLOSED", userId: 0, amountTotal: 100, now: NOW - 60 * MINUTE, expireAt: NOW - 30 * MINUTE });
  orders.markClosed({ outTradeNo: "CLOSED" });

  assert.equal(orders.get("EXPIRED").expire_at, NOW - MINUTE);
  assert.throws(() => orders.listExpiredPending({ now: NOW }), TypeError, "回退超时必须显式传入，默认值不能悄悄把旧订单判成超时");

  const keys = (options) => orders.listExpiredPending({ now: NOW, fallbackTimeoutMs: 30 * MINUTE, ...options }).map((row) => row.out_trade_no);
  assert.deepEqual(keys({}), ["LEGACY-OLD", "EXPIRED", "DUE-NOW"], "最早创建的在前；已支付 / 已关闭 / 未到期不参与；到期瞬间即算超时");
  assert.deepEqual(keys({ limit: 2 }), ["LEGACY-OLD", "EXPIRED"], "单轮批量有上限");
  assert.deepEqual(keys({ fallbackTimeoutMs: 5 * MINUTE }), ["LEGACY-OLD", "EXPIRED", "DUE-NOW", "LEGACY-RECENT"], "旧订单按当前超时推算");
  assert.deepEqual(orders.listExpiredPending({ now: NOW - 32 * MINUTE, fallbackTimeoutMs: 30 * MINUTE }).map((row) => row.out_trade_no), ["LEGACY-OLD"], "时钟未到时不扫描");
});

test("DonateOrderStore markClosed 幂等且不改写已支付订单；closed 订单收到真实付款仍可入账", (t) => {
  const orders = openOrders(t);
  orders.create({ outTradeNo: "A", userId: 0, amountTotal: 500, nickname: "小紫", remark: "加油", source: "native", now: NOW - MINUTE });
  assert.equal(orders.markClosed({ outTradeNo: "MISSING", now: NOW }), false, "订单不存在");
  const closed = orders.markClosed({ outTradeNo: "A", now: NOW });
  assert.equal(closed, true);
  const row = orders.get("A");
  assert.deepEqual([row.status, row.closed_at, row.close_reason], ["closed", NOW, "timeout"]);
  assert.deepEqual([row.nickname, row.remark, row.source, row.amount_total], ["小紫", "加油", "native", 500], "关单只改状态与关闭信息");
  assert.equal(orders.markClosed({ outTradeNo: "A", now: NOW + MINUTE }), true, "重复关单幂等");
  assert.equal(orders.get("A").closed_at, NOW, "重复关单不改写首次关闭时间");
  assert.equal(orders.summary().closed_count, 1);
  assert.equal(orders.summary().pending_count, 0);

  // 自动关单只在微信确认未支付后执行；若此后仍收到验签通过的成功回调，说明用户确实付了款，必须如实入账
  assert.equal(orders.markPaid({ outTradeNo: "A", amountTotal: 999, transactionId: "t-bad" }), false, "金额不符仍拒绝");
  assert.equal(orders.get("A").status, "closed");
  assert.equal(orders.markPaid({ outTradeNo: "A", amountTotal: 500, transactionId: "t-late", now: NOW + MINUTE }), true);
  assert.deepEqual([orders.get("A").status, orders.get("A").transaction_id, orders.get("A").paid_at], ["paid", "t-late", NOW + MINUTE]);
  assert.equal(orders.summary().paid_total_fen, 500);
  assert.equal(orders.summary().closed_count, 0);
  assert.equal(orders.markClosed({ outTradeNo: "A" }), false, "已支付订单不会被关单改写");
  assert.equal(orders.get("A").status, "paid");
});

// ---------- 下单与查询接口 ----------

test("下单时向微信传 time_expire，并在本地记录同一失效时间（默认 30 分钟，可按商户配置调整）", async (t) => {
  const orders = openOrders(t);
  const makeService = (orderTimeoutMinutes) => {
    const bodies = [];
    const service = new PublicApiService(serviceDeps(orders, { ready: () => true, config: () => merchantConfig(orderTimeoutMinutes === undefined ? {} : { orderTimeoutMinutes }) }, {
      mpAuthService: { getOpenid: () => "openid-x" },
      wxpayFetch: async (url, options) => {
        bodies.push(JSON.parse(options.body));
        return { ok: true, text: async () => JSON.stringify(url.endsWith("/jsapi") ? { prepay_id: "pp-1" } : { code_url: "weixin://wxpay/bizpayurl?pr=synthetic" }) };
      },
    }));
    return { bodies, service };
  };
  const assertAligned = (row, body, minutes) => {
    assert.match(body.time_expire, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/, "微信要求 RFC3339 带时区");
    assert.equal(row.expire_at - row.created_at, minutes * MINUTE, "本地失效时间 = 创建时间 + 超时");
    const skew = row.expire_at - Date.parse(body.time_expire);
    assert.ok(skew >= 0 && skew < 1000, `time_expire 与本地 expire_at 是同一时刻（仅秒级截断，偏差 ${skew}ms）`);
    assert.equal(row.status, "pending");
  };

  const native = makeService(undefined);
  const nativeResult = await native.service.createDonateOrderNative({ amount: 15 });
  assertAligned(orders.get(nativeResult.out_trade_no), native.bodies[0], 30);

  const mini = makeService(45);
  await mini.service.createDonateOrder({ id: 7 }, 5);
  const miniRow = orders.listRecent(1)[0];
  assert.equal(miniRow.source, "jsapi");
  assertAligned(miniRow, mini.bodies[0], 45);
});

test("GET /api/v1/donate/order-status 对已关闭订单返回 status=closed（服务层与路由层）", async (t) => {
  const orders = openOrders(t);
  orders.create({ outTradeNo: "DON-CLOSED", userId: 0, amountTotal: 1500, now: NOW - 31 * MINUTE, expireAt: NOW - MINUTE });
  orders.create({ outTradeNo: "DON-PENDING", userId: 0, amountTotal: 500, now: NOW - MINUTE, expireAt: NOW + 29 * MINUTE });
  orders.markClosed({ outTradeNo: "DON-CLOSED", now: NOW });
  const service = new PublicApiService(serviceDeps(orders, { ready: () => false, config: () => merchantConfig() }));
  assert.deepEqual(service.donateOrderStatus("DON-CLOSED"), { status: "closed", amount: 15 });
  assert.deepEqual(service.donateOrderStatus("DON-PENDING"), { status: "pending", amount: 5 });
  assert.throws(() => service.donateOrderStatus("NOPE"), (error) => error instanceof PublicApiError && error.code === "DONATE_ORDER_NOT_FOUND");

  const handler = createPublicApiHandler({
    service,
    mpAuthService: { verifyToken: () => null, requireUser: () => { throw new PublicApiError(401, "未登录或会话已过期。", "AUTH_REQUIRED"); } },
    readBody: async () => ({}),
    clientIp: () => "actor",
  });
  const respond = async (query) => {
    const res = { headers: {}, writableEnded: false, destroyed: false, status: 0, body: "" };
    res.writeHead = (status) => { res.status = status; };
    res.end = (body) => { res.body = body; res.writableEnded = true; };
    await handler({ method: "GET", headers: {} }, res, new URL(`/api/v1/donate/order-status?${query}`, "https://x.top"));
    return res;
  };
  const closed = await respond("out_trade_no=DON-CLOSED");
  assert.equal(closed.status, 200);
  assert.deepEqual(JSON.parse(closed.body), { code: 0, data: { status: "closed", amount: 15 } });
  const missing = await respond("out_trade_no=NOPE");
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.body).code, "DONATE_ORDER_NOT_FOUND");
});

// ---------- 自动关单 ----------

test("超时订单被关单并标记为 closed；未超时订单不动；请求为先查单后关单", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-EXPIRED", { userId: 7, nickname: "小紫", remark: "加油" });
  f.orders.create({ outTradeNo: "DON-FRESH", userId: 0, amountTotal: 100, now: NOW - 10 * MINUTE, expireAt: NOW + 20 * MINUTE });
  expiredOrder(f.orders, "DON-DUE-NOW", { now: NOW - 30 * MINUTE, expireAt: NOW });

  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 2 });

  const closed = f.orders.get("DON-EXPIRED");
  assert.deepEqual([closed.status, closed.closed_at, closed.close_reason], ["closed", NOW, "timeout"]);
  assert.deepEqual([closed.nickname, closed.remark, closed.user_id], ["小紫", "加油", 7], "关单不改写订单其他字段");
  assert.deepEqual([f.orders.get("DON-DUE-NOW").status, f.orders.get("DON-DUE-NOW").closed_at], ["closed", NOW], "到期瞬间即算超时");
  assert.equal(f.orders.get("DON-FRESH").status, "pending");
  assert.equal(f.orders.get("DON-FRESH").closed_at, null);

  assert.deepEqual(f.wxpay.methods(), ["GET", "POST", "GET", "POST"], "每个订单先查单、确认未支付后再关单");
  const [query] = f.calls;
  assert.equal(query.url, "https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/DON-EXPIRED?mchid=1900000109");
  assert.equal(f.calls[1].url, "https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/DON-EXPIRED/close");
  assert.deepEqual(JSON.parse(f.calls[1].body), { mchid: "1900000109" });
  assert.match(query.authorization, /^WECHATPAY2-SHA256-RSA2048 mchid="1900000109"/);
  assert.ok(f.calls.every((call) => call.signal instanceof AbortSignal), "每个请求都带超时中止信号");
  assert.deepEqual(f.logs, [["log", "[donate] auto-close: closed=2 failed=0 needsReview=0"]], "正常关单只输出一行汇总");

  // 已关闭订单不再出现在扫描结果里，也不会再向微信发任何请求
  assert.deepEqual(await f.closer.runOnce(), ZERO);
  assert.equal(f.calls.length, 4, "已关闭订单不再重复请求");
  assert.equal(f.logs.length, 1, "无事可做时不输出日志");
});

test("关单接口失败：本轮跳过、订单保持待支付，下一轮重试成功", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-RETRY");
  let closeAttempts = 0;
  f.wxpay.respond = (call) => (call.method === "GET"
    ? f.wxpay.notPaid()
    : (closeAttempts += 1) === 1 ? f.wxpay.json(500, { code: "SYSTEM_ERROR", message: "系统错误" }) : f.wxpay.noContent());

  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, failed: 1 });
  assert.equal(f.orders.get("DON-RETRY").status, "pending");
  assert.equal(f.orders.get("DON-RETRY").closed_at, null);
  assert.equal(closeAttempts, 1);
  assert.deepEqual(f.logs, [
    ["error", "[donate] auto-close DON-RETRY 关单未完成，本轮跳过、下一轮重试: WXPAY_CLOSE_FAILED:500:SYSTEM_ERROR 系统错误"],
    ["log", "[donate] auto-close: closed=0 failed=1 needsReview=0"],
  ]);

  f.clock.now = NOW + MINUTE;
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 1 });
  assert.equal(f.orders.get("DON-RETRY").status, "closed");
  assert.equal(f.orders.get("DON-RETRY").closed_at, NOW + MINUTE, "关闭时间取注入的时钟");
  assert.equal(closeAttempts, 2);
  assert.equal(f.logs.filter(([level]) => level === "error").length, 1, "同一订单同一错误不重复刷日志");
});

test("查单失败（网络异常 / 系统错误 / 限流 / 验签失败）时不盲目关单，留待下一轮", async (t) => {
  const f = closerFixture(t);
  const scenarios = [
    ["NETWORK", async () => { throw new TypeError("fetch failed"); }],
    ["SYSTEM", () => f.wxpay.json(500, { code: "SYSTEM_ERROR", message: "系统错误" })],
    ["LIMIT", () => f.wxpay.json(429, { code: "FREQUENCY_LIMITED", message: "请求过频" })],
    ["SIGN", () => f.wxpay.json(401, { code: "SIGN_ERROR", message: "签名错误" })],
    ["PARAM", () => f.wxpay.json(400, { code: "PARAM_ERROR", message: "参数错误" })],
  ];
  for (const [key] of scenarios) expiredOrder(f.orders, `DON-${key}`);
  f.wxpay.respond = (call) => scenarios.find(([key]) => call.url.includes(`DON-${key}`))[1](call);

  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, failed: 5 });
  assert.deepEqual(f.wxpay.methods(), ["GET", "GET", "GET", "GET", "GET"], "查单没有确认未支付之前绝不调用关单");
  for (const [key] of scenarios) assert.equal(f.orders.get(`DON-${key}`).status, "pending", key);

  f.wxpay.respond = null;
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 5 }, "微信恢复后下一轮全部关闭");
});

test("查单超时：本轮跳过且不关单，下一轮重试", async (t) => {
  const f = closerFixture(t, { requestTimeoutMs: 20 });
  expiredOrder(f.orders, "DON-SLOW");
  f.wxpay.respond = (call) => new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(new Error("fetch aborted"))));
  // AbortSignal.timeout 的定时器不会让事件循环保持存活（Node 22）：这里显式留一个被引用的定时器，等超时真正触发。
  // 生产进程常驻，不受影响；没有这一行，单独运行本用例时事件循环会先于超时结束。
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    assert.deepEqual(await f.closer.runOnce(), { ...ZERO, failed: 1 });
    assert.deepEqual(f.wxpay.methods(), ["GET"]);
    assert.equal(f.orders.get("DON-SLOW").status, "pending");

    f.wxpay.respond = null;
    assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 1 });
  } finally {
    clearTimeout(keepAlive);
  }
});

test("微信侧已关闭或订单不存在：按已关闭处理，结果幂等", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-WX-CLOSED");
  expiredOrder(f.orders, "DON-WX-MISSING");
  expiredOrder(f.orders, "DON-CLOSE-RACE");
  f.wxpay.respond = (call) => {
    if (call.url.includes("DON-WX-CLOSED")) return f.wxpay.json(200, { trade_state: "CLOSED" });
    if (call.url.includes("DON-WX-MISSING")) return f.wxpay.json(404, { code: "RESOURCE_NOT_EXISTS", message: "订单不存在" });
    // 查单时仍未支付，关单瞬间微信已先行关闭
    return call.method === "GET" ? f.wxpay.notPaid() : f.wxpay.json(400, { code: "ORDER_CLOSED", message: "订单已关闭" });
  };

  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 3 });
  for (const key of ["DON-WX-CLOSED", "DON-WX-MISSING", "DON-CLOSE-RACE"]) {
    assert.deepEqual([f.orders.get(key).status, f.orders.get(key).close_reason], ["closed", "timeout"], key);
  }
  assert.deepEqual(f.calls.filter((call) => call.url.includes("DON-WX-CLOSED")).map((call) => call.method), ["GET"], "微信侧已关闭时不再多调一次关单");
  assert.deepEqual(f.calls.filter((call) => call.url.includes("DON-WX-MISSING")).map((call) => call.method), ["GET"]);
  assert.deepEqual(f.logs, [["log", "[donate] auto-close: closed=3 failed=0 needsReview=0"]], "预期内的幂等结果不算失败");
});

test("关单时微信报已支付：不标记关闭，留给支付回调入账", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-PAID-RACE");
  f.wxpay.respond = (call) => (call.method === "GET" ? f.wxpay.notPaid() : f.wxpay.json(400, { code: "ORDER_PAID", message: "订单已支付" }));
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, failed: 1 });
  assert.equal(f.orders.get("DON-PAID-RACE").status, "pending", "宁可保持待支付等回调，也不能把已付款订单标成已关闭");

  // 用户确实付了款：回调照常入账
  f.orders.markPaid({ outTradeNo: "DON-PAID-RACE", amountTotal: 500, transactionId: "t-1", now: NOW + 1000 });
  assert.deepEqual(await f.closer.runOnce(), ZERO);
  assert.equal(f.calls.length, 2, "已支付订单不再进入扫描");
  assert.equal(f.orders.get("DON-PAID-RACE").status, "paid");
});

test("微信错误文案明确表示已付款时，即使状态码或“不存在”类文案看似可关闭，也不按已关闭处理", async (t) => {
  const f = closerFixture(t);
  // 复合文案"订单不存在或已完成支付"：宁可当成失败重试（下一轮查单会看到 SUCCESS 并转人工核对），也不关单
  expiredOrder(f.orders, "DON-AMBIGUOUS-QUERY");
  expiredOrder(f.orders, "DON-AMBIGUOUS-CLOSE");
  f.wxpay.respond = (call) => {
    if (call.url.includes("DON-AMBIGUOUS-QUERY")) return f.wxpay.json(404, { code: "RESOURCE_NOT_EXISTS", message: "订单不存在或已完成支付" });
    return call.method === "GET" ? f.wxpay.notPaid() : f.wxpay.json(400, { code: "ORDER_CLOSED", message: "该订单已支付，不能关闭" });
  };
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, failed: 2 });
  assert.equal(f.orders.get("DON-AMBIGUOUS-QUERY").status, "pending");
  assert.equal(f.orders.get("DON-AMBIGUOUS-CLOSE").status, "pending");

  // 下一轮查单返回 SUCCESS：转入人工核对，而不是关单
  f.wxpay.respond = () => f.wxpay.json(200, { trade_state: "SUCCESS" });
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, review: 2 });
  assert.deepEqual(f.wxpay.methods().slice(-2), ["GET", "GET"]);
});

test("微信侧已支付 / 已退款而本地仍待支付：不关单、告警一次并持续提醒人工核对", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-SUCCESS");
  expiredOrder(f.orders, "DON-REFUND");
  f.wxpay.respond = (call) => f.wxpay.json(200, { trade_state: call.url.includes("DON-SUCCESS") ? "SUCCESS" : "REFUND" });

  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, review: 2 });
  assert.deepEqual(f.wxpay.methods(), ["GET", "GET"], "已付款订单绝不调用关单");
  assert.equal(f.orders.get("DON-SUCCESS").status, "pending");
  assert.equal(f.orders.get("DON-REFUND").status, "pending");
  const warnings = f.logs.filter(([level]) => level === "error").map(([, line]) => line).sort();
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /DON-REFUND 微信侧状态为 REFUND（已退款，曾经支付成功），本地仍待支付：已跳过自动关单，请人工核对是否需补记入账/);
  assert.match(warnings[1], /DON-SUCCESS 微信侧状态为 SUCCESS（已支付）/);
  assert.equal(f.logs.at(-1)[1], "[donate] auto-close: closed=0 failed=0 needsReview=2");

  // 下一轮继续查单（状态可能变化、不能凭一次结果就关单），但同一条告警不重复打印
  f.clock.now = NOW + MINUTE;
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, review: 2 });
  assert.equal(f.calls.length, 4);
  assert.equal(f.logs.filter(([level]) => level === "error").length, 2, "同一订单同一状态只告警一次");
});

test("单个订单处理出错不影响其他订单；互斥钩子在成功与失败时都会释放", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-BROKEN");
  expiredOrder(f.orders, "DON-OK-1");
  expiredOrder(f.orders, "DON-OK-2");
  f.wxpay.respond = (call) => {
    if (call.url.includes("DON-BROKEN")) throw new TypeError("fetch failed");
    return call.method === "GET" ? f.wxpay.notPaid() : f.wxpay.noContent();
  };
  let entered = 0;
  let left = 0;
  const gated = new DonateOrderAutoCloser({
    orderStore: f.orders,
    payStore: { ready: () => true, config: () => merchantConfig() },
    fetchImpl: f.wxpay.fetchImpl,
    now: () => NOW,
    enterExclusive: () => { entered += 1; return () => { left += 1; }; },
    log: { log() {}, error() {} },
  });
  assert.deepEqual(await gated.runOnce(), { ...ZERO, closed: 2, failed: 1 });
  assert.equal(f.orders.get("DON-BROKEN").status, "pending");
  assert.equal(f.orders.get("DON-OK-1").status, "closed");
  assert.equal(f.orders.get("DON-OK-2").status, "closed");
  assert.deepEqual([entered, left], [3, 3]);
});

test("处理期间支付回调抢先入账：订单保持 paid，不会被关闭覆盖", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-CALLBACK");
  f.wxpay.respond = (call) => {
    if (call.method === "GET") f.orders.markPaid({ outTradeNo: "DON-CALLBACK", amountTotal: 500, transactionId: "t-callback", now: NOW });
    return call.method === "GET" ? f.wxpay.notPaid() : f.wxpay.noContent();
  };
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, skipped: 1 });
  const row = f.orders.get("DON-CALLBACK");
  assert.deepEqual([row.status, row.transaction_id, row.closed_at], ["paid", "t-callback", null]);
  assert.deepEqual(f.logs, []);
});

test("未配置商户（本地 / 测试环境）：不发请求、不写日志、不抛出", async (t) => {
  const f = closerFixture(t, { ready: false });
  expiredOrder(f.orders, "DON-UNCONFIGURED");
  assert.deepEqual(await f.closer.runOnce(), ZERO);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.logs, []);

  const bare = new DonateOrderAutoCloser({ orderStore: f.orders, payStore: { config: () => merchantConfig() }, log: { log: assert.fail, error: assert.fail } });
  assert.deepEqual(await bare.runOnce(), ZERO, "缺少就绪判断的支付配置同样按未就绪处理");
  assert.equal(f.orders.get("DON-UNCONFIGURED").status, "pending");
});

test("互斥钩子拒绝（备份中 / 退出中）时本轮直接跳过", async (t) => {
  const f = closerFixture(t, { enterExclusive: () => null });
  expiredOrder(f.orders, "DON-BUSY");
  assert.deepEqual(await f.closer.runOnce(), ZERO);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.logs, []);

  const midRound = closerFixture(t, { enterExclusive: (() => { let allowed = 0; return () => (allowed += 1) === 1 ? () => {} : null; })() });
  expiredOrder(midRound.orders, "DON-A");
  expiredOrder(midRound.orders, "DON-B");
  assert.deepEqual(await midRound.closer.runOnce(), { ...ZERO, closed: 1 });
  assert.equal(midRound.orders.get("DON-B").status, "pending", "备份开始后剩下的订单留到下一轮");
});

test("同一时刻只跑一轮：并发触发复用在途 Promise，不重复请求微信", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-CONCURRENT");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  f.wxpay.respond = async () => { await gate; return f.wxpay.notPaid(); };
  const first = f.closer.runOnce();
  const second = f.closer.runOnce();
  assert.equal(first, second, "重复触发拿到同一个在途 Promise");
  await settle();
  assert.equal(f.calls.length, 1);
  release();
  assert.deepEqual(await first, { ...ZERO, closed: 1 });
  assert.equal(f.wxpay.methods().join(","), "GET,POST");
});

test("历史挂单（上线前创建、没有 expire_at）在首轮按创建时间 + 默认超时判定并全部关闭", async (t) => {
  const f = closerFixture(t);
  for (let index = 1; index <= 14; index += 1) {
    f.orders.create({ outTradeNo: `DON-HISTORY-${index}`, userId: index % 3, amountTotal: 100 * index, source: index % 2 ? "native" : "jsapi", now: NOW - (index * 24 * 60 + 60) * MINUTE });
  }
  f.orders.create({ outTradeNo: "DON-HISTORY-PAID", userId: 7, amountTotal: 500, now: NOW - 5 * 24 * 60 * MINUTE });
  f.orders.markPaid({ outTradeNo: "DON-HISTORY-PAID", amountTotal: 500, transactionId: "t-history" });
  assert.equal(f.orders.summary().pending_count, 14);

  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 14 });
  assert.equal(f.orders.summary().pending_count, 0);
  assert.equal(f.orders.summary().closed_count, 14);
  assert.equal(f.orders.get("DON-HISTORY-PAID").status, "paid", "已支付的历史订单不受影响");
  assert.equal(f.wxpay.methods().join(","), Array(14).fill("GET,POST").join(","), "每笔历史挂单都是先查单再关单");
  assert.equal(f.orders.listRecent(200).filter((row) => row.status === "closed").every((row) => row.close_reason === "timeout" && row.closed_at === NOW), true);
  assert.deepEqual(f.logs, [["log", "[donate] auto-close: closed=14 failed=0 needsReview=0"]]);
});

test("单轮处理数量有上限，剩余订单留到下一轮", async (t) => {
  const f = closerFixture(t, { batchSize: 2 });
  for (const key of ["DON-B1", "DON-B2", "DON-B3"]) expiredOrder(f.orders, key, { now: NOW - Number(key.at(-1)) * 60 * MINUTE - 31 * MINUTE });
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 2 });
  assert.deepEqual(f.orders.listRecent(10).filter((row) => row.status === "pending").map((row) => row.out_trade_no), ["DON-B1"], "最新的订单排到最后");
  assert.deepEqual(await f.closer.runOnce(), { ...ZERO, closed: 1 });
});

test("start() 先延迟再首跑，之后按间隔执行；stop() 之后不再触发", async (t) => {
  // 默认节奏：启动 15 秒后首跑、每 60 秒一轮
  const defaults = new DonateOrderAutoCloser({ orderStore: { listExpiredPending: assert.fail }, payStore: {}, log: { log() {}, error() {} } });
  assert.deepEqual([defaults.initialDelayMs, defaults.intervalMs, defaults.batchSize, defaults.requestTimeoutMs], [15_000, 60_000, 100, 10_000]);

  // 用真实定时器把节奏缩短，并轮询等待条件成立，不依赖事件循环的快慢
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, "等待定时扫描超时");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const f = closerFixture(t, { initialDelayMs: 60, intervalMs: 120 });
  const runs = [];
  const runOnce = f.closer.runOnce.bind(f.closer);
  f.closer.runOnce = () => { runs.push(f.clock.now); return runOnce(); };
  f.closer.start();
  assert.equal(runs.length, 0, "启动时不立即执行，而是先延迟一段时间");
  await waitFor(() => runs.length >= 1);
  assert.equal(runs[0], NOW, "延迟期满后首跑");
  expiredOrder(f.orders, "DON-TIMER");
  await waitFor(() => runs.length >= 2);
  assert.equal(f.orders.get("DON-TIMER").status, "closed", "后续每一轮都会处理到期订单");

  f.closer.stop();
  const stoppedAt = runs.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(runs.length, stoppedAt, "stop() 之后不再触发");
});

test("start() 创建的两个定时器都已 unref（不阻止进程退出），stop() 立即清除", async (t) => {
  const f = closerFixture(t, { initialDelayMs: 30, intervalMs: 60_000 });
  let runs = 0;
  f.closer.runOnce = () => { runs += 1; return Promise.resolve(ZERO); };
  f.closer.start();
  // 真实定时器：hasRef() 如实反映 unref() 的效果
  assert.equal(f.closer.initialTimer.hasRef(), false, "首跑定时器已 unref");
  assert.equal(f.closer.intervalTimer.hasRef(), false, "周期定时器已 unref");
  f.closer.stop();
  assert.deepEqual([f.closer.initialTimer, f.closer.intervalTimer], [null, null]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(runs, 0, "stop() 之后即使延迟期满也不执行");
});

test("stop() 之后在途订单不再写库（停机时数据库可能已关闭）", async (t) => {
  const f = closerFixture(t);
  expiredOrder(f.orders, "DON-SHUTDOWN");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  f.wxpay.respond = async (call) => { await gate; return call.method === "GET" ? f.wxpay.notPaid() : f.wxpay.noContent(); };
  const round = f.closer.runOnce();
  await settle();
  f.closer.stop();
  release();
  assert.deepEqual(await round, { ...ZERO, skipped: 1 });
  assert.equal(f.orders.get("DON-SHUTDOWN").status, "pending");
  assert.deepEqual(await f.closer.runOnce(), ZERO, "停止后不再扫描");
  assert.equal(f.calls.length, 1, "停止后不再发起后续请求");
});

// ---------- 前端轮询 ----------

/** 提取 donate.astro 里真实的轮询函数，在最小化的假 DOM / 假定时器里执行。 */
function loadDonatePolling(fetchStub) {
  const source = fs.readFileSync(new URL("../src/pages/donate.astro", import.meta.url), "utf8");
  const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "捐助页脚本存在");
  const ast = ts.createSourceFile("donate.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const selected = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && ["pollStatus", "stopPolling"].includes(node.name?.text));
  assert.equal(selected.length, 2, "轮询函数存在");
  const js = ts.transpileModule(selected.map((node) => node.getText(ast)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const timers = new Map();
  let nextId = 1;
  const state = {
    qrWrap: { hidden: false },
    statusEl: { style: { color: "var(--muted)" }, textContent: "支付功能由微信支付提供，扫码前请确认金额" },
    loads: 0,
    polls: 0,
  };
  const context = vm.createContext({
    ...state,
    fetch: async () => { state.polls += 1; return fetchStub(); },
    loadRecords: () => { state.loads += 1; },
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearInterval: (id) => timers.delete(id),
  });
  vm.runInContext(`var pollTimer = null;\n${js}`, context);
  return {
    state,
    get active() { return timers.size; },
    get intervalMs() { return [...timers.values()][0]?.ms; },
    tick: () => { const timer = [...timers.values()][0]; assert.ok(timer, "轮询仍在进行"); return timer.fn(); },
    pollStatus: (outTradeNo) => context.pollStatus(outTradeNo),
  };
}

test("donate.astro 轮询：识别到 closed 后停止轮询并提示重新发起；pending 继续轮询；paid 保持原有成功提示", async () => {
  const responseFor = (status) => async () => ({ ok: true, json: async () => ({ code: 0, data: { status, amount: 5 } }) });

  const closed = loadDonatePolling(responseFor("closed"));
  closed.pollStatus("DON-CLOSED");
  assert.equal(closed.intervalMs, 2500, "沿用原有轮询间隔");
  await closed.tick();
  assert.equal(closed.active, 0, "停止轮询");
  assert.equal(closed.state.qrWrap.hidden, true, "失效的二维码被隐藏");
  assert.equal(closed.state.statusEl.textContent, "订单已超时关闭，请重新发起捐赠");
  assert.equal(closed.state.statusEl.style.color, "var(--muted)");
  assert.equal(closed.state.loads, 0, "未支付成功，不刷新捐赠记录");

  const pending = loadDonatePolling(responseFor("pending"));
  pending.pollStatus("DON-PENDING");
  await pending.tick();
  await pending.tick();
  assert.equal(pending.active, 1, "待支付时继续轮询");
  assert.equal(pending.state.statusEl.textContent, "支付功能由微信支付提供，扫码前请确认金额");
  assert.equal(pending.state.qrWrap.hidden, false);

  const paid = loadDonatePolling(responseFor("paid"));
  paid.pollStatus("DON-PAID");
  await paid.tick();
  assert.equal(paid.active, 0);
  assert.equal(paid.state.statusEl.textContent, "支付成功，感谢你对 NKUStudy 的支持！");
  assert.equal(paid.state.statusEl.style.color, "#16a34a");
  assert.equal(paid.state.loads, 1);
  assert.equal(paid.state.qrWrap.hidden, true);

  const failing = loadDonatePolling(async () => ({ ok: false, json: async () => ({ code: "INTERNAL_ERROR", message: "服务器暂时无法处理请求。" }) }));
  failing.pollStatus("DON-ERROR");
  await failing.tick();
  assert.equal(failing.active, 1, "状态查询出错时继续轮询等待恢复，不误判为已关闭");
});
