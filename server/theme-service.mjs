import fs from "node:fs";
import path from "node:path";

// 站点配色：双档配置——active（当前生效）与 customDefault（管理员设为默认的方案）。
// GET /theme.css 输出"出厂默认 + active"合并后的完整变量集；
// 本机预览由前台内联脚本基于 localStorage 覆盖，不经服务器。

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const RGBA_RE = /^rgba\(\s*(2[0-4]\d|25[0-5]|1\d\d|[1-9]?\d)\s*,\s*(2[0-4]\d|25[0-5]|1\d\d|[1-9]?\d)\s*,\s*(2[0-4]\d|25[0-5]|1\d\d|[1-9]?\d)\s*,\s*(0|1|0?\.\d+)\s*\)$/;

export const THEME_VARIABLES = Object.freeze({
  light: Object.freeze({
    "--bg": "#f6f6f7",
    "--primary": "#70195f",
    "--primary-dark": "#5a164c",
    "--accent": "#b8912f",
    "--primary-soft-bg": "#f5ecf3",
    "--primary-soft-border": "#e3cfdd",
    "--primary-border": "#cfaec3",
    "--button-bg": "var(--primary)",
    "--top-link-bg": "#ffffff",
    "--top-link-bg-hover": "#f6f6f7",
    "--top-link-border-hover": "#cfaec3",
    "--topbar-bg": "var(--bg)",
    "--sidebar-bg": "#efeff1",
  }),
  dark: Object.freeze({
    "--bg": "#1b1b1f",
    "--primary": "#d388c4",
    "--primary-dark": "#e09ed3",
    "--accent": "#d4b45a",
    "--primary-bright": "#e09ed3",
    "--primary-strong-border": "#7a5673",
    "--primary-tint-bg": "rgba(211, 136, 196, 0.16)",
    "--primary-deep-tint": "rgba(112, 25, 95, 0.35)",
    "--button-bg": "#8b367b",
    "--top-link-bg": "#2a2a31",
    "--top-link-bg-hover": "#33333b",
    "--top-link-border-hover": "#7a5673",
    "--topbar-bg": "var(--bg)",
    "--sidebar-bg": "#161618",
  }),
});

export function isValidColorValue(value) {
  return typeof value === "string" && (HEX_RE.test(value.trim()) || RGBA_RE.test(value.trim()));
}

// 只保留白名单变量 + 合法色值 + 与出厂默认不同的条目。
export function normalizeThemeOverrides(input) {
  const result = { light: {}, dark: {} };
  const source = input && typeof input === "object" ? input : {};
  for (const mode of ["light", "dark"]) {
    const allowed = THEME_VARIABLES[mode];
    const incoming = source[mode] && typeof source[mode] === "object" ? source[mode] : {};
    for (const [variable, value] of Object.entries(incoming)) {
      if (!Object.hasOwn(allowed, variable)) continue;
      if (!isValidColorValue(value)) continue;
      const normalized = value.trim();
      if (normalized.toLowerCase() === allowed[variable].toLowerCase()) continue;
      result[mode][variable] = normalized;
    }
  }
  return result;
}

const MAX_THEME_PRESETS = 12;

// 保存的多套配色方案：[{id, name, light, dark}]，id 用于前端操作，名称去重。
export function normalizeThemePresets(input) {
  if (!Array.isArray(input)) return [];
  const presets = [];
  const names = new Set();
  for (const raw of input.slice(0, MAX_THEME_PRESETS)) {
    if (!raw || typeof raw !== "object") continue;
    const id = typeof raw.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : "";
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 40) : "";
    if (!id || !name || names.has(name)) continue;
    names.add(name);
    presets.push({ id, name, ...normalizeThemeOverrides(raw) });
  }
  return presets;
}

export function normalizeThemeSettings(input) {
  const source = input && typeof input === "object" ? input : {};
  const active = normalizeThemeOverrides(source.active ?? { light: source.light, dark: source.dark });
  const customDefault = normalizeThemeOverrides(source.customDefault);
  const presets = normalizeThemePresets(source.presets);
  return { version: 2, active, customDefault, presets };
}

export function isDefaultTheme(settings) {
  const data = normalizeThemeSettings(settings);
  const empty = (modes) => Object.keys(modes.light).length === 0 && Object.keys(modes.dark).length === 0;
  return empty(data.active) && empty(data.customDefault);
}

// 输出完整变量集（出厂默认 + active 合并），保证覆盖顺序稳定。
export function generateThemeCss(settings) {
  const { active } = normalizeThemeSettings(settings);
  const blocks = [];
  // :root:root 提高特异性：无论 theme.css 与打包主样式表的先后顺序都能覆盖出厂值。
  for (const [mode, selector] of [["light", ":root:root"], ["dark", ':root:root[data-theme="dark"]']]) {
    const merged = { ...THEME_VARIABLES[mode], ...active[mode] };
    const body = Object.entries(merged).map(([k, v]) => `${k}:${v};`).join("\n");
    blocks.push(`${selector}{\n${body}\n}`);
  }
  return blocks.join("\n") + "\n";
}

export function readThemeSettings(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const normalized = normalizeThemeSettings(raw);
    return { ...normalized, updated: typeof raw.updated === "string" ? raw.updated : "" };
  } catch {
    return { version: 2, updated: "", active: { light: {}, dark: {} }, customDefault: { light: {}, dark: {} }, presets: [] };
  }
}

export function themeSettingsPath(dataDir) {
  return path.join(dataDir, "theme-settings.json");
}
