// 管理后台「使用说明」的内容：一段 Markdown，存在运行数据目录的 admin-guide.json。
// 保存只落盘、不重建网站：面板打开时从接口读取并显示，所以保存后立即生效。
// content 留空表示使用随版本内置的说明（由 src/lib/admin-guide.js 生成），内置说明更新后自动跟上。
// 这里只放纯函数，便于测试。

export const ADMIN_GUIDE_MAX_LENGTH = 200000;

export function defaultAdminGuide() {
  return { content: "" };
}

export function normalizeAdminGuide(data) {
  const input = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return { content: String(input.content ?? "").slice(0, ADMIN_GUIDE_MAX_LENGTH) };
}
