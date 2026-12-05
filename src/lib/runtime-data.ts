import fs from "node:fs";
import { resolveDataPath } from "../../server/runtime-config.mjs";

export interface TextPageData { title: string; content: string }
export interface FooterData {
  enabled?: boolean;
  showVisitCount?: boolean;
  useRealVisitCount?: boolean;
  visitCount?: string | number;
  startedAt?: string;
  copyrightText?: string;
  copyrightYear?: string | number;
  maintainers?: Array<{ label?: string; url?: string }>;
}
export interface FeedbackData { title?: string; announcement?: string; rules?: Record<string, unknown>; items?: unknown[] }
export interface HomeData { announcement: string; [key: string]: unknown }
/** 站点水印（watermark.json）：字段含义与默认值见 server/watermark-settings.mjs。 */
export interface WatermarkData { enabled?: boolean; line1?: string; line2?: string; line3?: string; opacity?: number }
/** 站点公告（announcements.json）：字段约束见 server/announcements-model.mjs。 */
export interface AnnouncementsData { version?: number; items?: unknown[] }
/** 校园地图介绍页（campus-map-page.json）：字段约束见 server/campus-map-page-model.mjs。 */
export interface CampusMapPageData {
  enabled?: boolean; title?: string; eyebrow?: string; intro?: string; credits?: string;
  primaryLabel?: string; secondaryLabel?: string; updated?: string | null;
}
export interface LinkItem { name: string; url: string; description?: string; type?: string; hidden?: boolean }
export interface LinksData {
  title?: string;
  intro?: string;
  mutualTitle?: string;
  recommendedTitle?: string;
  siteInfoTitle?: string;
  links?: LinkItem[];
  siteInfo?: { name?: string; url?: string; description?: string };
}
export interface RuntimeDataMap {
  "about.json": TextPageData;
  "feedback.json": FeedbackData;
  "footer.json": FooterData;
  "home.json": HomeData;
  "links.json": LinksData;
  "participate.json": TextPageData;
  "watermark.json": WatermarkData;
  "announcements.json": AnnouncementsData;
  "campus-map-page.json": CampusMapPageData;
}

export function readBuildData<K extends keyof RuntimeDataMap>(filename: K): RuntimeDataMap[K];
export function readBuildData<T>(filename: string): T;
export function readBuildData<T>(filename: string): T {
  const filePath = resolveDataPath(filename);
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Required build data is missing: ${filePath}`);
    }
    throw error;
  }
}

/** 可选的运行数据：文件还不存在（从未保存过）时返回 undefined，由调用方取默认值；文件存在但损坏时照常抛错。 */
export function readOptionalBuildData<K extends keyof RuntimeDataMap>(filename: K): RuntimeDataMap[K] | undefined {
  if (!fs.existsSync(resolveDataPath(filename))) return undefined;
  return readBuildData(filename);
}
