import { closeOrder, queryOrder } from "./wxpay-v3.mjs";
import { orderTimeoutMs } from "./donate-pay-store.mjs";

/** 微信侧已关闭（例如下单时的 time_expire 到期）：本地直接置 closed，不必再调关单。 */
const STATE_CLOSED = "CLOSED";
/** 可以调关单接口的微信侧状态：未支付；已撤销 / 支付失败是付款码场景下未成功付款的终态。 */
const CLOSABLE_STATES = new Set(["NOTPAY", "REVOKED", "PAYERROR"]);
/** 微信错误码 / 文案表明订单"本就该关"：已关闭或不存在。 */
const ALREADY_GONE_CODE = /CLOSED|NOT_EXIST|NOT_EXISTS|NOT_FOUND|RECORD_NOT/i;
const ALREADY_GONE_MESSAGE = /订单已关闭|订单不存在/;
/** 明确表示"已支付"的错误码 / 文案：这类结果绝不能当作已关闭，否则会丢账（文案优先于状态码与"不存在"类文案）。 */
const PAID_CODE = /PAID|SUCCESS/i;
const PAID_MESSAGE = /已支付|已完成支付|支付成功|已付款|付款成功/;

function isAlreadyGone(error) {
  const code = String(error?.code || "");
  const detail = String(error?.detail || "");
  if (PAID_CODE.test(code) || PAID_MESSAGE.test(detail)) return false;
  return error?.status === 404 || ALREADY_GONE_CODE.test(code) || ALREADY_GONE_MESSAGE.test(detail);
}

function describeError(error) {
  const message = String(error?.message || error);
  return error?.detail ? `${message} ${error.detail}` : message;
}

/**
 * 捐赠订单自动关单：扫描"待支付且已超时"的订单，先向微信查单确认未支付，再调关单接口，
 * 成功后本地置为 closed。只做单进程内的定时任务，不引入新的常驻服务。
 *
 * - 幂等：微信返回已关闭 / 不存在，或微信侧状态已是 CLOSED，都按已关闭处理；已 closed 的订单不再出现在扫描结果里。
 * - 安全：查单失败（网络、限流、系统错误）本轮跳过、下轮重试，绝不盲目关单；微信侧已支付则不关单，只告警。
 * - 隔离：单个订单的任何异常只影响该订单自身，不抛出、不打崩进程。
 * - 时钟：所有时间判断走注入的 now()；未配置商户时不发请求、不写日志。
 */
export class DonateOrderAutoCloser {
  constructor({ orderStore, payStore, fetchImpl = fetch, now = Date.now, intervalMs = 60_000, initialDelayMs = 15_000, requestTimeoutMs = 10_000, batchSize = 100, enterExclusive = null, log = console } = {}) {
    if (!orderStore || !payStore) throw new Error("DonateOrderAutoCloser dependencies are required.");
    this.orderStore = orderStore;
    this.payStore = payStore;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.intervalMs = intervalMs;
    this.initialDelayMs = initialDelayMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.batchSize = batchSize;
    // 可选的互斥钩子（备份快照门）：每处理一个订单前调用，返回释放函数；返回 null 表示本轮跳过
    this.enterExclusive = enterExclusive;
    this.log = log;
    this.stopped = false;
    this.inflight = null;
    this.initialTimer = null;
    this.intervalTimer = null;
    this.reported = new Set();
  }

  /** 启动定时扫描：先延迟 initialDelayMs 再首次执行，此后每 intervalMs 一轮；定时器不阻止进程退出。 */
  start() {
    if (this.initialTimer || this.intervalTimer) return;
    this.stopped = false;
    this.initialTimer = setTimeout(() => this.runOnce(), this.initialDelayMs);
    this.initialTimer.unref();
    this.intervalTimer = setInterval(() => this.runOnce(), this.intervalMs);
    this.intervalTimer.unref();
  }

  /** 停止扫描：清掉定时器；在途订单不再发起新请求，也不再写库（停机时数据库可能已关闭）。 */
  stop() {
    this.stopped = true;
    clearTimeout(this.initialTimer);
    clearInterval(this.intervalTimer);
    this.initialTimer = null;
    this.intervalTimer = null;
  }

  /** 立即执行一轮（同一时刻只跑一轮，重复调用复用在途 Promise）；永不 reject，返回本轮统计。 */
  runOnce() {
    if (this.inflight) return this.inflight;
    this.inflight = this.#round()
      .catch((error) => {
        this.log.error(`[donate] auto-close 本轮扫描失败，下一轮重试: ${describeError(error)}`);
        return { closed: 0, failed: 0, review: 0, skipped: 0 };
      })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async #round() {
    const stats = { closed: 0, failed: 0, review: 0, skipped: 0 };
    if (this.stopped) return stats;
    // 未配置商户（本地 / 测试环境）：不发请求、不写日志
    if (typeof this.payStore.ready !== "function" || !this.payStore.ready()) return stats;
    const config = this.payStore.config();
    const orders = this.orderStore.listExpiredPending({
      now: this.now(),
      // 自动关单上线前的旧订单没有 expire_at，按创建时间 + 当前超时推算
      fallbackTimeoutMs: orderTimeoutMs(config.orderTimeoutMinutes),
      limit: this.batchSize,
    });
    for (const order of orders) {
      if (this.stopped) break;
      const leave = this.enterExclusive ? this.enterExclusive() : () => {};
      if (typeof leave !== "function") break;
      try {
        stats[await this.#closeOne(order, config)] += 1;
      } catch (error) {
        stats.failed += 1;
        this.#errorOnce(order.out_trade_no, error);
      } finally {
        leave();
      }
    }
    if (stats.closed || stats.failed || stats.review) {
      this.log.log(`[donate] auto-close: closed=${stats.closed} failed=${stats.failed} needsReview=${stats.review}`);
    }
    return stats;
  }

  /** 返回 closed / skipped / review 之一；需要下一轮重试的情况抛出，由调用方计入 failed。 */
  async #closeOne(order, config) {
    const request = (operation) => operation({ config, outTradeNo: order.out_trade_no, fetchImpl: this.fetchImpl, signal: AbortSignal.timeout(this.requestTimeoutMs) });
    let trade;
    try {
      // 先查单确认微信侧确实未支付，再决定是否关单
      trade = await request(queryOrder);
    } catch (error) {
      if (isAlreadyGone(error)) return this.#markClosed(order);
      throw error;
    }
    const state = String(trade?.trade_state || "");
    if (state === STATE_CLOSED) return this.#markClosed(order);
    if (!CLOSABLE_STATES.has(state)) return this.#review(order, state);
    // stop() 之后不再发起新请求：订单在本地与微信侧都仍是未支付，留给下次启动处理
    if (this.stopped) return "skipped";
    try {
      await request(closeOrder);
    } catch (error) {
      // 关单时微信报已关闭 / 不存在：结果与本意一致，按已关闭处理
      if (isAlreadyGone(error)) return this.#markClosed(order);
      throw error;
    }
    return this.#markClosed(order);
  }

  #markClosed(order) {
    // stop() 之后数据库可能已关闭，不再写库；处理期间若被回调置为 paid，markClosed 返回 false 且不改写
    if (this.stopped) return "skipped";
    return this.orderStore.markClosed({ outTradeNo: order.out_trade_no, reason: "timeout", now: this.now() }) ? "closed" : "skipped";
  }

  #review(order, state) {
    const kind = state === "SUCCESS" ? "已支付" : state === "REFUND" ? "已退款，曾经支付成功" : "无法识别";
    this.#reportOnce(`${order.out_trade_no}|${state}`, `${order.out_trade_no} 微信侧状态为 ${state || "-"}（${kind}），本地仍待支付：已跳过自动关单，请人工核对是否需补记入账`);
    return "review";
  }

  #errorOnce(outTradeNo, error) {
    this.#reportOnce(`${outTradeNo}|${error?.message || error}`, `${outTradeNo} 关单未完成，本轮跳过、下一轮重试: ${describeError(error)}`);
  }

  /** 同一订单同一原因每个进程只打印一次，避免持续失败时逐轮刷日志。 */
  #reportOnce(key, message) {
    if (this.reported.has(key)) return;
    if (this.reported.size >= 1000) this.reported.clear();
    this.reported.add(key);
    this.log.error(`[donate] auto-close ${message}`);
  }
}
