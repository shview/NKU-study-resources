// 站点水印：全站页面背景上平铺的斜向文字。设置存在运行数据目录的 watermark.json，
// 由后台「站点水印」保存并触发站点重新发布。这里只放纯函数，构建期（Astro 布局）与服务端共用。

export const WATERMARK_LINE_KEYS = Object.freeze(["line1", "line2", "line3"]);
export const WATERMARK_LINE_MAX_LENGTH = 40;
export const WATERMARK_OPACITY_MIN = 0.02;
export const WATERMARK_OPACITY_MAX = 0.2;
export const WATERMARK_ROTATE_MIN = -60;
export const WATERMARK_ROTATE_MAX = 60;
export const WATERMARK_FONT_SIZE_MIN = 10;
export const WATERMARK_FONT_SIZE_MAX = 48;
export const WATERMARK_GAP_MIN = 0.5;
export const WATERMARK_GAP_MAX = 2;

// 一格里放一段文字：格子的间距（260×180）乘以「疏密」；列数等于非空行的行数，所以去掉一行后其余行会重新铺满，
// 不会留下空位。列的顺序是第 1、3、2 行，与出厂样式（src/styles/skin.css 的 --watermark-image）一致。
const COLUMN_PITCH = 260;
const ROW_PITCH = 180;
const ROWS = 3;
const COLUMN_LINE_KEYS = Object.freeze(["line1", "line3", "line2"]);
const LIGHT_COLOR = "rgb(100,100,110)";
const DARK_COLOR = "rgb(170,170,180)";

export function defaultWatermark() {
  return { enabled: true, line1: "NKUStudy", line2: "南开课程资料导航", line3: "nkustudy.top", opacity: 0.06, rotate: -30, fontSize: 20, gap: 1 };
}

function rounded(value) {
  return Math.round(value * 100) / 100;
}

export function normalizeWatermark(data) {
  const input = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const defaults = defaultWatermark();
  const opacity = Number(input.opacity);
  const result = { enabled: input.enabled !== false };
  for (const key of WATERMARK_LINE_KEYS) {
    // 没给出的字段取默认值；给出空串（或 null）表示这一行不画。
    result[key] = input[key] === undefined ? defaults[key] : String(input[key] ?? "").trim().slice(0, WATERMARK_LINE_MAX_LENGTH);
  }
  result.opacity = Number.isFinite(opacity) && opacity >= WATERMARK_OPACITY_MIN && opacity <= WATERMARK_OPACITY_MAX ? rounded(opacity) : defaults.opacity;
  // 旋转角度、字号、疏密：超出范围的值一律回到默认值（与深浅同样的处理），不让异常输入把水印画到看不见。
  const rotate = Number(input.rotate);
  result.rotate = Number.isFinite(rotate) && rotate >= WATERMARK_ROTATE_MIN && rotate <= WATERMARK_ROTATE_MAX ? Math.round(rotate) : defaults.rotate;
  const fontSize = Number(input.fontSize);
  result.fontSize = Number.isFinite(fontSize) && fontSize >= WATERMARK_FONT_SIZE_MIN && fontSize <= WATERMARK_FONT_SIZE_MAX ? Math.round(fontSize) : defaults.fontSize;
  const gap = Number(input.gap);
  result.gap = Number.isFinite(gap) && gap >= WATERMARK_GAP_MIN && gap <= WATERMARK_GAP_MAX ? rounded(gap) : defaults.gap;
  return result;
}

function escapeXmlText(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 非空的行按列的顺序排好；全部留空时返回空数组（这时画不出任何文字）。 */
function watermarkColumns(settings) {
  return COLUMN_LINE_KEYS.map((key) => settings[key]).filter(Boolean);
}

/**
 * 瓦片（SVG 源码）：3 行 × N 列，N 是非空行的行数（1 到 3），每格一段旋转后的文字。
 * 瓦片宽 = 260×疏密×N，高 = 180×疏密×3；默认参数、三行都有字时与出厂的 780×540 瓦片完全相同。
 */
export function watermarkTileSvg(settings, color, opacity) {
  const columns = watermarkColumns(settings);
  const pitchX = COLUMN_PITCH * settings.gap;
  const pitchY = ROW_PITCH * settings.gap;
  const texts = [];
  for (let row = 0; row < ROWS; row += 1) {
    columns.forEach((text, column) => {
      const x = rounded(pitchX * (column + 0.5));
      const y = rounded(pitchY * (row + 0.5));
      texts.push(`<text x='${x}' y='${y}' text-anchor='middle' font-size='${settings.fontSize}' font-family='system-ui, sans-serif' fill='${color}' fill-opacity='${opacity}' transform='rotate(${settings.rotate} ${x} ${y})'>${escapeXmlText(text)}</text>`);
    });
  }
  return `<svg xmlns='http://www.w3.org/2000/svg' width='${rounded(pitchX * columns.length)}' height='${rounded(pitchY * ROWS)}' viewBox='0 0 ${rounded(pitchX * columns.length)} ${rounded(pitchY * ROWS)}'>${texts.join("")}</svg>`;
}

/**
 * 某一套设置在指定外观下的背景图地址（亮色、暗色的文字颜色不同；暗色比亮色深 0.01，与出厂的 0.06 / 0.07 一致）。
 * 后台的「本机预览」在浏览器里也用它，和发布出去的样式出自同一个函数。
 */
export function watermarkTileUrl(data, mode) {
  const light = normalizeWatermark(data);
  const dark = normalizeWatermark({ ...light, opacity: Math.min(WATERMARK_OPACITY_MAX, light.opacity + 0.01) });
  if (mode === "dark") return `url("data:image/svg+xml,${encodeURIComponent(watermarkTileSvg(dark, DARK_COLOR, dark.opacity))}")`;
  return `url("data:image/svg+xml,${encodeURIComponent(watermarkTileSvg(light, LIGHT_COLOR, light.opacity))}")`;
}

/**
 * 覆盖出厂 --watermark-image 的样式：亮色用设定值，暗色比亮色深 0.01（与出厂的 0.06 / 0.07 一致）。
 * 关闭水印、或与出厂默认完全相同时返回空串——出厂值已经在 skin.css 里，不必加到每个页面。
 */
export function watermarkOverrideCss(data) {
  const settings = normalizeWatermark(data);
  if (!settings.enabled || JSON.stringify(settings) === JSON.stringify(normalizeWatermark(defaultWatermark()))) return "";
  return [
    `:root:root{--watermark-image:${watermarkTileUrl(settings, "light")}}`,
    `:root:root[data-theme="dark"]{--watermark-image:${watermarkTileUrl(settings, "dark")}}`,
  ].join("\n");
}
