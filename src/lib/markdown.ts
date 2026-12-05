import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

// 内容图片按需定宽：`![说明](url#w240)` 渲染为 width=240；片段不参与请求，不影响加载。
const defaultImageRender = markdown.renderer.rules.image ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
markdown.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const srcIndex = token.attrIndex("src");
  if (srcIndex >= 0 && token.attrs) {
    const src = String(token.attrs[srcIndex][1] || "");
    const match = src.match(/#w([1-9]\d{0,3})$/);
    if (match) {
      token.attrs[srcIndex][1] = src.slice(0, src.length - match[0].length);
      token.attrSet("width", match[1]);
    }
  }
  return defaultImageRender(tokens, idx, options, env, self);
};

export function normalizeMarkdown(value = "") {
  let inFence = false;
  return String(value ?? "")
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line
        .replaceAll("＊＊", "**")
        .replace(/\*\*\s+([^*\n](?:.*?[^*\n])?)\s+\*\*/g, "**$1**");
    })
    .join("\n");
}

export function markdownToHtml(value = "") {
  return markdown.render(normalizeMarkdown(value));
}

/**
 * 把 Markdown 压成一行纯文本，用于列表摘要、页面描述这类放不下格式的地方。
 * 与正文走同一个渲染器再去掉标签：链接只留文字，代码、表格、引用都只剩内容。
 */
export function markdownToPlainText(value = "") {
  return markdown.render(normalizeMarkdown(value))
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(td|th|li|p|h[1-6]|blockquote|tr)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
}
