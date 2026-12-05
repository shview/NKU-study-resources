// 「保存后正文不得残留 data: URI」的检测。网站公告保存时先把 base64 自动迁移成图片网址，迁移后用它兜底；
// 小程序公告不做迁移，直接用它拒绝。纯函数、不依赖 Node：后台页面脚本与服务端共用。

// 认的是 data: 后面紧跟媒体类型（data:image/png;base64,…、data:text/html,…）或 base64 标记的写法，
// 图片、字体、网页等任何类型都算；后面跟空格的「data: 123」是普通文字，不算。
const DATA_URI_PATTERN = /\bdata:(?:[a-z0-9.+-]+\/[a-z0-9.+-]+|;?[a-z0-9=.+-]*base64\b)/i;

/** 换成检测用的写法：Markdown 渲染前会解码数字实体（&#100; 就是 d），浏览器读 URL 时会忽略制表符和换行。 */
function searchable(text) {
  return text
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (match, hex, decimal) => {
      const code = Number.parseInt(hex || decimal, hex ? 16 : 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/[\t\n\r]/g, "");
}

/** 内容（字符串，或数组、对象的任意深度）里是否出现 data: URI。 */
export function containsDataUri(value) {
  if (typeof value === "string") return DATA_URI_PATTERN.test(searchable(value));
  if (Array.isArray(value)) return value.some(containsDataUri);
  if (value && typeof value === "object") return Object.values(value).some(containsDataUri);
  return false;
}
