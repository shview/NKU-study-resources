import { createSign, createVerify, createDecipheriv, randomBytes } from "node:crypto";

/**
 * 微信支付 APIv3 最小客户端：请求签名、JSAPI/Native 下单、查单、关单、小程序支付参数、回调验签与解密。
 * 密钥材料全部来自 DonatePayStore（服务器 0600 存储），绝不进入代码或日志。
 */

const API_BASE = "https://api.mch.weixin.qq.com";
const REQUEST_HEADERS = { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "nkustudy-donate" };
/** 微信 time_expire 要求 RFC3339（如 2018-06-08T10:34:56+08:00）；格式不符时不传，避免整笔下单被拒。 */
const TIME_EXPIRE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export function rsaSignSha256(privateKeyPem, message) {
  return createSign("RSA-SHA256").update(message, "utf8").sign(privateKeyPem, "base64");
}

export function rsaVerifySha256(publicKeyPem, message, signatureBase64) {
  try {
    return createVerify("RSA-SHA256").update(message, "utf8").verify(publicKeyPem, signatureBase64, "base64");
  } catch {
    return false;
  }
}

/** Authorization 头：规范串 = METHOD\nPATH?QUERY\nTIMESTAMP\nNONCE\nBODY\n */
export function buildAuthorization({ mchid, serialNo, privateKeyPem, method, pathWithQuery, timestamp, nonce, body = "" }) {
  const message = `${method}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = rsaSignSha256(privateKeyPem, message);
  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchid}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${serialNo}"`;
}

/** 未付订单失效时间：微信要求 RFC3339 且带时区偏移，统一按北京时间输出 YYYY-MM-DDTHH:mm:ss+08:00。 */
export function formatTimeExpire(timestampMs) {
  const shifted = new Date(Number(timestampMs) + 8 * 60 * 60 * 1000);
  if (!Number.isFinite(shifted.getTime())) return "";
  const pad = (value) => String(value).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`;
}

function timeExpireField(timeExpire) {
  return TIME_EXPIRE_PATTERN.test(String(timeExpire || "")) ? { time_expire: timeExpire } : {};
}

/**
 * 查单 / 关单共用的签名请求：成功返回解析后的 JSON（关单成功为 204 空响应，返回 null）；
 * 失败抛带 status / code / detail 的错误（不含敏感信息），网络异常原样抛出由调用方决定重试。
 */
async function signedRequest({ config, method, pathWithQuery, body = "", label, fetchImpl = fetch, signal = undefined }) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const authorization = buildAuthorization({ mchid: config.mchid, serialNo: config.serialNo, privateKeyPem: config.privateKey, method, pathWithQuery, timestamp, nonce, body });
  const response = await fetchImpl(`${API_BASE}${pathWithQuery}`, {
    method,
    headers: { ...REQUEST_HEADERS, Authorization: authorization },
    ...(body ? { body } : {}),
    ...(signal ? { signal } : {}),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (!response.ok) {
    const error = new Error(`${label}:${response.status}:${parsed?.code || "UNKNOWN"}`);
    error.status = response.status;
    error.code = parsed?.code || "UNKNOWN";
    error.detail = parsed?.message || text.slice(0, 200);
    throw error;
  }
  return parsed;
}

/** JSAPI 下单：成功返回 prepay_id；失败抛带状态码的错误（不含敏感信息）。timeExpire 为可选的订单失效时间（RFC3339）。 */
export async function jsapiPrepay({ config, appid, description, outTradeNo, amountTotal, openid, notifyUrl, timeExpire = "", fetchImpl = fetch }) {
  const url = "https://api.mch.weixin.qq.com/v3/pay/transactions/jsapi";
  const body = JSON.stringify({
    appid,
    mchid: config.mchid,
    description,
    out_trade_no: outTradeNo,
    notify_url: notifyUrl,
    amount: { total: amountTotal, currency: "CNY" },
    payer: { openid },
    ...timeExpireField(timeExpire),
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const authorization = buildAuthorization({
    mchid: config.mchid,
    serialNo: config.serialNo,
    privateKeyPem: config.privateKey,
    method: "POST",
    pathWithQuery: "/v3/pay/transactions/jsapi",
    timestamp,
    nonce,
    body,
  });
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: authorization, "User-Agent": "nkustudy-donate" },
    body,
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (!response.ok || !parsed?.prepay_id) {
    const error = new Error(`WXPAY_PREPAY_FAILED:${response.status}:${parsed?.code || "UNKNOWN"}`);
    error.status = response.status;
    error.detail = parsed?.message || text.slice(0, 200);
    throw error;
  }
  return parsed.prepay_id;
}

/** Native 扫码支付下单（网页端）：成功返回 code_url（weixin://wxpay/...），用户扫码付款。timeExpire 为可选的订单失效时间（RFC3339）。 */
export async function nativePrepay({ config, description, outTradeNo, amountTotal, notifyUrl, timeExpire = "", fetchImpl = fetch }) {
  const url = "https://api.mch.weixin.qq.com/v3/pay/transactions/native";
  const body = JSON.stringify({
    appid: config.appid,
    mchid: config.mchid,
    description,
    out_trade_no: outTradeNo,
    notify_url: notifyUrl,
    amount: { total: amountTotal, currency: "CNY" },
    ...timeExpireField(timeExpire),
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const authorization = buildAuthorization({
    mchid: config.mchid,
    serialNo: config.serialNo,
    privateKeyPem: config.privateKey,
    method: "POST",
    pathWithQuery: "/v3/pay/transactions/native",
    timestamp,
    nonce,
    body,
  });
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: authorization, "User-Agent": "nkustudy-donate" },
    body,
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (!response.ok || !parsed?.code_url) {
    const error = new Error(`WXPAY_NATIVE_FAILED:${response.status}:${parsed?.code || "UNKNOWN"}`);
    error.status = response.status;
    error.detail = parsed?.message || text.slice(0, 200);
    throw error;
  }
  return parsed.code_url;
}

/** 按商户订单号查单：返回微信侧订单对象（trade_state 等）；失败抛带状态码与微信错误码的错误。 */
export async function queryOrder({ config, outTradeNo, fetchImpl = fetch, signal = undefined }) {
  const pathWithQuery = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(String(config.mchid ?? ""))}`;
  return signedRequest({ config, method: "GET", pathWithQuery, label: "WXPAY_QUERY_FAILED", fetchImpl, signal });
}

/** 关单：成功返回 true（微信返回 204 无正文）；失败抛带状态码与微信错误码的错误。 */
export async function closeOrder({ config, outTradeNo, fetchImpl = fetch, signal = undefined }) {
  const pathWithQuery = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}/close`;
  await signedRequest({ config, method: "POST", pathWithQuery, body: JSON.stringify({ mchid: config.mchid }), label: "WXPAY_CLOSE_FAILED", fetchImpl, signal });
  return true;
}

/** 小程序拉起支付参数：paySign = RSA-SHA256(appid\ntimeStamp\nnonceStr\npackage\n)。 */
export function miniPayParams({ appid, prepayId, privateKeyPem }) {
  const timeStamp = String(Math.floor(Date.now() / 1000));
  const nonceStr = randomBytes(16).toString("hex");
  const pkg = `prepay_id=${prepayId}`;
  const message = `${appid}\n${timeStamp}\n${nonceStr}\n${pkg}\n`;
  return { timeStamp, nonceStr, package: pkg, signType: "RSA", paySign: rsaSignSha256(privateKeyPem, message) };
}

/** 回调验签：规范串 = TIMESTAMP\nNONCE\nBODY\n（公钥模式用支付公钥验签，序列号已由部署时固定公钥覆盖）。 */
export function verifyNotifySignature({ publicKeyPem, timestamp, nonce, body, signature }) {
  if (!publicKeyPem || !timestamp || !nonce || !body || !signature) return false;
  return rsaVerifySha256(publicKeyPem, `${timestamp}\n${nonce}\n${body}\n`, signature);
}

/** APIv3 密钥解密回调资源（AES-256-GCM）。 */
export function decryptAes256Gcm(apiV3Key, { nonce, ciphertext, associated_data: associatedData = "" }) {
  const key = Buffer.from(apiV3Key, "utf8");
  // 微信格式：ciphertext = 密文 + 末尾 16 字节 auth tag；Node 需显式 setAuthTag
  const buf = Buffer.from(ciphertext, "base64");
  if (buf.length < 17) throw new Error("ciphertext too short");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "utf8"));
  decipher.setAAD(Buffer.from(associatedData, "utf8"));
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  const plain = Buffer.concat([decipher.update(buf.subarray(0, buf.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
}
