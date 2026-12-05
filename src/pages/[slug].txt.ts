import type { APIRoute } from "astro";

// IndexNow 密钥文件：搜索引擎通过 https://<host>/indexnow-key.txt 核验提交者。
// 未配置 INDEXNOW_KEY 时不生成该文件。密钥本身不是秘密，只用于归属校验。
const KEY_FILE = "indexnow-key";
const key = String(process.env.INDEXNOW_KEY || "").trim();
const validKey = /^[a-f0-9]{8,128}$/i.test(key);

export function getStaticPaths() {
  return validKey ? [{ params: { slug: KEY_FILE } }] : [];
}

export const GET: APIRoute = () => new Response(`${key}\n`, {
  headers: { "Content-Type": "text/plain; charset=utf-8" },
});
