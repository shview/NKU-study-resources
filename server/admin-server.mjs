import { ENCRYPTED_BACKUP_NAME, SnapshotGate, captureRuntime, encryptBackup, isPrivateAddress, writeEncryptedBackup, verifiedUpload, verifiedUploadStream,
  openTransfer, transferTimeoutMs } from "./runtime-backup.mjs";
import { AccountDeletionService } from "./account-deletion-service.mjs";
import { initializeRuntimeDeletionLedger, openRuntimeDeletionLedger, readRuntimeDeletionBinding } from "./deletion-ledger.mjs";
import { uploadPrivateR2Backup } from "./backup-r2.mjs";
import { courseSyncDeadlines, scheduledBackupShouldRetry } from "./backup-schedule.mjs";
import { createOpsAlerts } from "./ops-alerts.mjs";
import { queryAuditMetadata, lawResultAuditMetadata, recordLawResponseAudit } from "./admin-audit.mjs";
import { authorizationOf, requirePhoneVerifiedUser } from "./user-identity.mjs";
import { createHash, createHmac, randomBytes } from "node:crypto";
import dns from "node:dns";
import { createServer } from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import Busboy from "busboy";
import { CopyObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { AtomicJsonStore, drainJsonWrites } from "./atomic-json-store.mjs";
import { CommunitySupportReviewStore } from "./community-support-review-store.mjs";
import { createCommunitySupportRuntime } from "./community-support-runtime.mjs";
import { syncCourseResponse } from "./admin-response.mjs";
import { AdminAccountsStore, ADMIN_PERMISSION_POINTS, ADMIN_ROLE_PRESETS, hasAdminPermission } from "./admin-accounts-store.mjs";
import { AdminSessionStore } from "./admin-session-store.mjs";
import { clientIp, hashActor, trustedProxyRules } from "./client-identity.mjs";
import { ContentPublishJournal, ContentPublishService } from "./content-publish-service.mjs";
import { manifestRevision, ManifestConflictError, ManifestService } from "./manifest-service.mjs";
import { validateManifest } from "./manifest-schema.mjs";
import { PersistentRateLimiter } from "./persistent-rate-limiter.mjs";
import { createPublicApiHandler, decodePathPart, USER_EVENT_ACTIONS } from "./public-api-router.mjs";
import { PublicApiError } from "./public-api-errors.mjs";
import { PublicApiService } from "./public-api-service.mjs";
import { CAMPUS_NETWORK_FILENAME, CampusNetworkStore, createCampusNetworkRuntime, handleCampusNetworkAdmin } from "./campus-network.mjs";
import { runtimeJsonFingerprint } from "./snapshot-cache.mjs";
import { MpAuthService } from "./mp-auth-service.mjs";
import { createDefaultLearningCompassService } from "./learning-compass-service.mjs";
import { createGuideAssistantService } from "./guide-assistant-service.mjs";
import { createQwenProviderFromSettings } from "./qwen-provider.mjs";
import {
  CONTENT_IMAGE_MIGRATE_LIMIT,
  CONTENT_IMAGE_MAX_BYTES,
  CONTENT_IMAGE_OWNERS,
  contentImagePrefix,
  contentPublicRoot,
  extractContentImageKeys,
  extractDataUriImages,
  newContentImageName,
  orphanContentImageKeys,
  replaceDataUriImages,
  validateContentImage,
} from "./content-images.mjs";
import { AiProviderStore } from "./ai-provider-store.mjs";
import { aiSettingsWriteRequest } from "./ai-provider-config.mjs";
import { buildCatalogCourseImports } from "./catalog-import.mjs";
import { ServiceAuthStore } from "./service-auth-store.mjs";
import { MpFavoritesService } from "./mp-favorites-service.mjs";
import { CourseCatalogService } from "./course-catalog-service.mjs";
import softwareTeachingRoster from "./data/software-teaching-2026-autumn.json" with { type: "json" };
import { FeishuNotifyService } from "./feishu-notify-service.mjs";
import { readJsonBody, readPublicJsonBody } from "./read-json-body.mjs";
import { compareManifestWithDiscovery, mergeCourseR2Discovery, mergeR2Discoveries } from "./r2-sync-merge.mjs";
import { assertR2CleanupSafety, planR2ManifestMutation, planR2ObjectCopies, strictR2BasePath, strictR2Path } from "./r2-mutation-plan.mjs";
import { publishAfterR2Prepare, R2MutationQueue, runExclusiveR2Mutation, runSerializedR2Mutation } from "./r2-transaction.mjs";
import { ReviewSubmissionService } from "./review-submission-service.mjs";
import { preflightProductionRuntime, projectRoot, runtimeDataPathMap } from "./runtime-config.mjs";
import { defaultWatermark, normalizeWatermark } from "./watermark-settings.mjs";
import { defaultAdminGuide, normalizeAdminGuide } from "./admin-guide-model.mjs";
import { defaultAnnouncements, normalizeAnnouncements } from "./announcements-model.mjs";
import { defaultMpAnnouncements, normalizeMpAnnouncements } from "./mp-announcements-model.mjs";
import { containsDataUri } from "./data-uri.mjs";
import { defaultCampusMapPage, normalizeCampusMapPage } from "./campus-map-page-model.mjs";
import { DEFAULT_DONATE_CONTENT } from "./default-donate.mjs";
import { DonatePayStore } from "./donate-pay-store.mjs";
import { DonateOrderStore } from "./donate-order-store.mjs";
import { DonateOrderAutoCloser } from "./donate-order-auto-close.mjs";
import { decryptAes256Gcm, verifyNotifySignature } from "./wxpay-v3.mjs";
import { appendDonateRecord, normalizeStoredRecords } from "./donate-records.mjs";
import { preserveDonationIdentity } from "./donation-identity-policy.mjs";
import { UserSecurityLogStore } from "./user-security-log-store.mjs";
import { LawEnforcementLogStore } from "./law-enforcement-store.mjs";
import { createLawQueryService } from "./law-query-service.mjs";
import { DEFAULT_PRIVACY_CONTENT, effectivePrivacyDocument } from "./default-privacy.mjs";
import { createWechatPhoneVerifier, maskPhone } from "./wechat-phone.mjs";
import { createWxacodeService } from "./wxacode-service.mjs";
import { createWebLoginService } from "./web-login-service.mjs";
import { AvatarStore } from "./avatar-store.mjs";
import { createAvatarService, cleanupUserAvatars, AVATAR_MAX_BYTES } from "./avatar-service.mjs";
import { createWechatImageModeration } from "./wechat-image-moderation.mjs";
import sharp from "sharp";
import { readBodyBytes as readSiteIconBody, readSiteIconFile, writeSiteIconAssets, removeSiteIconAssets } from "./site-icon-service.mjs";
import { readThemeSettings, normalizeThemeSettings, generateThemeCss, themeSettingsPath } from "./theme-service.mjs";
import { StaticReleasePublisher } from "./static-release-publisher.mjs";
import { createIndexNowChanges, createIndexNowNotifier } from "./indexnow-notify.mjs";
import { normalizeFeedbackDocument, normalizeReviewsDocument, isFeedbackPublicEligible, isReviewPublicEligible, newFeedbackModerationFields, PRIVATE_REPORT_TYPES } from "./moderation-model.mjs";
import { ModerationService } from "./moderation-service.mjs";

const root = projectRoot;
const runtime = preflightProductionRuntime();
trustedProxyRules(process.env);
const dataDir = runtime.dataDir;
const runtimeDataPaths = runtimeDataPathMap();
const jsonStore = new CommunitySupportReviewStore({ allowedRoot: dataDir, reviewsFilePath: runtimeDataPaths.reviews });
const {
  manifest: manifestPath,
  reviews: reviewsPath,
  feedback: feedbackPath,
  about: aboutPath,
  donate: donatePath,
  privacy: privacyPath,
  home: homePath,
  guides: guidesPath,
  participate: participatePath,
  links: linksPath,
  footer: footerPath,
  watermark: watermarkPath,
  adminGuide: adminGuidePath,
  announcements: announcementsPath,
  mpAnnouncements: mpAnnouncementsPath,
  campusMapPage: campusMapPagePath,
  editorSettings: editorSettingsPath,
  visitStats: visitStatsPath,
  backupSettings: backupSettingsPath,
} = runtimeDataPaths;
const backupSecretPath = path.resolve(process.env.BACKUP_SECRET_FILE || path.join(dataDir, "backup-secrets.json"));
const backupSecretStore = new AtomicJsonStore({ allowedRoot: path.dirname(backupSecretPath) });
const distDir = path.join(root, "dist");
const publicDir = runtime.publicDir;
const staticReleasePublisher = new StaticReleasePublisher({
  publicDir,
  releaseRoot: runtime.publicReleasesDir,
  distDir,
});
// IndexNow：静态发布后通知搜索引擎重新抓取受影响页面；未配置 INDEXNOW_KEY 时停用。
const indexNowNotifier = createIndexNowNotifier({ key: process.env.INDEXNOW_KEY, origin: process.env.ADMIN_ORIGIN });
const indexNowChanges = createIndexNowChanges({ readDataFile: (name) => jsonStore.readSync(path.join(dataDir, name)) });
const host = process.env.ADMIN_HOST || "127.0.0.1";
const port = Number(process.env.ADMIN_PORT || 8787);
const adminOrigin = String(process.env.ADMIN_ORIGIN || (process.env.NODE_ENV === "production" ? "" : `http://${host}:${port}`)).replace(/\/+$/, "");
const secretPath = runtime.adminSecretPath;
const r2Bucket = process.env.R2_BUCKET;
const r2Prefix = strictR2Path(process.env.R2_PREFIX || "resources", "R2_PREFIX");
const r2Client = process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY
  ? new S3Client({
      region: "auto",
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    })
  : null;
const visitDedupMs = 30 * 60 * 1000;
const visitVisitorCap = 5_000;
const visitHistoryDays = 400;
const snapshotGate = new SnapshotGate();
let backupRunning = false;
let lastAutoBackupDate = "";
let nextBackupRetryAt = 0;
let backupSettingsQueue = Promise.resolve();
let manifestService;
let contentPublishService;
const r2MutationQueue = new R2MutationQueue();
const activeChildren = new Set();

if (!adminOrigin || !/^https?:\/\/[^/]+$/i.test(adminOrigin)) {
  console.error("ADMIN_ORIGIN must be an exact http(s) origin without a path.");
  process.exit(1);
}

let secret;
if (fs.existsSync(secretPath)) {
  secret = fs.readFileSync(secretPath, "utf8").trim();
} else {
  if (process.env.NODE_ENV === "production") throw new Error("ADMIN_SECRET_FILE must already exist in production.");
  secret = randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(secretPath, secret, { mode: 0o600 });
}
if (secret.length < 32) throw new Error("ADMIN_SECRET_FILE must contain at least 32 characters.");
const rateLimiter = new PersistentRateLimiter({ dbPath: runtime.stateDbPath });
const sessionStore = new AdminSessionStore({
  dbPath: runtime.stateDbPath,
  secret,
  absoluteTtlMs: Number(process.env.ADMIN_SESSION_ABSOLUTE_TTL_MS || 7 * 24 * 60 * 60 * 1000),
  idleTtlMs: Number(process.env.ADMIN_SESSION_IDLE_TTL_MS || 7 * 24 * 60 * 60 * 1000),
});
const auditArchiveDir = path.join(dataDir, "audit-archive");
let auditArchiveUploadStarted = false;
const accountsStore = new AdminAccountsStore({
  dbPath: runtime.stateDbPath,
  archiveDir: auditArchiveDir,
  journalDir: path.join(dataDir, "log-queue", "admin"),
  onArchive: () => {
    if (auditArchiveUploadStarted) return;
    auditArchiveUploadStarted = true;
    setTimeout(() => {
      auditArchiveUploadStarted = false;
      uploadPendingAuditArchive().catch(() => {});
    }, 2_000).unref();
  },
});
migrateServiceKeyPermission();
seedInitialAdminAccount();

function migrateServiceKeyPermission() {
  try {
    for (const account of accountsStore.list()) {
      if (account.permissions.includes("accounts.manage") && !account.permissions.includes("services.manage")) {
        accountsStore.updateSettings(account.id, { permissions: [...account.permissions, "services.manage"] });
      }
      if (account.permissions.includes("accounts.manage") && !account.permissions.includes("law.manage")) {
        accountsStore.updateSettings(account.id, { permissions: [...account.permissions, "law.manage"], enabled: account.enabled, mustChangePassword: account.mustChangePassword });
      }
      if (account.permissions.includes("services.manage") && !account.permissions.includes("ai.manage")) {
        accountsStore.updateSettings(account.id, { permissions: [...account.permissions, "ai.manage"] });
      }
    }
  } catch (error) {
    console.warn(`services.manage migration skipped: ${error.message}`);
  }
}

function seedInitialAdminAccount() {
  if (accountsStore.count() > 0) return;
  const initialPassword = String(process.env.ADMIN_INITIAL_PASSWORD || "").trim();
  const permissions = ADMIN_PERMISSION_POINTS.slice();
  if (initialPassword.length >= 10) {
    accountsStore.create({ username: "Shview", password: initialPassword, permissions, mustChangePassword: true, createdBy: "system" });
    console.log("Seeded initial admin account Shview from ADMIN_INITIAL_PASSWORD.");
    return;
  }
  const generated = randomBytes(15).toString("base64url");
  accountsStore.create({ username: "Shview", password: generated, permissions, mustChangePassword: true, createdBy: "system" });
  const passwordFile = path.join(dataDir, "admin-initial-password.txt");
  fs.writeFileSync(passwordFile, `Shview / ${generated}\n`, { mode: 0o600 });
  fs.chmodSync(passwordFile, 0o600);
  console.log(`Seeded admin account Shview; one-time initial password written to ${passwordFile}`);
}
const reviewSubmissionService = new ReviewSubmissionService({
  store: jsonStore,
  reviewsPath,
  readReviews,
  consumeAttempt: (ip) => consumeLayeredAttempt("review-attempt", ip, { perIp: 30, global: 1_000 }),
  consumeSubmission: checkReviewRate,
  actorHash: ipHash,
  assertActiveUser: (userId) => mpAuthService.assertActiveUser(userId),
  nowIso,
  today,
  validateCourseTitle: (courseTitle) => {
    const manifestTitles = new Set((jsonStore.readSync(manifestPath).courses || []).map((course) => String(course.title)));
    if (manifestTitles.has(courseTitle) || courseCatalog.find(courseTitle)) return;
    // 历史评价组：课程不在 manifest/目录时，允许精确命中已有评价的课程标题（并入原组）
    const reviewTitles = new Set((readReviews().reviews || []).map((review) => String(review.courseTitle || "").trim()).filter(Boolean));
    if (reviewTitles.has(courseTitle)) return;
    throw new PublicApiError(400, "请从已有课程中选择（课程目录未收录该课程名）。", "COURSE_NOT_IN_CATALOG");
  },
  validateTeacher: (courseTitle, teacher) => {
    const entry = courseCatalog.find(courseTitle);
    if (!entry) {
      throw new PublicApiError(400, "该课程不在课程目录中，请先从已有课程选择。", "COURSE_NOT_IN_CATALOG");
    }
    if (!entry.teachers.length) return;
    const wanted = String(teacher || "").replace(/\s+/g, "");
    if (!entry.teachers.some((name) => String(name).replace(/\s+/g, "") === wanted)) {
      throw new PublicApiError(400, `请从该课程的授课教师中选择（${entry.teachers.slice(0, 30).join("、")}）。`, "TEACHER_NOT_IN_CATALOG");
    }
  },
});
const donatePayStore = new DonatePayStore({ dataDir });
const securityLogStore = new UserSecurityLogStore({ dbPath: runtime.stateDbPath, journalDir: path.join(dataDir, "log-queue", "user"), archiveDir: path.join(dataDir, "security-archive") });
const lawLogStore = new LawEnforcementLogStore({ dbPath: runtime.stateDbPath, archiveDir: path.join(dataDir, "law-archive"), journalDir: path.join(dataDir, "log-queue", "law") });
const wechatPhoneVerifier = createWechatPhoneVerifier({ appid: process.env.WECHAT_APPID, secret: process.env.WECHAT_APPSECRET });
setInterval(() => {
  for (const store of [securityLogStore, accountsStore, lawLogStore]) store.writer.replay();
}, 30000).unref();
setInterval(() => {
  for (const store of [securityLogStore, accountsStore, lawLogStore]) {
    try { store.maintain(); } catch (error) { store.writer.fail(error, "maintenance"); }
  }
}, 24 * 3600 * 1000).unref();
const donateOrderStore = new DonateOrderStore({ dbPath: runtime.stateDbPath, assertActiveUser: (id) => mpAuthService.assertActiveUser(id) });
// 未付订单自动关单：启动后延迟 15 秒首跑、此后每 60 秒一轮；每处理一个订单前进入备份快照门，
// 正在制作一致性备份或进程退出中则本轮跳过。未配置商户时不发请求、不写日志。
const donateOrderCloser = new DonateOrderAutoCloser({
  orderStore: donateOrderStore,
  payStore: donatePayStore,
  enterExclusive: () => (shuttingDown || snapshotGate.locked ? null : snapshotGate.enter()),
});
const catalogPath2 = path.join(dataDir, "catalog.json");
const courseCatalog = new CourseCatalogService({
  catalogPath: catalogPath2,
  writeJson: (mutator) => jsonStore.update(catalogPath2, mutator, { initialize: { version: 1, updated: today(), sources: [], courses: [] } }),
});
const mpAuthService = new MpAuthService({
  dbPath: runtime.stateDbPath,
  appid: process.env.WECHAT_APPID || "",
  secret: process.env.WECHAT_APPSECRET || "",
});
let deletionService = null;
let deletionLedger = null;
const deletionBinding = readRuntimeDeletionBinding(mpAuthService.db);
const deletionDirectory = process.env.DELETION_LEDGER_DIR || (process.env.NODE_ENV !== "production"
  ? path.join(path.dirname(dataDir), `.${path.basename(dataDir)}-deletion-ledger`) : "");
if (deletionBinding && !deletionDirectory) throw new Error("DELETION_LEDGER_DIR is required for an initialized account lifecycle.");
if (deletionDirectory) {
  deletionLedger = !deletionBinding && process.env.NODE_ENV !== "production"
    ? initializeRuntimeDeletionLedger({ db: mpAuthService.db, dataDir, directory: deletionDirectory })
    : openRuntimeDeletionLedger({ db: mpAuthService.db, dataDir, directory: deletionDirectory });
  mpAuthService.isDeletionPending = (id) => deletionLedger.entries().some(entry => entry.userId === Number(id));
}
const lawQueryService = createLawQueryService({ db: mpAuthService.db, readReviews, readFeedback, securityLogStore, accountsStore });
const mpFavoritesService = new MpFavoritesService({
  dbPath: runtime.stateDbPath,
  assertActiveUser: (userId) => mpAuthService.assertActiveUser(userId),
  readManifest: () => cleanManifestResources(jsonStore.readSync(manifestPath)),
});
const learningCompassService = createDefaultLearningCompassService();
const communitySupport = createCommunitySupportRuntime({
  db: mpAuthService.db, store: jsonStore, reviewsPath, readReviews,
  assertActiveUser: (id) => mpAuthService.assertActiveUser(id),
  readManifest: () => cleanManifestResources(jsonStore.readSync(manifestPath)),
  learningCompass: learningCompassService,
  publicResourceOrigin: process.env.PUBLIC_RESOURCE_ORIGIN || "https://resources.nkustudy.top",
  onError: () => console.error("Community support unavailable; existing website remains enabled."),
});
const aiProviderStore = new AiProviderStore({ store: jsonStore, filePath: path.join(dataDir, "ai-provider-settings.json") });
const guideAssistantQwen = createQwenProviderFromSettings(() => aiProviderStore.runtime());
const loggedGuideAssistantQwen = async (messages, options = {}) => {
  const runtime = aiProviderStore.runtime();
  const fields = {
    event: "guide-assistant-provider",
    model: runtime.model,
    base_host: new URL(runtime.base_url).hostname,
    request_params: ["model", "messages", "max_tokens", "stream:false"],
  };
  const startedAt = Date.now();
  try {
    const output = await guideAssistantQwen(messages, options);
    console.log(JSON.stringify({ ...fields, result: output === null ? "unconfigured" : "ok", content_len: output ? output.length : 0, latency_ms: Date.now() - startedAt }));
    return output;
  } catch (error) {
    console.error(JSON.stringify({ ...fields, result: "error", http_status: error?.status ?? null, provider_code: error?.providerCode ?? null, latency_ms: Date.now() - startedAt }));
    throw error;
  }
};
const guideAssistantService = createGuideAssistantService({
  learningCompass: learningCompassService,
  log: (fields) => console.log(JSON.stringify(fields)),
  qwen: loggedGuideAssistantQwen,
  limiter: (userId) => {
    const { daily_limit_per_user, minute_limit_per_user, daily_limit_global } = aiProviderStore.runtime();
    return rateLimiter.consumeLayered({
      scope: "guide-assistant",
      actorHash: hashActor(`user:${userId}`, secret),
      actorLimits: [
        { windowMs: 24 * 60 * 60 * 1000, max: daily_limit_per_user },
        { windowMs: 60 * 1000, max: minute_limit_per_user },
      ],
      globalActorHash: hashActor("global:guide-assistant", secret),
      globalLimits: [{ windowMs: 24 * 60 * 60 * 1000, max: daily_limit_global }],
    }).allowed;
  },
});
// 校园网下载限制：配置存于 DATA_DIR/campus-network.json（缺省即 mode: off），客户端 IP 沿用可信代理解析。
const campusNetworkStore = new CampusNetworkStore({ store: jsonStore, filePath: path.join(dataDir, CAMPUS_NETWORK_FILENAME) });
const campusNetwork = createCampusNetworkRuntime({ store: campusNetworkStore, env: process.env });
const publicApiService = new PublicApiService({
  readAbout: () => jsonStore.readSync(aboutPath),
  readDonate: () => readDonate(),
  donatePayStore,
  donateOrderStore,
  notifyBase: adminOrigin,
  donatePayReady: () => donatePayStore.ready(),
  readManifest: () => cleanManifestResources(jsonStore.readSync(manifestPath)),
  readReviews,
  readSnapshotVersion: () => runtimeJsonFingerprint(dataDir, [manifestPath, reviewsPath]),
  readHome,
  learningCompass: learningCompassService,
  guideAssistant: guideAssistantService,
  readVisitStats: readVisitStats,
  readFeedback: () => readFeedback(),
  readMpAnnouncements: () => jsonStore.readSync(mpAnnouncementsPath),
  courseCatalog,
  teachingRoster: softwareTeachingRoster,
  reviewSubmissionService,
  publicResourceOrigin: process.env.PUBLIC_RESOURCE_ORIGIN || "https://resources.nkustudy.top",
  guideCorrectionUrl: process.env.PUBLIC_GUIDE_CORRECTION_URL || "https://nkustudy.top/feedback",
  assertMpAuthAttempt: (ip) => consumeLayeredAttempt("mp-auth-attempt", ip, { perIp: 10, global: 240 }),
  // 校园网用户多经少量 NAT 出口访问，单 IP 额度需容纳多人共享；全局额度用于防止被当成签名放大器。
  assertDownloadUrlAttempt: (ip) => consumeLayeredAttempt("resource-download-url", ip, { perIp: 300, global: 3_000 }),
  mpAuthService,
  serviceRateLimiter: rateLimiter,
});
const notifySettingsPath = path.join(dataDir, "notify-settings.json");
const notifySecretsPath = path.join(dataDir, "notify-secrets.json");
const notifySecretStore = new AtomicJsonStore({ allowedRoot: dataDir });
const feishuNotify = new FeishuNotifyService({
  readSettings: async () => {
    try {
      return readJsonFile(notifySettingsPath);
    } catch {
      return {};
    }
  },
  writeSettings: async (data) => jsonStore.write(notifySettingsPath, data),
  readSecrets: async () => (fs.existsSync(notifySecretsPath) ? notifySecretStore.readSync(notifySecretsPath) : {}),
  writeSecrets: async (data) => notifySecretStore.write(notifySecretsPath, data, { mode: 0o600 }),
});
const opsAlerts = createOpsAlerts({
  send: (message, options) => feishuNotify.broadcast(message, options),
  log: (state) => console.error(JSON.stringify({ component: "ops-alerts", ...state })),
});
const logAlertWriters = [
  ["log-user", securityLogStore.writer], ["log-admin", accountsStore.writer], ["log-law", lawLogStore.writer],
];
const backupFaults = { job: false, download: false };
function reportBackupOutcome(source, failed) {
  backupFaults[source] = failed;
  // A successful complete job also proves the local download snapshot path.
  // A local-only download cannot clear an outstanding remote job failure.
  if (source === "job" && !failed) backupFaults.download = false;
  opsAlerts.report("backup", backupFaults.job || backupFaults.download);
}
for (const [key, writer] of logAlertWriters) {
  const localAlert = writer.alert;
  writer.alert = (state) => {
    localAlert(state);
    opsAlerts.report(key, true);
  };
}
function reportOpsHealth() {
  for (const [key, writer] of logAlertWriters) opsAlerts.report(key, !writer.health().ok);
  opsAlerts.report("backup", backupFaults.job || backupFaults.download);
}
function submissionHint(rules) {
  const options = (rules || {}).submissionOptions || {};
  if (options.allowCustomCourse === false) {
    return "课程需从已有课程中选择；如发现课程或教师信息有误、缺失，请到「问题反馈」页提交，我们会尽快补充。";
  }
  return "课程与教师名称可直接填写，不存在时会自动创建新的评价条目。";
}

async function notifyModerators(payload = {}) {
  const typeLabels = { "review.pending": payload.pending === false ? "新评价（免审已公开）" : "新评价待审", "feedback.pending": "新反馈待处理", "resource-report": "资源失效反馈", "catalog-course.added": "目录新增课程（网页提交）" };
  const title = typeLabels[payload.type] || "待处理通知";
  const lines = [];
  if (payload.type === "review.pending") {
    lines.push(`**课程**：${payload.title || "-"}`, `**老师**：${payload.teacher || "-"}`, `**评分**：${"★".repeat(Math.max(1, Math.min(5, Number(payload.rating) || 0)))}`, `**内容预览**：${String(payload.content || "").slice(0, 80)}`);
  } else if (payload.type === "feedback.pending") {
    lines.push(`**标题**：${payload.title || "-"}`, `**类型**：${payload.feedbackType || "-"}`, `**内容预览**：${String(payload.content || "").slice(0, 80)}`, ...(payload.resourceRef ? [`**关联资源**：${payload.resourceRef}`] : []));
  } else {
    lines.push(...(payload.lines || ["请登录后台查看。"]));
  }
  const result = await feishuNotify.broadcast({ title, lines });
  if (!result.sent) console.warn(`Feishu notify skipped: ${result.reason || "all bots failed"}`);
  return result;
}
const readPublicBody = readPublicJsonBody;

const serviceAuthStore = new ServiceAuthStore({ store: jsonStore, filePath: path.join(dataDir, "service-keys.json") });
const consumeServiceQuota = (caller) => {
  const quota = Number(caller?.limits?.daily_quota) || 0;
  if (quota <= 0) return true;
  const result = rateLimiter.consume({
    scope: `svc-quota:${caller.id}`.slice(0, 128),
    actorHash: "calls",
    limits: [{ windowMs: 86_400_000, max: quota }],
  });
  return result.allowed === true;
};
const webLoginTickets = createWebLoginService();
const avatarStore = new AvatarStore({ dbPath: runtime.stateDbPath });
const wechatImageModeration = createWechatImageModeration({ appid: process.env.WECHAT_APPID || "", secret: process.env.WECHAT_APPSECRET || "" });
const avatarPublicRoot = `${String(process.env.PUBLIC_RESOURCE_ORIGIN || "https://resources.nkustudy.top").replace(/\/+$/, "")}/avatars/`;
const deleteAvatarObject = r2Client && r2Bucket ? async (key) => {
  await r2Client.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: key }), { abortSignal: AbortSignal.timeout(30_000) });
} : null;
let avatarService = null;
if (r2Client && r2Bucket && wechatImageModeration.configured) {
  avatarService = createAvatarService({
    store: avatarStore,
    moderation: wechatImageModeration,
    putObject: async (key, buffer) => {
      await r2Client.send(new PutObjectCommand({ Bucket: r2Bucket, Key: key, Body: buffer, ContentType: "image/jpeg", CacheControl: "no-store" }), { abortSignal: AbortSignal.timeout(30_000) });
    },
    deleteObject: deleteAvatarObject,
    assertActiveUser: (id) => mpAuthService.assertActiveUser(id),
    publicRoot: avatarPublicRoot,
    rateLimiter,
    sharpImpl: sharp,
  });
}
if (deletionLedger) {
  deletionService = new AccountDeletionService({ auth: mpAuthService, ledger: deletionLedger, store: jsonStore,
    dataDir, tickets: webLoginTickets, orders: donateOrderStore, communitySupport,
    cleanupAvatars: (userId) => avatarService ? avatarService.deleteForUser(userId)
      : cleanupUserAvatars({ store: avatarStore, deleteObject: deleteAvatarObject, userId }),
    invalidate: () => publicApiService.invalidateSnapshot(), audit: (event) => securityLogStore.record(event) });
}

/** 公开端头像上传的 multipart 读取：单文件字段 file，2 MiB 上限。 */
async function readAvatarUpload(req) {
  return await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (code, message, statusCode) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.code = code;
      error.statusCode = statusCode;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.on("data", () => {});
      reject(error);
    };
    try {
      const busboy = Busboy({ headers: req.headers, limits: { files: 1, fileSize: AVATAR_MAX_BYTES + 1, parts: 3 } });
      let buffer = null;
      busboy.on("file", (name, stream) => {
        if (name !== "file") { stream.resume(); return; }
        const chunks = [];
        let size = 0;
        let truncated = false;
        stream.on("limit", () => { truncated = true; });
        stream.on("data", (chunk) => { chunks.push(chunk); size += chunk.length; });
        stream.on("end", () => {
          if (settled) return;
          if (truncated || size > AVATAR_MAX_BYTES) { fail("AVATAR_TOO_LARGE", "图片不能超过 2 MiB。", 413); return; }
          if (size === 0) { fail("AVATAR_INVALID_IMAGE", "缺少文件。", 400); return; }
          settled = true;
          buffer = Buffer.concat(chunks, size);
        });
      });
      busboy.on("error", () => fail("AVATAR_INVALID_IMAGE", "请求格式错误。", 400));
      busboy.on("finish", () => {
        if (settled && buffer) resolve(buffer);
        else if (!settled) fail("AVATAR_INVALID_IMAGE", "缺少文件字段 file。", 400);
      });
      busboy.on("close", () => { if (settled && buffer) resolve(buffer); });
      req.pipe(busboy);
    } catch {
      fail("AVATAR_INVALID_IMAGE", "请求格式错误。", 400);
    }
  });
}
const wxacodeService = createWxacodeService({ appid: process.env.WECHAT_APPID || "", secret: process.env.WECHAT_APPSECRET || "" });
const handlePublicApi = createPublicApiHandler({
  securityLog: securityLogStore,
  phoneVerifier: wechatPhoneVerifier, service: publicApiService, mpAuthService, mpFavoritesService, serviceAuthStore, consumeServiceQuota, notify: notifyModerators, readBody: readPublicBody, clientIp,
  webLoginTickets, wxacode: wxacodeService, webLoginPagePath: "pages/login-confirm/index", wxacodeEnvVersion: process.env.WXACODE_ENV_VERSION || "release",
  avatarService, avatarStore, deletionService, readAvatarUpload: readAvatarUpload, communitySupport, campusNetwork,
  readCommunitySupportBody: (req) => readJsonBody(req, { maxBytes: 4096, rejectReplacementCharacters: true, destroyOnLimit: false }) });

function json(res, status, data) {
  res.__recordSubmissionAudit?.(status);
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function jsonDownload(res, filename, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
    "cache-control": "no-store",
  });
  res.end(body);
}

function defaultBackupSettings() {
  return {
    version: 1,
    updated: today(),
    autoEnabled: true,
    dailyTime: "03:20",
    r2DataBackup: true,
    // 站点数据备份默认在服务器本地留一份。关掉之后，只要有一个异地副本读回校验通过就不在本地保留；
    // 一个都没有通过时仍然落盘，不会因为设置而丢掉唯一的副本。
    keepLocalCopy: true,
    webdavEnabled: false,
    includeSiteData: true,
    includeServerConfig: true,
    includeCourseFiles: true,
    destinations: [],
  };
}

function defaultEditorSettings() {
  return {
    version: 1,
    updated: today(),
    user: {
      toolbar: ["bold", "italic", "strike", "headings", "link", "list", "ordered-list", "check", "quote", "code", "line", "table", "preview", "fullscreen"],
    },
    admin: {
      toolbar: ["bold", "italic", "strike", "headings", "link", "list", "ordered-list", "check", "quote", "code", "line", "table", "preview", "fullscreen", "outline"],
    },
  };
}

function readBackupSecrets() {
  if (!fs.existsSync(backupSecretPath)) return { webdav: {}, encryptionPassword: "" };
  const data = backupSecretStore.readSync(backupSecretPath);
  data.webdav = data.webdav || {};
  return data;
}

async function writeBackupSecrets(data) {
  await backupSecretStore.write(backupSecretPath, data, { mode: 0o600 });
}

function backupSettingsFields(input) {
  // Passwords and client-supplied status flags are never ordinary settings.
  return Object.fromEntries(Object.keys(defaultBackupSettings())
    .filter(key => Object.hasOwn(input || {}, key)).map(key => [key, input[key]]));
}

function readBackupSettings() {
  const defaults = defaultBackupSettings();
  const data = readJsonFile(backupSettingsPath);
  return {
    ...defaults,
    ...backupSettingsFields(data),
    // Legacy ordinary files must not supply password/clearPassword inputs when
    // a later partial save reuses their destinations.
    destinations: Array.isArray(data.destinations) ? data.destinations.map(dest =>
      Object.fromEntries(['id', 'name', 'url', 'username', 'enabled']
        .filter(key => Object.hasOwn(dest, key)).map(key => [key, dest[key]]))) : [],
  };
}

function publicBackupSettings() {
  const settings = readBackupSettings();
  const secrets = readBackupSecrets();
  return {
    ...settings,
    encryptionPasswordConfigured: Boolean(secrets.encryptionPassword),
    destinations: settings.destinations.map((dest) => ({
      id: dest.id,
      name: dest.name,
      url: dest.url,
      username: dest.username || "",
      enabled: dest.enabled !== false,
      passwordConfigured: Boolean(secrets.webdav?.[dest.id]?.password),
    })),
  };
}

async function writeBackupSettingsUnlocked(input) {
  const current = readBackupSettings();
  const secrets = readBackupSecrets();
  const next = {
    ...current,
    ...backupSettingsFields(input),
    updated: today(),
  };
  next.dailyTime = /^\d{2}:\d{2}$/.test(String(next.dailyTime || "")) ? next.dailyTime : "03:20";
  next.destinations = (Array.isArray(input.destinations) ? input.destinations : current.destinations).map((dest) => {
    const id = cleanText(dest.id, 80) || `webdav-${randomBytes(4).toString("hex")}`;
    if (typeof dest.password === "string" && dest.password) {
      secrets.webdav[id] = { ...(secrets.webdav[id] || {}), password: dest.password };
    }
    if (dest.clearPassword) delete secrets.webdav[id];
    return {
      id,
      name: cleanText(dest.name, 120) || "WebDAV",
      url: cleanText(dest.url, 500),
      username: cleanText(dest.username, 160),
      enabled: dest.enabled !== false,
    };
  }).filter((dest) => dest.url);
  if (typeof input.encryptionPassword === "string" && input.encryptionPassword) {
    if (input.encryptionPassword.length < 16) throw Object.assign(new Error("备份加密口令至少需要16个字符。"), { statusCode: 400 });
    secrets.encryptionPassword = input.encryptionPassword;
  }
  if (input.clearEncryptionPassword) secrets.encryptionPassword = "";
  await writeBackupSecrets(secrets);
  await jsonStore.write(backupSettingsPath, next);
  return publicBackupSettings();
}

function writeBackupSettings(input) {
  const operation = backupSettingsQueue.catch(() => {}).then(() => writeBackupSettingsUnlocked(input));
  backupSettingsQueue = operation;
  return operation;
}

function normalizeToolbar(toolbar, defaults) {
  const allowed = [
    "headings",
    "bold",
    "italic",
    "strike",
    "line",
    "quote",
    "list",
    "ordered-list",
    "check",
    "outdent",
    "indent",
    "code",
    "inline-code",
    "insert-after",
    "insert-before",
    "undo",
    "redo",
    "upload",
    "link",
    "table",
    "record",
    "edit-mode",
    "both",
    "preview",
    "fullscreen",
    "outline",
    "code-theme",
    "content-theme",
    "export",
    "devtools",
    "info",
    "help",
    "br",
  ];
  const next = Array.isArray(toolbar) ? toolbar : defaults;
  return [...new Set(next.filter((item) => allowed.includes(item)))];
}

function normalizeEditorSettings(data) {
  const defaults = defaultEditorSettings();
  return {
    version: Number(data.version || 1),
    updated: today(),
    user: {
      toolbar: normalizeToolbar(data.user?.toolbar, defaults.user.toolbar),
    },
    admin: {
      toolbar: normalizeToolbar(data.admin?.toolbar, defaults.admin.toolbar),
    },
  };
}

function readEditorSettings() {
  return normalizeEditorSettings(readJsonFile(editorSettingsPath));
}

function publicEditorSettings() {
  return readEditorSettings();
}

async function writeEditorSettings(data) {
  const next = normalizeEditorSettings(data || {});
  await jsonStore.write(editorSettingsPath, next);
  return next;
}

function backupData(scope = "all") {
  const createdAt = nowIso();
  const safeConfig = {
    publicDir,
    adminHost: host,
    adminPort: port,
    r2Bucket: r2Bucket || "",
    r2Prefix,
    r2Configured: Boolean(r2Client && r2Bucket),
    note: "Partial exports exclude account credentials. Recoverable account data is included only in the encrypted complete backup.",
  };
  const data = {
    ok: true,
    scope,
    complete: false,
    note: "Partial content export only; use scope=all for a recoverable encrypted runtime backup.",
    createdAt,
    config: safeConfig,
  };
  const manifest = () => cleanManifestResources(jsonStore.readSync(manifestPath));
  const pages = () => ({
    about: readAbout(),
    home: readHome(),
    guides: readGuides(),
    participate: readParticipate(),
    links: readLinks(),
    footer: readFooter(),
  });
  if (scope === "all" || scope === "manifest") data.manifest = manifest();
  if (scope === "all" || scope === "reviews") data.reviews = readReviews();
  if (scope === "all" || scope === "feedback") data.feedback = readFeedback();
  if (scope === "all" || scope === "pages") data.pages = pages();
  if (scope === "all" || scope === "stats") data.visitStats = readVisitStats();
  if (scope === "all" || scope === "config") data.editorSettings = readEditorSettings();
  if (!["all", "manifest", "reviews", "feedback", "pages", "stats", "config"].includes(scope)) {
    return null;
  }
  return data;
}

function webdavHeaders(dest, extra = {}) {
  const headers = { ...extra };
  const secrets = readBackupSecrets();
  const password = dest.password || secrets.webdav?.[dest.id]?.password || "";
  if (dest.username || password) {
    headers.authorization = `Basic ${Buffer.from(`${dest.username || ""}:${password}`).toString("base64")}`;
  }
  return headers;
}

function webdavUrl(dest, relativePath = "") {
  const base = String(dest.url || "").replace(/\/+$/, "") + "/";
  const encoded = normalizeKey(relativePath).split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return base + encoded;
}

async function webdavRequest(dest, method, relativePath, options = {}) {
  if (process.env.NODE_ENV === "production" && new URL(dest.url).protocol !== "https:") throw new Error("生产WebDAV备份必须使用HTTPS。");
  const response = await fetch(webdavUrl(dest, relativePath), {
    redirect: "error",
    signal: options.signal || AbortSignal.timeout(30000),
    method,
    headers: webdavHeaders(dest, options.headers || {}),
    body: options.body,
    duplex: options.body ? "half" : undefined,

  });
  return response;
}

async function testWebdavDestination(dest) {
  // 连接测试的结果一律作为普通结果返回（路由按 ok 与否回 200 / 400）：地址缺失、网络不通、超时都是“测试未通过”，
  // 不是服务器错误，不应落到 500 和错误告警里。
  if (!dest?.url) return { ok: false, error: "WebDAV URL is required." };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    let response = await webdavRequest(dest, "PROPFIND", "", {
      headers: { depth: "0" },
      signal: controller.signal,
    });
    if (response.status === 405) {
      response = await webdavRequest(dest, "HEAD", "", { signal: controller.signal });
    }
    const ok = [200, 207, 301, 302].includes(response.status);
    return {
      ok,
      status: response.status,
      statusText: response.statusText,
      message: ok ? "WebDAV 连接正常。" : `WebDAV 返回 ${response.status} ${response.statusText || ""}`.trim(),
    };
  } catch (error) {
    return { ok: false, error: error?.name === "AbortError" ? "WebDAV 连接超时（15 秒）。" : `WebDAV 连接失败：${error?.cause?.code || error?.message || error}` };
  } finally {
    clearTimeout(timer);
  }
}

function refuseRedirect(code) { throw Object.assign(new Error(code), { code }); }

// 主机名解析出来是不是公网地址：字面量直接判断，域名取系统解析到的地址。解析不了按不安全算。
async function isPublicHost(hostname) {
  const literal = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(literal)) return !isPrivateAddress(literal);
  try {
    const found = await dns.promises.lookup(literal);
    return !isPrivateAddress(found.address);
  } catch {
    return false;
  }
}

// 读回时 WebDAV 服务端可能把下载 302 到另一台下载主机（123 云盘就是这样），所以读回不能一概拒绝跳转：
// 最多跟随 3 次，不允许降到非 https（测试环境的 http 只许同协议），跳到别的源时不带口令，
// 生产环境还不跟着去访问本机或内网地址（后台接口就在本机）。
async function followWebdavRedirects(dest, relativePath, open) {
  if (process.env.NODE_ENV === "production" && new URL(dest.url).protocol !== "https:") throw new Error("生产WebDAV备份必须使用HTTPS。");
  const origin = new URL(dest.url).origin;
  let url = webdavUrl(dest, relativePath);
  for (let hop = 0; hop < 4; hop += 1) {
    const target = new URL(url);
    const response = await open(url, target.origin === origin ? webdavHeaders(dest) : {});
    const location = typeof response.headers.get === "function" ? response.headers.get("location") : response.headers.location;
    if (![301, 302, 303, 307, 308].includes(response.status ?? response.statusCode) || !location) return response;
    if (response.body?.cancel) await response.body.cancel().catch(() => {});
    response.destroy?.();
    const next = new URL(location, url);
    if (next.protocol !== target.protocol && next.protocol !== "https:") return refuseRedirect("BACKUP_REDIRECT_REFUSED");
    if (process.env.NODE_ENV === "production" && !(await isPublicHost(next.hostname))) return refuseRedirect("BACKUP_REDIRECT_REFUSED");
    url = next.href;
  }
  return refuseRedirect("BACKUP_REDIRECT_LIMIT");
}

// 小文件读回（正文整体取回）；大文件的读回用 webdavOpenFile，正文以流返回。
const webdavResponse = (dest, relativePath, { timeoutMs = 30000 } = {}) =>
  followWebdavRedirects(dest, relativePath, (url, headers) => fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers }));
const webdavOpenFile = (dest, relativePath, { timeoutMs = 30000 } = {}) =>
  followWebdavRedirects(dest, relativePath, (url, headers) => openTransfer(url, { headers, timeoutMs }));

async function ensureWebdavDirs(dest, relativePath, ensured = new Set()) {
  const parts = normalizeKey(path.posix.dirname(relativePath)).split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    // 一次课程文件同步里成千上万个对象共用少数几个目录，建过的不再重复请求。
    if (ensured.has(current)) continue;
    const response = await webdavRequest(dest, "MKCOL", current);
    if (![200, 201, 204, 405, 409].includes(response.status)) {
      throw new Error(`WebDAV MKCOL failed for ${current}: ${response.status}`);
    }
    ensured.add(current);
  }
}

const localBackupDirectory = () => path.join(dataDir, "private-backups");

// keepLocal 为假时只在内存里生成加密备份（文件名、字节、摘要），不往服务器本地写；
// 调用方在异地副本验证之后再决定要不要落盘。
async function createCompleteBackup({ includeServerConfig = true, keepLocal = true } = {}) {
  const password = readBackupSecrets().encryptionPassword;
  if (!password || password.length < 16) throw Object.assign(new Error("请先设置至少16位备份加密口令。"), { statusCode: 503 });
  return snapshotGate.capture(async () => {
    await r2MutationQueue.queue.catch(() => {});
    await drainJsonWrites();
    const extraFiles = { "admin-secret": secretPath };
    if (fs.existsSync(backupSecretPath)) extraFiles["backup-secrets.json"] = backupSecretPath;
    if (process.env.NODE_ENV === "production" && includeServerConfig) {
      extraFiles["admin.env"] = process.env.BACKUP_ENV_FILE || "/etc/nkustudy/admin.env";
      extraFiles["Caddyfile"] = process.env.BACKUP_CADDY_FILE || "/etc/caddy/Caddyfile";
      extraFiles["nkustudy-admin.service"] = process.env.BACKUP_SERVICE_FILE || "/etc/systemd/system/nkustudy-admin.service";
    }
    const snapshot = captureRuntime({ db: accountsStore.db, dataDir, extraFiles, deletionLedger,
      requiredFiles: ["manifest.json", "about.json", "home.json", "participate.json", "links.json", "footer.json", "reviews.json", "feedback.json", "visit-stats.json", "editor-settings.json", "backup-settings.json"] });
    const archive = encryptBackup(snapshot, password);
    const saved = keepLocal ? writeEncryptedBackup({ ...archive, password, directory: localBackupDirectory() }) : null;
    return { ...archive, file: saved?.file ?? null };
  });
}

// 不留本地副本时，因为异地一个都没验证通过才落盘的那几份，把文件名记在这个清单里；
// 等哪一次异地副本验证通过了，只删清单里记下的、命名符合规则的那几个文件，不碰其它本地备份。
const offlineRetainedPath = path.join(dataDir, "private-backups", ".offline-retained.json");

function readOfflineRetained() {
  try {
    const data = JSON.parse(fs.readFileSync(offlineRetainedPath, "utf8"));
    return Array.isArray(data?.files) ? data.files.filter((name) => typeof name === "string" && ENCRYPTED_BACKUP_NAME.test(name)) : [];
  } catch { return []; }
}

async function retainOfflineLocally(archive, password) {
  const saved = writeEncryptedBackup({ name: archive.name, bytes: archive.bytes, password, directory: localBackupDirectory() });
  await jsonStore.write(offlineRetainedPath, { version: 1, files: [...new Set([...readOfflineRetained(), archive.name])] }, { mode: 0o600 });
  return saved;
}

async function clearOfflineRetained() {
  const names = readOfflineRetained();
  for (const name of names) fs.rmSync(path.join(localBackupDirectory(), name), { force: true });
  await jsonStore.write(offlineRetainedPath, { version: 1, files: [] }, { mode: 0o600 });
  return names.length;
}

const courseFileSyncLedgerPath = path.join(dataDir, "course-file-sync.json");

function ledgerDestinations(section) {
  return section && typeof section === "object" && !Array.isArray(section) ? section : {};
}

function readCourseFileSyncLedger() {
  try {
    const data = JSON.parse(fs.readFileSync(courseFileSyncLedgerPath, "utf8"));
    if (data && typeof data === "object" && Array.isArray(data.destinations) === false && typeof data.destinations === "object" && data.destinations) {
      // failures 是后来加的一节（记每个对象连续失败了几次）；旧账本没有它，从空的开始。
      return { ...data, failures: ledgerDestinations(data.failures) };
    }
  } catch { /* missing or invalid ledger starts empty */ }
  return { version: 1, updated: today(), destinations: {}, failures: {} };
}

// 账本不是秘密，用普通的数据文件存储器写。口令文件的存储器只允许写口令文件所在的目录，
// 口令文件不在数据目录里时（主站就是这样），用它写账本会被拒绝。
async function writeCourseFileSyncLedger(ledger) {
  await jsonStore.write(courseFileSyncLedgerPath, { ...ledger, updated: today() }, { mode: 0o600 });
}

// 同一个对象连续失败这么多次之后就不再重试（文件变了会重新计数）：远端可能有单个文件大小之类的限制，
// 不能让几个传不上去的文件每晚占满带宽、挡住排在后面的文件。
const COURSE_SYNC_MAX_ATTEMPTS = 3;

async function copyCourseObjectToWebdav(dest, object, { size, ensuredDirs }) {
  const relative = `course-files/${object.Key}`;
  const timeoutMs = transferTimeoutMs(size);
  // 先建目录再取对象：目录建不成时不必打开对象存储的连接。
  await ensureWebdavDirs(dest, relative, ensuredDirs);
  const remote = await r2Client.send(new GetObjectCommand({ Bucket: r2Bucket, Key: object.Key }));
  const source = typeof remote.Body?.pipe === "function" ? remote.Body : Readable.fromWeb(remote.Body.transformToWebStream());
  return verifiedUploadStream({
    source,
    put: async (stream) => {
      const response = await openTransfer(webdavUrl(dest, relative), { method: "PUT", headers: webdavHeaders(dest), byteLength: size, source: stream, timeoutMs });
      response.resume();
      await new Promise((resolve) => { response.once("end", resolve); response.once("close", resolve); response.once("error", resolve); });
      if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`WebDAV PUT ${response.statusCode}`);
    },
    get: async () => {
      const response = await webdavOpenFile(dest, relative, { timeoutMs });
      if (response.statusCode !== 200) { response.destroy(); throw new Error(`WebDAV GET ${response.statusCode}`); }
      return response;
    },
  });
}

// Incremental course-file sync: skip objects whose R2 size+etag already matches the
// per-destination ledger, stream and read-back the rest one by one, and record each
// success right away so an interrupted run resumes where it stopped.
// 单个对象失败不影响其余对象；到 deadline 还没轮到的留到下一次。
async function syncCourseFilesToWebdav(dest, { deadline = null } = {}) {
  if (!r2Client || !r2Bucket) throw new Error("Course object backup requested without source configuration");
  const ledger = readCourseFileSyncLedger();
  const known = ledgerDestinations(ledgerDestinations(ledger.destinations)[dest.id]);
  const earlier = ledgerDestinations(ledgerDestinations(ledger.failures)[dest.id]);
  const objects = (await listR2Objects(`${r2Prefix}/`)).filter(item => item.Key && !isOpenListPlaceholder(item.Key));
  const stats = { total: objects.length, uploaded: 0, skipped: 0, failed: 0, deferred: 0, abandoned: 0 };
  const next = {}, failures = {};
  const ensuredDirs = new Set();
  const persist = async () => {
    ledger.destinations[dest.id] = next;
    ledger.failures[dest.id] = failures;
    await writeCourseFileSyncLedger(ledger);
  };
  for (const object of objects) {
    const fingerprint = { size: Number(object.Size ?? 0), etag: String(object.ETag || "").replace(/^"|"$/g, "") };
    const same = (record) => record && record.size === fingerprint.size && record.etag === fingerprint.etag;
    if (same(known[object.Key])) { next[object.Key] = fingerprint; stats.skipped++; continue; }
    if (same(earlier[object.Key]) && earlier[object.Key].attempts >= COURSE_SYNC_MAX_ATTEMPTS) {
      failures[object.Key] = earlier[object.Key]; stats.abandoned++; continue;
    }
    if (deadline !== null && Date.now() >= deadline) { stats.deferred++; continue; }
    try {
      await copyCourseObjectToWebdav(dest, object, { size: fingerprint.size, ensuredDirs });
      next[object.Key] = fingerprint;
      stats.uploaded++;
    } catch {
      failures[object.Key] = { ...fingerprint, attempts: same(earlier[object.Key]) ? earlier[object.Key].attempts + 1 : 1 };
      stats.failed++;
    }
    await persist();
  }
  await persist();
  return stats;
}

function normalizeBackupParts(parts, settings) {
  // Manual runs may pass a one-shot { parts } override; scheduled runs use stored settings.
  const source = parts && typeof parts === "object" ? parts : {};
  const pick = (value, fallback) => (typeof value === "boolean" ? value : fallback);
  const effective = {
    siteData: pick(source.siteData, settings.includeSiteData !== false),
    serverConfig: pick(source.serverConfig, settings.includeServerConfig !== false),
    courseFiles: pick(source.courseFiles, settings.includeCourseFiles !== false),
  };
  if (!effective.siteData && !effective.courseFiles) {
    const error = new Error("至少选择一项备份内容。");
    error.statusCode = 400;
    error.code = "BACKUP_PARTS_REQUIRED";
    throw error;
  }
  return effective;
}

async function runBackupJob({ manual = false, parts = null } = {}) {
  if (backupRunning) return { ok: false, complete: false, code: "BACKUP_BUSY", error: "Backup is already running." };
  backupRunning = true;
  const summary = { ok: false, complete: false, manual, startedAt: nowIso(), local: null, r2: [], webdav: [], errors: [], error: "" };
  // 站点数据备份已经生成、还没决定要不要在服务器本地保留的那一份（设置是“不留本地”时才会有）。
  let pendingLocal = null;
  // 这次的站点数据备份有没有至少一个异地副本通过了读回校验。
  let runtimeOffsite = false;
  let settings = null;
  // 中途抛出的错误原文：接口对这类失败一直原样返回（例如“至少选择一项备份内容。”）。
  let thrown = "";
  try {
    settings = readBackupSettings();
    const effectiveParts = normalizeBackupParts(parts, settings);
    summary.parts = effectiveParts;
    const destinations = (settings.destinations || []).filter(dest => dest.enabled !== false && dest.url);
    if (settings.webdavEnabled && !destinations.length) summary.errors.push("WebDAV enabled without a destination");
    if (effectiveParts.siteData) {
      const keepLocalCopy = settings.keepLocalCopy !== false;
      const backup = await createCompleteBackup({ includeServerConfig: effectiveParts.serverConfig, keepLocal: keepLocalCopy });
      if (keepLocalCopy) summary.local = { filename: backup.name, sha256: backup.sha256, verified: true };
      else pendingLocal = backup;
      if (settings.r2DataBackup) {
        try {
          summary.r2.push(await uploadPrivateR2Backup({ bytes: backup.bytes, filename: backup.name }));
        } catch (error) {
          // R2 没传上去不拦着后面的 WebDAV：多一个可用副本是一个。
          summary.r2.push({ verified: false });
          summary.errors.push(error.message);
        }
      }
      if (settings.webdavEnabled) {
        const relative = `runtime-backups/${backup.name}`;
        // 时限按大小算：出口带宽很小的服务器上，固定 30 秒连一份日常备份都传不完。
        const timeoutMs = transferTimeoutMs(backup.bytes.length);
        for (const dest of destinations) {
          const entry = { id: dest.id, verified: false };
          try {
            await verifiedUpload(backup.bytes, {
              put: async bytes => { await ensureWebdavDirs(dest, relative); const result = await webdavRequest(dest, "PUT", relative, { body: bytes, signal: AbortSignal.timeout(timeoutMs) }); if (!result.ok) throw new Error(`WebDAV PUT ${result.status}`); },
              get: async () => { const result = await webdavResponse(dest, relative, { timeoutMs }); if (result.status !== 200) { await result.body?.cancel().catch(() => {}); throw new Error(`WebDAV GET ${result.status}`); } return Buffer.from(await result.arrayBuffer()); },
            });
            entry.verified = true;
          } catch { summary.errors.push(`WebDAV destination ${dest.id}: upload/readback failed`); }
          summary.webdav.push(entry);
        }
      }
      runtimeOffsite = summary.r2.some(item => item.verified === true) || summary.webdav.some(item => item.verified === true);
    }
    if (effectiveParts.courseFiles && settings.webdavEnabled && destinations.length) {
      // 只同步课程文件时没有站点数据上传的结果，每个目的地先都算通过；同步本身抛错才标成未通过。
      if (summary.webdav.length === 0) summary.webdav.push(...destinations.map(dest => ({ id: dest.id, verified: true, runtimeSkipped: true })));
      const pending = summary.webdav.filter(entry => entry.verified);
      const deadlines = courseSyncDeadlines(pending.length, { manual });
      for (const [index, entry] of pending.entries()) {
        try {
          entry.courseFiles = await syncCourseFilesToWebdav(destinations.find(dest => dest.id === entry.id), { deadline: deadlines[index] });
        } catch {
          if (entry.runtimeSkipped) entry.verified = false;
          summary.errors.push(`WebDAV destination ${entry.id}: course sync failed`);
        }
      }
    }
    summary.ok = summary.errors.length === 0;
    summary.complete = summary.ok;
  } catch (error) {
    if (error.code === "BACKUP_BUSY") summary.code = "BACKUP_BUSY";
    summary.errors.push(error.message);
    thrown = error.message;
  } finally {
    backupRunning = false;
  }
  // 服务器本地留不留这份站点数据备份：设置是“不留”，并且这次的异地副本已有读回校验通过的，才不落盘；
  // 其它情况（设置是“留”、或者异地一个都没有通过、或者中途出错）都落盘。
  if (pendingLocal && !runtimeOffsite) {
    try {
      const password = readBackupSecrets().encryptionPassword;
      const saved = await retainOfflineLocally(pendingLocal, password);
      summary.local = { filename: path.basename(saved.file), sha256: saved.sha256, verified: true, retainedBecause: "no off-site copy verified" };
    } catch (error) {
      summary.errors.push(error.message);
    }
  } else if (pendingLocal) {
    summary.localSkipped = true;
  }
  // 不留本地时，先前因为异地失败才留下的那几份，这时一并从服务器删掉。
  if (settings?.keepLocalCopy === false && runtimeOffsite) {
    try {
      summary.offlineRetainedRemoved = await clearOfflineRetained();
    } catch (error) {
      summary.errors.push(error.message);
    }
  }
  summary.ok = summary.errors.length === 0;
  summary.complete = summary.ok;
  if (!summary.ok) summary.error = thrown || `备份未完整完成（${summary.errors.join("；")}），请核对远端上传和读回。`;
  summary.externalAssetsIncluded = false;
  summary.finishedAt = nowIso();
  reportBackupOutcome("job", !summary.complete);
  return summary;
}

function currentShanghaiTime() {
  const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return {
    date: shifted.toISOString().slice(0, 10),
    time: shifted.toISOString().slice(11, 16),
  };
}

async function uploadPendingAuditArchive() {
  // Local verified archives are authoritative throughout retention. Off-site
  // copies are included in the encrypted complete backup, never the public bucket.
  return { localRetained: true };
}

let lastDigestDate = "";

async function runDailyDigest() {
  const beijingDay = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const beijingMinute = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(11, 16);
  if (lastDigestDate === beijingDay || beijingMinute < "21:00") return;
  const described = await feishuNotify.describe().catch(() => ({ bots: [] }));
  const digestBots = (described.bots || []).filter((bot) => bot.enabled && (bot.purposes || []).includes("digest"));
  if (!digestBots.length) {
    lastDigestDate = beijingDay;
    return;
  }
  const reviewData = readReviews();
  const feedbackData = readFeedback();
  const day = beijingDay;
  const newReviews = (reviewData.reviews || []).filter((review) => String(review.createdAt || "").slice(0, 10) === day).length;
  const pendingReviews = (reviewData.reviews || []).filter((review) => String(review.status || "pending") === "pending" && !review.hidden).length;
  const newFeedback = (feedbackData.items || []).filter((item) => String(item.createdAt || "").slice(0, 10) === day).length;
  const openFeedback = (feedbackData.items || []).filter((item) => !item.hidden && ["open", "processing"].includes(item.handlingStatus || "open")).length;
  const mpOverview = mpAuthService.adminOverview({ dayStartMs: Date.parse(`${day}T00:00:00+08:00`) });
  lastDigestDate = beijingDay;
  await feishuNotify.broadcast({
    title: "NKUStudy 每日汇总",
    lines: [
      `**日期**：${day}`,
      `**今日新增评价**：${newReviews} 条（待审累计 ${pendingReviews}）`,
      `**今日新增反馈**：${newFeedback} 条（待处理累计 ${openFeedback}）`,
      `**今日登录用户**：${mpOverview.logins_since} 次（总用户 ${mpOverview.total}）`,
    ],
  }, { purpose: "digest" }).catch(() => {});
}

function startDigestScheduler() {
  setInterval(() => {
    runDailyDigest().catch(() => {});
  }, 5 * 60 * 1000).unref();
}

let scheduledBackupFailure = null;

function startBackupScheduler() {
  setInterval(async () => {
    const now = currentShanghaiTime();
    try {
      const settings = readBackupSettings();
      if (!settings.autoEnabled || Date.now() < nextBackupRetryAt) return;
      if (now.date === lastAutoBackupDate) return;
      if (now.time < settings.dailyTime) return;
      // 今天已经失败过、又过了重试窗口：不再重试，等第二天的计划时间（告警状态保持为故障）。
      if (scheduledBackupFailure?.date === now.date && !scheduledBackupShouldRetry({ firstFailure: scheduledBackupFailure.at })) {
        lastAutoBackupDate = now.date;
        nextBackupRetryAt = 0;
        console.error("Scheduled backup incomplete; retry window closed, next attempt tomorrow");
        return;
      }
      const result = await runBackupJob({ manual: false });
      if (result.code === "BACKUP_BUSY") return;
      if (!result.ok) throw new Error("Backup incomplete; inspect local backup and destination status");
      lastAutoBackupDate = now.date;
      nextBackupRetryAt = 0;
      scheduledBackupFailure = null;
    } catch (error) {
      // 没完成就一小时后重试，但只在重试窗口内：主站服务器的出口带宽很小，不在白天反复重传。
      if (scheduledBackupFailure?.date !== now.date) scheduledBackupFailure = { date: now.date, at: Date.now() };
      nextBackupRetryAt = Date.now() + 60 * 60 * 1000;
      reportBackupOutcome("job", true);
      console.error(`Scheduled backup failed; retry in one hour: ${error.message}`);
    }
  }, 60 * 1000);
}

const readBody = readJsonBody;
const adminCookieName = "__Host-nkustudy_admin";

function cookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(value.join("="));
      } catch {
        return "";
      }
    }
  }
  return "";
}

function prepareChangeAudit(req) {
  for (const change of req.__audit.changes || []) {
    change.eventId = accountsStore.begin({ username: req.__adminAccount.username, action: `content.${change.operation}`,
      target: `${req.__audit.objectType}:${change.id}`, method: req.method, path: new URL(req.url, adminOrigin).pathname,
      detail: JSON.stringify({ request: req.__audit.eventId, fields: change.fields, states: change.states }),
      ip: clientIp(req), userAgent: req.headers["user-agent"] || "" });
  }
}

function attachAdminAudit(req, res, url) {
  const identity = sessionStore.lookup(cookie(req, adminCookieName));
  const account = identity?.username ? accountsStore.getByUsername(identity.username) : null;
  const event = req.__audit = { action: `${req.method} ${url.pathname}`, target: "", summary: {} };
  const base = { username: account?.username || "unknown", action: event.action, method: req.method,
    path: url.pathname, ip: clientIp(req), userAgent: req.headers["user-agent"] || "" };
  if (url.pathname.startsWith("/admin-api/law-")) event.summary = queryAuditMetadata(url, secret);
  if (url.pathname === "/admin-api/backup") event.summary.scope = ["all", "manifest", "reviews", "feedback", "pages", "stats", "config"].includes(url.searchParams.get("scope") || "all") ? url.searchParams.get("scope") || "all" : "invalid";
  event.eventId = accountsStore.begin({ ...base, detail: JSON.stringify(event.summary) });
  const writeHead = res.writeHead.bind(res);
  let recorded = false;
  res.writeHead = (status, ...args) => {
    if (!recorded) {
      recorded = true;
      const actor = req.__adminAccount?.username || base.username;
      if (["/admin-api/law-query", "/admin-api/law-export"].includes(url.pathname)) {
        recordLawResponseAudit({ accountsStore, lawLogStore, base, event, actor, status,
          queryType: event.summary.scope, exported: url.pathname.endsWith("export") });
      } else {
        const detail = JSON.stringify({ outcome: status >= 500 ? "error" : status >= 400 ? "rejected" : "ok", ...event.summary });
        accountsStore.audit({ ...base, username: actor, action: event.action, status, target: event.target, detail, eventId: event.eventId });
        for (const change of event.changes || []) accountsStore.audit({ ...base, eventId: change.eventId, username: actor, action: `content.${change.operation}`, status,
          target: `${event.objectType}:${change.id}`, detail: JSON.stringify({ request: event.eventId, applied: status < 400, fields: change.fields, states: change.states }) });
      }
    }
    return writeHead(status, ...args);
  };
}

function requireAuth(req, res) {
  const token = cookie(req, adminCookieName);
  const identity = sessionStore.lookup(token);
  if (!identity?.username) {
    json(res, 401, { ok: false, error: "Unauthorized" });
    return null;
  }
  const account = accountsStore.getByUsername(identity.username);
  if (!account || !account.enabled) {
    sessionStore.revoke(token);
    json(res, 401, { ok: false, error: "Unauthorized" });
    return null;
  }
  req.__adminAccount = account;
  return account;
}

function requirePermission(req, account, permission, res) {
  if (hasAdminPermission(account, permission)) return true;
  json(res, 403, { ok: false, error: "没有执行该操作的权限。" });
  req.resume();
  return false;
}

/** Public contributions share the same server-side identity boundary as v1. */
function requirePhoneVerifiedUgcUser(req, res, ip) {
  try { return requirePhoneVerifiedUser(mpAuthService, req); }
  catch (error) {
    if (!(error instanceof PublicApiError)) throw error;
    if (req.__userEvent) {
      req.__userEvent.userId = error.userId || req.__userEvent.userId;
      req.__userEvent.code = error.code;
    }
    json(res, error.statusCode, { ok: false, error: error.message, code: error.code });
    req.resume();
    return null;
  }
}

// One outcome per legacy submission, including returns before content is stored.
// Only server-selected metadata belongs here; never copy complaint text/URLs.
function attachSubmissionAudit(req, res, url) {
  const method = req.method;
  const pathname = url.pathname;
  if (method !== "POST" || !["/review-api/submit", "/feedback-api/submit", "/feedback-api/report"].includes(pathname)) return;
  const review = url.pathname === "/review-api/submit";
  const event = req.__userEvent = {
    action: review ? "review.submit" : pathname === "/feedback-api/report" ? "report.submit" : "feedback.submit",
    userId: mpAuthService.auditUserId(authorizationOf(req)),
    targetType: review ? "review" : "feedback", targetId: "", result: "ok", code: "",
  };
  event.eventId = securityLogStore.begin({ ...event, path: url.pathname, ip: clientIp(req), userAgent: req.headers["user-agent"] || "" });
  let recorded = false;
  res.__recordSubmissionAudit = (status) => {
    if (recorded) return;
    recorded = true;
    const code = /^[A-Z0-9_]{1,80}$/.test(event.code) ? event.code : `HTTP_${status}`;
    securityLogStore.record({
      eventId: event.eventId, userId: event.userId, action: event.action,
      targetType: event.targetType, targetId: event.targetId,
      path: url.pathname, ip: clientIp(req), userAgent: req.headers["user-agent"] || "",
      result: status >= 500 ? "error" : status >= 400 ? "rejected" : event.result,
      detail: `status=${status} code=${code}`,
    });
  };
}

function requireAdminMutationProvenance(req, res, url) {
  const origin = String(req.headers.origin || "");
  const fetchSite = String(req.headers["sec-fetch-site"] || "");
  if (origin !== adminOrigin || (fetchSite && fetchSite !== "same-origin") || req.headers["x-nkustudy-admin-request"] !== "1") {
    json(res, 403, { ok: false, error: "Admin request origin could not be verified." });
    req.resume();
    return false;
  }
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  const multipartPaths = url.pathname === "/admin-api/upload" || url.pathname === "/admin-api/content-images";
  const expected = multipartPaths ? "multipart/form-data" : "application/json";
  if (!contentType.startsWith(expected)) {
    json(res, 415, { ok: false, error: `Content-Type must be ${expected}.` });
    req.resume();
    return false;
  }
  return true;
}

function normalizeKey(value) {
  return value
    .replaceAll("\\", "/")
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

function objectKey(...parts) {
  return normalizeKey(parts.filter(Boolean).join("/"));
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function nowIso() {
  return new Date().toISOString();
}

function localDay(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function courseSnapshot(course) {
  const copy = JSON.parse(JSON.stringify(course || {}));
  delete copy.updated;
  return JSON.stringify(copy);
}

function preserveUnchangedCourseDates(nextManifest, currentManifest) {
  if (!currentManifest) return nextManifest;
  const currentByUid = new Map((currentManifest.courses || []).filter((course) => course.uid).map((course) => [course.uid, course]));
  const currentById = new Map((currentManifest.courses || []).map((course) => [course.id, course]));
  const currentByBasePath = new Map((currentManifest.courses || []).map((course) => [strictR2BasePath(course.basePath), course]));
  for (const course of nextManifest.courses || []) {
    const previous = currentByUid.get(course.uid) || currentById.get(course.id) || currentByBasePath.get(strictR2BasePath(course.basePath));
    if (!previous) {
      course.updated = course.updated || today();
      continue;
    }
    course.updated = courseSnapshot(previous) === courseSnapshot(course) ? previous.updated : today();
  }
  return nextManifest;
}

function readJsonFile(filePath) {
  return jsonStore.readSync(filePath);
}

function defaultVisitStats() {
  return {
    version: 1,
    updatedAt: nowIso(),
    total: 0,
    days: {},
    pages: {},
    visitors: {},
  };
}

function normalizeVisitStats(stats) {
  stats.total = Number(stats.total || 0);
  stats.days = stats.days && typeof stats.days === "object" ? stats.days : {};
  stats.pages = stats.pages && typeof stats.pages === "object" ? stats.pages : {};
  stats.visitors = stats.visitors && typeof stats.visitors === "object" ? stats.visitors : {};
  for (const visitor of Object.values(stats.visitors)) {
    if (visitor?.ip && !visitor.actorHash) visitor.actorHash = ipHash(visitor.ip);
  }
  return stats;
}

function readVisitStats() {
  return normalizeVisitStats(readJsonFile(visitStatsPath));
}

function publicVisitStats(stats = readVisitStats()) {
  const day = localDay();
  return {
    total: stats.total,
    today: Number(stats.days[day] || 0),
    updatedAt: stats.updatedAt || "",
    startedAt: readFooter().startedAt,
  };
}

function visitKey(req) {
  const ua = req.headers["user-agent"] || "";
  return createHmac("sha256", secret).update(`${clientIp(req)}|${ua}`).digest("hex").slice(0, 32);
}

function userAgentHash(req) {
  return createHmac("sha256", secret).update(String(req.headers["user-agent"] || "")).digest("hex").slice(0, 16);
}

function cleanVisitPath(value) {
  let pathname = "/";
  try {
    pathname = new URL(String(value || "/"), "https://nkustudy.top").pathname;
  } catch {
    pathname = "/";
  }
  if (pathname.startsWith("/admin") || pathname.startsWith("/admin-api") || pathname.startsWith("/visit-api")) return "";
  // 小程序端上报：接受 /mp/<页面名>（小写字母/数字/中划线），其余 /mp/ 路径归入 /mp/other。
  if (/^\/mp\/[a-z0-9-]{1,32}$/.test(pathname)) return pathname;
  if (pathname.startsWith("/mp/")) return "/mp/other";
  pathname = pathname.replace(/\/+$/, "") || "/";
  const fixed = new Set(["/", "/about", "/feedback", "/friends", "/participate", "/reviews", "/courses", "/map", "/guides", "/announcements", "/donate", "/privacy"]);
  if (fixed.has(pathname)) return pathname;
  if (/^\/courses\/[^/]+$/.test(pathname)) return "/courses/:id";
  if (/^\/guides\/[^/]+$/.test(pathname)) return "/guides/:id";
  if (pathname === "/reviews/detail") return pathname;
  return "/__unknown__";
}

async function recordVisit(req, pagePath) {
  const pathname = cleanVisitPath(pagePath);
  const summary = publicVisitStats();
  if (!pathname) return { counted: false, ...summary };
  const key = visitKey(req);
  const now = Date.now();
  let counted = false;
  const stats = await jsonStore.update(visitStatsPath, (current) => {
    normalizeVisitStats(current);
    const previous = current.visitors[key]?.lastSeen || 0;
    const cutoff = now - 24 * 60 * 60 * 1000;
    for (const [visitorKey, visitor] of Object.entries(current.visitors)) {
      if (Number(visitor?.lastSeen || 0) < cutoff) delete current.visitors[visitorKey];
    }
    current.visitors[key] = { ip: clientIp(req), actorHash: ipHash(clientIp(req)), userAgentHash: userAgentHash(req), lastSeen: now };
    const visitorEntries = Object.entries(current.visitors);
    if (visitorEntries.length > visitVisitorCap) {
      visitorEntries.sort((a, b) => Number(a[1]?.lastSeen || 0) - Number(b[1]?.lastSeen || 0));
      for (const [visitorKey] of visitorEntries.slice(0, visitorEntries.length - visitVisitorCap)) delete current.visitors[visitorKey];
    }
    if (now - Number(previous || 0) >= visitDedupMs) {
      counted = true;
      const day = localDay();
      current.total += 1;
      current.days[day] = Number(current.days[day] || 0) + 1;
      current.pages[pathname] ??= { total: 0, days: {} };
      current.pages[pathname].total = Number(current.pages[pathname].total || 0) + 1;
      current.pages[pathname].days[day] = Number(current.pages[pathname].days[day] || 0) + 1;
    }
    const retainedDays = Object.keys(current.days).sort().slice(-visitHistoryDays);
    current.days = Object.fromEntries(retainedDays.map((day) => [day, current.days[day]]));
    for (const page of Object.values(current.pages)) {
      const pageDays = Object.keys(page.days || {}).sort().slice(-visitHistoryDays);
      page.days = Object.fromEntries(pageDays.map((day) => [day, page.days[day]]));
    }
    current.updatedAt = nowIso();
    return current;
  });
  return { counted, ...publicVisitStats(stats) };
}

function defaultReviews() {
  return {
    version: 1,
    updated: today(),
    rules: {
      submissionOpen: true,
      moderationRequired: true,
      turnstileEnabled: false,
      hourlyLimit: 3,
      dailyLimit: 10,
      minLength: 12,
      submissionOptions: { allowCustomCourse: false, allowCustomTeacher: true },
      announcement: "评价按当前规则决定是否自动公开。请尽量描述授课风格、作业考试情况与适合人群，避免人身攻击或泄露隐私。",
      notes: "",
    },
    reviews: [],
  };
}

function normalizeReviewData(data) {
  return normalizeReviewsDocument(data, { rulesDefaults: defaultReviews().rules });
}

function readReviews() {
  return normalizeReviewData(readJsonFile(reviewsPath));
}

function defaultFeedback() {
  return {
    version: 1,
    updated: today(),
    title: "问题与建议",
    announcement: "",
    rules: {
      submissionOpen: true,
      hourlyLimit: 3,
      dailyLimit: 15,
      minLength: 5,
      notes: "反馈处理状态与公开批准分别记录；投诉举报始终私密。",
    },
    items: [],
  };
}

function readFeedback() {
  return normalizeFeedbackData(readJsonFile(feedbackPath));
}

function normalizeFeedbackData(data) {
  const defaults = defaultFeedback();
  const normalized = normalizeFeedbackDocument(data, { rulesDefaults: defaults.rules });
  return { ...defaults, ...normalized };
}

function readAbout() {
  const defaults = {
    title: "NKUStudy",
    content: "NKUStudy 是一个面向课程资料整理、课程导航和老师评价的轻量站点。\n\n资源索引在构建时读取，下载由 R2 分发，OpenList 作为补充网盘入口。",
  };
  const data = readJsonFile(aboutPath);
  return {
    title: cleanText(data.title, 120) || defaults.title,
    content: cleanText(data.content, 6000) || defaults.content,
  };
}

function normalizeAbout(data) {
  const content = cleanText(data.content, 6000);
  return {
    title: cleanText(data.title, 120) || "NKUStudy",
    content,
  };
}

const DEFAULT_DONATE_AMOUNTS = DEFAULT_DONATE_CONTENT.amounts;

function readPrivacy() {
  let raw = null;
  try {
    raw = readJsonFile(privacyPath);
  } catch {
    raw = null;
  }
  return raw && typeof raw === "object" && Object.keys(raw).length ? raw : structuredClone(DEFAULT_PRIVACY_CONTENT);
}

function normalizePrivacy(data) {
  data = effectivePrivacyDocument(data).document;
  return {
    title: cleanText(data.title, 120) || "隐私政策与用户协议",
    content: cleanText(data.content, 12000),
  };
}

function readDonate() {
  let raw = null;
  try {
    raw = readJsonFile(donatePath);
  } catch {
    raw = null;
  }
  return raw && typeof raw === 'object' && Object.keys(raw).length ? raw : structuredClone(DEFAULT_DONATE_CONTENT);
}

function normalizeDonate(data) {
  const amounts = (Array.isArray(data.amounts) ? data.amounts : DEFAULT_DONATE_AMOUNTS)
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value >= 1 && value <= 10000)
    .slice(0, 6);
  return {
    title: cleanText(data.title, 120) || '捐助支持',
    content: cleanText(data.content, 6000),
    amounts: amounts.length ? [...new Set(amounts)].sort((a, b) => a - b) : DEFAULT_DONATE_AMOUNTS,
    records: normalizeStoredRecords(data.records),
  };
}

function readParticipate() {
  return readJsonFile(participatePath);
}

function normalizeParticipate(data) {
  return {
    title: cleanText(data.title, 120) || "参与贡献",
    content: cleanText(data.content, 8000),
  };
}

function normalizeLinks(data) {
  const defaults = {
    title: "友情链接",
    intro: "以下是与本站建立友情链接或推荐访问的伙伴站点。",
    mutualTitle: "友情链接",
    recommendedTitle: "推荐链接",
    siteInfoTitle: "本站信息",
    siteInfo: {
      name: "NKUStudy",
      url: "https://nkustudy.top/",
      description: "面向南开课程资料整理、课程导航与教师评价的轻量级站点。",
    },
    links: [],
  };
  const siteInfo = data.siteInfo || {};
  return {
    title: cleanText(data.title, 120) || defaults.title,
    intro: cleanText(data.intro, 1000) || defaults.intro,
    mutualTitle: cleanText(data.mutualTitle, 120) || defaults.mutualTitle,
    recommendedTitle: cleanText(data.recommendedTitle, 120) || defaults.recommendedTitle,
    siteInfoTitle: cleanText(data.siteInfoTitle, 120) || defaults.siteInfoTitle,
    siteInfo: {
      name: cleanText(siteInfo.name, 120) || defaults.siteInfo.name,
      url: cleanText(siteInfo.url, 500) || defaults.siteInfo.url,
      description: cleanText(siteInfo.description, 1000) || defaults.siteInfo.description,
    },
    links: (Array.isArray(data.links) ? data.links : []).map((item) => ({
      id: cleanText(item.id, 120) || `link-${randomBytes(4).toString("hex")}`,
      type: item.type === "recommended" ? "recommended" : "mutual",
      name: cleanText(item.name, 120),
      url: cleanText(item.url, 500),
      description: cleanText(item.description, 4000),
      hidden: item.hidden === true,
    })).filter((item) => item.name && item.url),
  };
}

function readLinks() {
  return normalizeLinks(readJsonFile(linksPath));
}

function readHome() {
  return readJsonFile(homePath);
}

function readGuides() {
  if (!fs.existsSync(guidesPath)) return { version: 1, updated_at: "", items: [] };
  return readJsonFile(guidesPath);
}

function normalizeHome(data) {
  return {
    announcement: cleanText(data.announcement, 2000) || "南开课程资料导航，整合课程信息、复习资料、往年试题与网盘入口。",
  };
}

function defaultFooter() {
  return {
    enabled: false,
    showVisitCount: true,
    useRealVisitCount: true,
    visitCount: "10411114",
    startedAt: "2022-01-01T00:00:00+08:00",
    copyrightText: "© 2025 NKUStudy",
    copyrightYear: "2025",
    maintainers: [
      { label: "@Shview", url: "https://github.com/shview" },
      { label: "@K.", url: "" },
    ],
  };
}

function normalizeFooter(data) {
  const defaults = defaultFooter();
  const startedAt = cleanText(data.startedAt, 80)
    .replace(" ", "T")
    .replace(/T0(\d{2}:\d{2}(?::\d{2})?)/, "T$1");
  return {
    enabled: data.enabled === true,
    showVisitCount: data.showVisitCount !== false,
    useRealVisitCount: data.useRealVisitCount !== false,
    visitCount: cleanText(data.visitCount, 40) || defaults.visitCount,
    startedAt: Number.isNaN(new Date(startedAt).getTime()) ? defaults.startedAt : startedAt,
    copyrightText: cleanText(data.copyrightText, 500) || (data.copyrightYear ? `© ${cleanText(data.copyrightYear, 20)} NKUStudy` : defaults.copyrightText),
    copyrightYear: cleanText(data.copyrightYear, 20) || defaults.copyrightYear,
    maintainers: (Array.isArray(data.maintainers) ? data.maintainers : defaults.maintainers)
      .map((item) => ({
        label: cleanText(item.label, 80),
        url: /^(null|undefined)$/i.test(cleanText(item.url, 500)) ? "" : cleanText(item.url, 500),
      }))
      .filter((item) => item.label),
  };
}

function readFooter() {
  return normalizeFooter(readJsonFile(footerPath));
}

function ipHash(ip) {
  return hashActor(ip, secret, 24);
}

function checkRate(scope, ip, rules, defaults) {
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  return rateLimiter.consume({
    scope,
    actorHash: hashActor(ip, secret),
    limits: [
      { windowMs: hour, max: Number(rules.hourlyLimit || defaults.hourlyLimit) },
      { windowMs: day, max: Number(rules.dailyLimit || defaults.dailyLimit) },
    ],
  }).allowed;
}

function consumeLayeredAttempt(scope, ip, { perIp, global, windowMs = 60_000 }) {
  return rateLimiter.consumeLayered({
    scope,
    actorHash: hashActor(ip, secret),
    globalActorHash: hashActor(`global:${scope}`, secret),
    actorLimits: [{ windowMs, max: perIp }],
    globalLimits: [{ windowMs, max: global }],
  }).allowed;
}

function checkReviewRate(ip, rules) {
  return checkRate("review-submit", ip, rules, { hourlyLimit: 3, dailyLimit: 10 });
}

function checkFeedbackRate(ip, rules) {
  return checkRate("feedback-submit", ip, rules, { hourlyLimit: 3, dailyLimit: 15 });
}

function cleanText(value, max = 2000) {
  return String(value ?? "").trim().slice(0, max);
}

// scoreExcluded：管理员标记的「不计入均分」，网页列表据此排除聚合；评价本身照常公开返回。
function publicReview(review) {
  return Object.fromEntries(["id", "courseTitle", "teacher", "rating", "tags", "content", "status", "hidden", "scoreExcluded", "createdAt", "updatedAt", "helpfulCount"].filter((key) => Object.hasOwn(review, key)).map((key) => [key, review[key]]));
}

function publicFeedback(item) {
  const fields = ["id", "title", "content", "type", "status", "handlingStatus", "publicationState", "hidden", "createdAt", "updatedAt"];
  if (isFeedbackPublicEligible(item) && item.replyVisibility === "public") fields.push("reply", "repliedAt");
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(item, key)).map((key) => [key, item[key]]));
}

function visibleFeedback() {
  const data = readFeedback();
  return {
    title: data.title,
    announcement: data.announcement,
    rules: {
      submissionOpen: data.rules?.submissionOpen !== false,
      minLength: Number(data.rules?.minLength || 5),
    },
    items: data.items
    .filter(isFeedbackPublicEligible)
    .map(publicFeedback),
  };
}

function isOpenListPlaceholder(filePath) {
  return path.posix.basename(normalizeKey(filePath)).toLowerCase() === ".openlist";
}

function cleanManifestResources(manifest) {
  if (!manifest || typeof manifest !== "object") return manifest;
  for (const course of manifest.courses || []) {
    for (const section of course.sections || []) {
      section.files = (section.files || []).filter((file) => !isOpenListPlaceholder(file.path || file.title || ""));
    }
    delete course.teachers;
  }
  return manifest;
}

function approvedReviews() {
  const data = readReviews();
  return data.reviews
    .filter(isReviewPublicEligible)
    .map(publicReview);
}

async function handleFeedbackSubmit(req, res, { reportOnly = false } = {}) {
  const ip = clientIp(req);
  if (!consumeLayeredAttempt("feedback-attempt", ip, { perIp: 30, global: 1_000 })) {
    json(res, 429, { ok: false, error: "请求太频繁，请稍后再试。" });
    req.resume();
    return;
  }
  const data = readFeedback();
  const rules = data.rules || {};
  const body = await readPublicBody(req);
  if (body.website) {
    Object.assign(req.__userEvent, { result: "ignored", code: "HONEYPOT" });
    json(res, 200, { ok: true, accepted: false });
    return;
  }

  // 匿名举报入口只接受两种类型：一般投诉与侵权/版权投诉；其余一律按一般投诉处理。
  const type = reportOnly
    ? (cleanText(body.type, 40).toLowerCase() === "infringement" ? "infringement" : "report")
    : cleanText(body.type, 40).toLowerCase() || "bug";
  const isReport = PRIVATE_REPORT_TYPES.includes(type);
  req.__userEvent.action = isReport ? "report.submit" : "feedback.submit";
  if (!isReport && !rules.submissionOpen) {
    json(res, 403, { ok: false, error: "反馈提交暂未开放。" });
    return;
  }
  // Private complaints accept no credentials; supplied credentials must still be valid.
  let ugcUser = null;
  if (isReport) {
    if (authorizationOf(req)) ugcUser = mpAuthService.requireUser(authorizationOf(req));
  } else {
    ugcUser = requirePhoneVerifiedUgcUser(req, res, ip);
    if (!ugcUser) return;
  }
  for (const [field, max] of Object.entries({ title: 120, content: 2000, contact: 120, resourceRef: 200, reportUrl: 300, reportTarget: 120 })) {
    if (body[field] !== undefined && (typeof body[field] !== "string" || body[field].trim().length > max)) {
      throw new PublicApiError(400, `字段 ${field} 超出长度限制或格式无效。`, "INVALID_FEEDBACK");
    }
  }
  const title = cleanText(body.title, 120);
  const content = cleanText(body.content, 2000);
  const contact = cleanText(body.contact, 120);
  const resourceRef = cleanText(body.resourceRef, 200);
  const reportUrl = cleanText(body.reportUrl, 300);
  const reportTarget = cleanText(body.reportTarget, 120);
  if (!title || content.length < (isReport ? 5 : Number(rules.minLength || 5))) {
    json(res, 400, { ok: false, error: "请填写标题，并补充更完整的反馈内容。" });
    return;
  }

  const guideShaped = title.startsWith("指南反馈：") || /^\s*\[guide_id=/.test(content);
  if (guideShaped && !isReport) {
    let guideFeedbackEnabled = true;
    try {
      guideFeedbackEnabled = (await readJsonFile(notifySettingsPath)).guide_feedback_enabled !== false;
    } catch {}
    if (!guideFeedbackEnabled) {
      Object.assign(req.__userEvent, { result: "ignored", code: "GUIDE_FEEDBACK_DISABLED" });
      json(res, 200, { ok: true, accepted: false });
      return;
    }
  }

  const itemId = `feedback-${Date.now()}-${randomBytes(4).toString("hex")}`;
  await jsonStore.update(feedbackPath, (persisted) => {
    const current = normalizeFeedbackData(persisted);
    // Recheck after waiting for a concurrent settings/build transaction.
    if (isReport) {
      if (authorizationOf(req)) ugcUser = mpAuthService.requireUser(authorizationOf(req));
    } else {
      ugcUser = requirePhoneVerifiedUser(mpAuthService, req);
      if (current.rules.submissionOpen === false) throw new PublicApiError(403, "反馈提交暂未开放。", "SUBMISSION_CLOSED");
      if (content.length < Number(current.rules.minLength || 5)) throw new PublicApiError(400, "请补充更完整的反馈内容。", "INVALID_FEEDBACK");
    }
    if (!(isReport ? checkRate("report-submit", ip, { hourlyLimit: 3, dailyLimit: 15 }, { hourlyLimit: 3, dailyLimit: 15 }) : checkFeedbackRate(ip, current.rules))) {
      throw new PublicApiError(429, "提交太频繁，请稍后再试。", "RATE_LIMITED");
    }
    current.items = Array.isArray(current.items) ? current.items : [];
    current.items.unshift({
      id: itemId,
      title,
      content,
      type,
      contact,
      ...(resourceRef ? { resourceRef } : {}),
      ...(reportUrl ? { report_url: reportUrl } : {}),
      ...(reportTarget ? { report_target: reportTarget } : {}),
      user_id: ugcUser?.id || null,
      ...(isReport ? { private: true } : {}),
      ...newFeedbackModerationFields({ type, now: nowIso() }),
      hidden: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      ipHash: ipHash(ip),
      userAgent: cleanText(req.headers["user-agent"], 240),
    });
    current.updated = today();
    return current;
  });
  Object.assign(req.__userEvent, { userId: ugcUser?.id || null, targetId: itemId, result: "pending", code: "OK" });
  Promise.resolve(notifyModerators({ type: isReport ? "report.pending" : "feedback.pending", title, feedbackType: type, content, resourceRef })).catch(() => {});
  json(res, 200, { ok: true, accepted: true, private: isReport, receiptId: itemId, replyAvailable: Boolean(ugcUser) });
}

/** 微信支付回调：原始报文验签（支付公钥）→ AES-GCM 解密 → 幂等置 paid。 */
async function handleDonateNotify(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  const respond = (status, payload) => json(res, status, payload);
  try {
    const ok = verifyNotifySignature({
      publicKeyPem: donatePayStore.config().publicKey,
      timestamp: req.headers["wechatpay-timestamp"],
      nonce: req.headers["wechatpay-nonce"],
      body,
      signature: req.headers["wechatpay-signature"],
    });
    if (!ok) return respond(401, { code: "FAIL", message: "签名验证失败" });
    const parsed = JSON.parse(body);
    if (parsed.event_type !== "TRANSACTION.SUCCESS") return respond(200, { code: "SUCCESS" });
    const resource = decryptAes256Gcm(donatePayStore.config().apiV3Key, parsed.resource || {});
    const marked = donateOrderStore.markPaid({
      outTradeNo: String(resource.out_trade_no || ""),
      amountTotal: Number(resource.amount && resource.amount.total),
      transactionId: String(resource.transaction_id || "") || null,
    });
    if (!marked) return respond(500, { code: "FAIL", message: "订单不存在或金额不符" });
    try {
      await appendDonateRecord({ store: jsonStore, filePath: donatePath, orderKey: String(resource.out_trade_no),
        readOrder: (key) => donateOrderStore.get(key), assertActiveUser: (id) => mpAuthService.assertActiveUser(id), paidAtMs: Date.now() });
    } catch (error) {
      console.error(`[donate] append record failed: ${error.message}`);
    }
    return respond(200, { code: "SUCCESS" });
  } catch (error) {
    console.error(`[donate] notify failed: ${error.message}`);
    return respond(500, { code: "FAIL", message: "处理失败" });
  }
}

/** 内容图片上传：content/<owner>/ 前缀、随机文件名、行内展示（无 attachment 头）、7 天缓存。 */
async function handleContentImageUpload(req, res, url) {
  if (!r2Client || !r2Bucket) {
    json(res, 400, { ok: false, error: "R2 未配置，无法上传图片。" });
    req.resume();
    return;
  }
  const owner = String(url.searchParams.get("owner") || "");
  if (!CONTENT_IMAGE_OWNERS.includes(owner)) {
    json(res, 400, { ok: false, error: "未知的内容图片归属。" });
    req.resume();
    return;
  }
  await new Promise((resolve) => {
    let done = false;
    let sawFile = false;
    const respond = (status, body) => {
      if (done) return;
      done = true;
      json(res, status, body);
      resolve();
    };
    const busboy = Busboy({ headers: req.headers, limits: { files: 1, parts: 3, fileSize: CONTENT_IMAGE_MAX_BYTES } });
    busboy.on("file", (_name, file, info) => {
      sawFile = true;
      const chunks = [];
      let size = 0;
      let overLimit = false;
      file.on("limit", () => { overLimit = true; file.resume(); });
      file.on("data", (chunk) => { size += chunk.length; chunks.push(chunk); });
      file.on("end", async () => {
        if (overLimit) return respond(400, { ok: false, error: "图片超过 8MB 限制。" });
        const body = Buffer.concat(chunks);
        const check = validateContentImage({ mimeType: info.mimeType, size, buffer: body });
        if (!check.ok) return respond(400, { ok: false, error: check.error });
        const name = newContentImageName(check.ext);
        const key = `${contentImagePrefix(owner)}${name}`;
        try {
          await r2Client.send(new PutObjectCommand({
            Bucket: r2Bucket,
            Key: key,
            Body: body,
            ContentType: info.mimeType,
            CacheControl: "public, max-age=604800",
          }));
          const manifest = await manifestService.read();
          respond(200, { ok: true, data: { url: `${contentPublicRoot(manifest.resourceRoot)}${owner}/${name}`, key } });
        } catch {
          respond(500, { ok: false, error: "图片上传失败，请重试。" });
        }
      });
    });
    busboy.on("error", () => respond(400, { ok: false, error: "上传请求无效。" }));
    // finish 只负责“从未出现文件”的兜底；文件处理是异步的（含 R2 上传），完成与否由文件回调自行响应。
    busboy.on("finish", () => { if (!done && !sawFile) respond(400, { ok: false, error: "未收到图片文件。" }); });
    req.on("aborted", () => respond(400, { ok: false, error: "上传已中断。" }));
    req.pipe(busboy);
  });
}

async function handleReviewSubmit(req, res) {
  const ip = clientIp(req);
  reviewSubmissionService.assertAttempt(ip);
  const ugcUser = requirePhoneVerifiedUgcUser(req, res, ip);
  if (!ugcUser) return;
  const result = await reviewSubmissionService.submit(await readPublicBody(req), { clientIp: ip, userAgent: req.headers["user-agent"], userId: ugcUser.id,
    authorize: () => requirePhoneVerifiedUser(mpAuthService, req) });
  Object.assign(req.__userEvent, { userId: ugcUser.id, targetId: result?.reviewId || "",
    result: result?.reviewId ? (result.pending ? "pending" : "ok") : "ignored",
    code: result?.reviewId ? "OK" : "SUBMISSION_NOT_STORED" });
  if (result.notify) {
    Promise.resolve(notifyModerators({
      type: "review.pending",
      title: result.notify.title,
      teacher: result.notify.teacher,
      rating: result.notify.rating,
      content: result.notify.content,
      pending: result.pending,
    })).catch(() => {});
  }
  json(res, 200, { ok: true, accepted: Boolean(result.reviewId), pending: result.pending });
}

function moderationService(kind, req = null) {
  return new ModerationService({
    store: jsonStore, filePath: kind === "reviews" ? reviewsPath : feedbackPath, kind,
    normalize: kind === "reviews" ? normalizeReviewData : normalizeFeedbackData,
    beforeWrite: req ? ({ changes, scope }) => recordModerationChanges(req, kind, changes, scope) : undefined,
  });
}

function recordModerationChanges(req, kind, changes, scope) {
  req.__audit.changes = changes;
  req.__audit.objectType = kind === "reviews" ? "review" : "feedback";
  req.__audit.summary = { scope, changedItems: changes.length };
  prepareChangeAudit(req);
}

async function updateModerationDocument(kind, req, body, { legacy = false } = {}) {
  const service = moderationService(kind);
  let outcome;
  const result = await contentPublishService.publish(kind === "reviews" ? reviewsPath : feedbackPath, null, {
    normalize: kind === "reviews" ? normalizeReviewData : normalizeFeedbackData,
    mutate: async (current) => {
      outcome = legacy ? service.adaptLegacyDocument(current, body, req.__adminAccount.username)
        : service.patchSettingsDocument(current, body, req.__adminAccount.username);
      recordModerationChanges(req, kind, outcome.result.changes || [], outcome.scope);
      return outcome.document;
    },
    shouldBuild: () => kind === "feedback" && outcome.scope === "settings",
  });
  publicApiService.invalidateSnapshot();
  if (legacy) return { ...await service.read(), ...(result.warnings ? { warnings: result.warnings } : {}) };
  return { ...outcome.result, ...(result.warnings ? { warnings: result.warnings } : {}) };
}

async function uploadFileToR2({ course, section, filename, stream, mimeType, abortSignal }) {
  if (!r2Client || !r2Bucket) {
    return Promise.reject(new Error("R2 upload is not configured on the server."));
  }

  const relativeName = strictR2Path(filename, "Upload filename");
  const basePath = strictR2BasePath(course.basePath, `Course ${course.uid || course.id} basePath`);
  const manifestPath = section.title === "其他"
    ? relativeName
    : strictR2Path(`${strictR2Path(section.title, "Upload section")}/${relativeName}`, "Uploaded manifest path");
  const key = `${r2Prefix}/${basePath}${manifestPath}`;
  const counter = new PassThrough();
  let size = 0;

  stream.on("data", (chunk) => {
    size += chunk.length;
  });
  stream.pipe(counter);

  await r2Client.send(new PutObjectCommand({
    Bucket: r2Bucket,
    Key: key,
    Body: counter,
    ContentType: mimeType || "application/octet-stream",
    ContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(relativeName))}`,
  }), { abortSignal });

  return {
    title: path.posix.basename(relativeName),
    path: manifestPath,
    size,
    description: "",
  };
}

async function listR2Objects(prefix) {
  const objects = [];
  let ContinuationToken;
  do {
    const result = await r2Client.send(new ListObjectsV2Command({
      Bucket: r2Bucket,
      Prefix: prefix,
      ContinuationToken,
    }));
    objects.push(...(result.Contents ?? []).filter((item) => item.Key && !item.Key.endsWith("/")));
    ContinuationToken = result.NextContinuationToken;
  } while (ContinuationToken);
  return objects;
}

async function syncCourseFromR2(courseId, expectedRevision) {
  if (!expectedRevision) {
    const error = new Error("expectedRevision is required.");
    error.statusCode = 400;
    throw error;
  }
  const { manifest: snapshot, revision } = await manifestService.readWithRevision();
  if (revision !== expectedRevision) {
    const error = new Error("Manifest changed before R2 sync began; no changes were written.");
    error.statusCode = 409;
    error.currentRevision = revision;
    throw error;
  }
  if (!r2Client || !r2Bucket) {
    throw new Error("R2 upload is not configured on the server.");
  }
  const course = snapshot.courses.find((item) => item.id === courseId);
  if (!course) throw new Error("Course was not found.");
  const courseUid = course.uid;
  const expectedBasePath = strictR2BasePath(course.basePath, `Course ${courseUid} basePath`);

  const basePrefix = `${r2Prefix}/${expectedBasePath.slice(0, -1)}`;
  const objects = await listR2Objects(`${basePrefix}/`);
  const existingSections = new Map((course.sections ?? []).map((section) => [section.title, section]));
  const sections = new Map();

  for (const object of objects) {
    const relativePath = strictR2Path(object.Key.slice(basePrefix.length + 1), `R2 object under ${basePrefix}`);
    if (!relativePath) continue;
    if (isOpenListPlaceholder(relativePath)) continue;
    const parts = relativePath.split("/");
    const sectionTitle = parts.length > 1 ? parts[0] : "其他";
    const filePath = relativePath;
    const section = sections.get(sectionTitle) || {
      title: sectionTitle,
      note: existingSections.get(sectionTitle)?.note || "",
      collapsed: existingSections.get(sectionTitle)?.collapsed,
      files: [],
    };
    section.files.push({
      title: path.posix.basename(relativePath),
      path: filePath,
      size: object.Size ?? 0,
      description: "",
    });
    sections.set(sectionTitle, section);
  }

  const orderRank = (title = "") => {
    const lower = title.toLowerCase();
    if (title.includes("大纲") || title.includes("说明")) return 0;
    if (title.includes("真题") || title.includes("试题") || title.includes("试卷")) return 1;
    if (lower.includes("ppt") || title.includes("课件")) return 2;
    return 3;
  };

  const nextSections = Array.from(sections.values()).sort((a, b) => {
    const rank = orderRank(a.title) - orderRank(b.title);
    return rank || a.title.localeCompare(b.title, "zh-CN");
  });
  let syncReport;
  const result = await manifestService.mutate((latest) => {
    const latestCourse = latest.courses.find((item) => item.uid === courseUid) || latest.courses.find((item) => item.id === courseId);
    if (!latestCourse) throw new Error("Course was deleted while R2 was being listed.");
    if (strictR2BasePath(latestCourse.basePath, `Course ${courseUid} basePath`) !== expectedBasePath) {
      const error = new Error("Course path changed while R2 was being listed; retry the sync.");
      error.statusCode = 409;
      throw error;
    }
    const merged = mergeCourseR2Discovery(latestCourse, { sections: nextSections });
    latestCourse.sections = merged.course.sections;
    latestCourse.updated = today();
    syncReport = merged.report;
    return latest;
  }, { expectedRevision });
  const persistedCourse = result.manifest.courses.find((item) => item.uid === courseUid);
  return { manifest: result.manifest, revision: result.revision, course: persistedCourse, report: syncReport, ...(result.warnings ? { warnings: result.warnings } : {}) };
}

function sectionOrderRank(title = "") {
  const lower = title.toLowerCase();
  if (title.includes("大纲") || title.includes("说明")) return 0;
  if (title.includes("真题") || title.includes("试题") || title.includes("试卷")) return 1;
  if (lower.includes("ppt") || title.includes("课件")) return 2;
  return 3;
}

function courseIdFromTitle(title) {
  return cleanText(title, 120) || `course-${Date.now()}`;
}

function uniqueCourseId(title, term, group, basePath, usedIds) {
  const candidates = [
    courseIdFromTitle(title),
    courseIdFromTitle(`${title}-${term}-${group}`),
    courseIdFromTitle(`${title}-${basePath.replaceAll("/", "-")}`),
  ];
  for (const candidate of candidates) {
    if (candidate && !usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }
  const fallback = `${courseIdFromTitle(title)}-${createHmac("sha1", secret).update(basePath).digest("hex").slice(0, 8)}`;
  usedIds.add(fallback);
  return fallback;
}

function coursePartsFromR2Path(parts) {
  const noFixedTermRoots = new Set(["E课"]);
  const noFixedTermGroups = new Set(["通识选修课", "公选课", "任选课"]);
  if (parts.length >= 4 && noFixedTermRoots.has(parts[0])) {
    return {
      term: parts[0],
      group: parts[1],
      title: parts[2],
      rest: parts.slice(3),
      basePath: strictR2Path(`${parts[0]}/${parts[1]}/${parts[2]}`, "Discovered course basePath"),
    };
  }
  if (parts.length >= 3 && noFixedTermGroups.has(parts[0])) {
    return {
      term: "无固定年级",
      group: parts[0],
      title: parts[1],
      rest: parts.slice(2),
      basePath: strictR2Path(`${parts[0]}/${parts[1]}`, "Discovered course basePath"),
    };
  }
  if (parts.length >= 4) {
    return {
      term: parts[0],
      group: parts[1],
      title: parts[2],
      rest: parts.slice(3),
      basePath: strictR2Path(`${parts[0]}/${parts[1]}/${parts[2]}`, "Discovered course basePath"),
    };
  }
  return null;
}

/** 扫描 R2 得到课程发现结果（重建与校对共用）。 */
async function discoverCoursesFromR2(snapshot) {
  if (!r2Client || !r2Bucket) {
    throw new Error("R2 upload is not configured on the server.");
  }
  const objects = await listR2Objects(`${r2Prefix}/`);
  const discovered = new Map();
  const unmatched = [];
  const conflicts = [];
  for (const object of objects) {
    if (!object.Key || object.Key.endsWith("/")) continue;
    let relative;
    try {
      relative = strictR2Path(object.Key.slice(r2Prefix.length + 1), "R2 discovery key");
    } catch {
      unmatched.push(object.Key);
      continue;
    }
    const parsed = coursePartsFromR2Path(relative.split("/"));
    if (!parsed) {
      unmatched.push(relative);
      continue;
    }
    const { term, group, title, rest, basePath } = parsed;
    const entry = discovered.get(basePath) || { term, group, title, basePath, sections: new Map() };
    if (entry.term !== term || entry.group !== group || entry.title !== title) {
      conflicts.push({ basePath, key: relative, reason: "inconsistent course metadata" });
      continue;
    }
    discovered.set(basePath, entry);
    if (isOpenListPlaceholder(relative)) continue;
    const sectionTitle = rest.length > 1 ? rest[0] : "其他";
    const filePath = rest.join("/");
    if (!filePath) continue;
    const section = entry.sections.get(sectionTitle) || { title: sectionTitle, note: "", files: [] };
    section.files.push({ title: path.posix.basename(filePath), path: filePath, size: object.Size ?? 0, description: "" });
    entry.sections.set(sectionTitle, section);
  }

  const existingByBasePath = new Map(snapshot.courses.map((course) => [strictR2BasePath(course.basePath).slice(0, -1), course]));
  const discoveries = Array.from(discovered, ([basePath, entry]) => {
    const existing = existingByBasePath.get(basePath);
    const sections = Array.from(entry.sections.values()).sort((a, b) => {
      const rank = sectionOrderRank(a.title) - sectionOrderRank(b.title);
      return rank || a.title.localeCompare(b.title, "zh-CN");
    }).map((section) => ({
      ...section,
      note: existing?.sections?.find((item) => item.title === section.title)?.note || section.note,
    }));
    return { ...entry, basePath, sections };
  });
  return { discoveries, conflicts, unmatched };
}

async function syncAllCoursesFromR2(expectedRevision) {
  if (!expectedRevision) {
    const error = new Error("expectedRevision is required.");
    error.statusCode = 400;
    throw error;
  }
  const { manifest: snapshot, revision } = await manifestService.readWithRevision();
  if (revision !== expectedRevision) {
    const error = new Error("Manifest changed before R2 sync began; no changes were written.");
    error.statusCode = 409;
    error.currentRevision = revision;
    throw error;
  }
  const { discoveries, conflicts, unmatched } = await discoverCoursesFromR2(snapshot);
  // 全量保护：R2 一个文件都没发现而清单非空，视为桶异常，拒绝重建
  const discoveredFiles = discoveries.reduce((sum, entry) => sum + (entry.sections || []).reduce((n, s) => n + (s.files || []).length, 0), 0);
  const manifestFiles = snapshot.courses.reduce((sum, c) => sum + (c.sections || []).reduce((n, s) => n + (s.files || []).length, 0), 0);
  if (manifestFiles > 0 && discoveredFiles === 0) {
    throw new Error("R2 未发现任何文件而清单非空，已拒绝重建（疑似存储异常），请先运行「按 R2 校对清单」核查。");
  }
  const usedIds = new Set(snapshot.courses.map((course) => course.id));
  const merged = mergeR2Discoveries(snapshot, discoveries, {
    conflicts,
    createId: (entry) => uniqueCourseId(entry.title, entry.term, entry.group, entry.basePath, usedIds),
    date: today(),
  });
  const result = await manifestService.publish(merged.manifest, { expectedRevision, deletedCourseUids: [] });
  return {
    manifest: result.manifest,
    revision: result.revision,
    report: { ...merged.report, unmatched: [...unmatched, ...merged.report.unmatched], conflicts },
    ...(result.warnings ? { warnings: result.warnings } : {}),
  };
}

async function saveManifestDraft(manifest, options) {
  try {
    return await manifestService.draft(manifest, options);
  } catch (error) {
    return { ok: false, statusCode: Number(error.statusCode) || 400, errors: error.validationErrors || [error.message], currentRevision: error.currentRevision };
  }
}

async function deleteExactR2Keys(keys) {
  if (!r2Client || !r2Bucket) {
    throw new Error("R2 upload is not configured on the server.");
  }
  const objects = [...new Set((keys || []).filter((key) => typeof key === "string" && key.length > 0))].map((Key) => ({ Key }));
  if (!objects.length) return;
  for (let index = 0; index < objects.length; index += 1000) {
    const result = await r2Client.send(new DeleteObjectsCommand({
      Bucket: r2Bucket,
      Delete: {
        Objects: objects.slice(index, index + 1000),
        Quiet: true,
      },
    }));
    if (result.Errors?.length) throw new Error(`R2 cleanup failed for ${result.Errors.length} object(s).`);
  }
}

async function safeR2ManifestPublish({ manifest, expectedRevision, deletedCourseUids, moves = [], fileDeletes = [] } = {}) {
  if (!r2Client || !r2Bucket) {
    throw new Error("R2 upload is not configured on the server.");
  }
  if (!expectedRevision) {
    const error = new Error("expectedRevision is required.");
    error.statusCode = 400;
    throw error;
  }
  return runSerializedR2Mutation({
    queue: r2MutationQueue,
    expectedRevision,
    readCurrent: () => manifestService.readWithRevision(),
    mutate: async (current) => {
      const plan = planR2ManifestMutation(current.manifest, manifest, { moves, fileDeletes, deletedCourseUids, r2Prefix });
      const cleanupKeys = new Set();
      const plannedTargets = new Set();
      const preparedMoves = [];
      let copied = 0;
      let extraSourceObjects = 0;
      const unmovedSourceKeys = [];

      for (const move of plan.moves) {
        const oldPrefix = `${move.sourcePrefix}/`;
        const newPrefix = `${move.targetPrefix}/`;
        const [sourceObjects, targetObjects] = await Promise.all([listR2Objects(oldPrefix), listR2Objects(newPrefix)]);
        const planned = planR2ObjectCopies(move, sourceObjects, targetObjects, { reservedTargets: plannedTargets });
        for (const key of planned.cleanupKeys) cleanupKeys.add(key);
        extraSourceObjects += planned.extraSourceKeys.length;
        unmovedSourceKeys.push(...planned.unmovedSourceKeys);
        preparedMoves.push({ oldPrefix, newPrefix, copies: planned.copies, requiredObjects: move.requiredObjects });
      }
      for (const key of plan.fileDeleteKeys) cleanupKeys.add(key);
      for (const prefix of plan.deletedCoursePrefixes) {
        for (const object of await listR2Objects(`${prefix}/`)) cleanupKeys.add(object.Key);
      }
      const exactCleanupKeys = assertR2CleanupSafety(
        [...cleanupKeys],
        [...plannedTargets],
        plan.moves.map((move) => move.targetPrefix),
      );

      for (const prepared of preparedMoves) {
        for (const { source, targetKey } of prepared.copies) {
          await r2Client.send(new CopyObjectCommand({
            Bucket: r2Bucket,
            CopySource: `${r2Bucket}/${encodeURIComponent(source.Key).replaceAll("%2F", "/")}`,
            Key: targetKey,
          }));
          copied += 1;
        }
        const copiedByKey = new Map((await listR2Objects(prepared.newPrefix)).map((object) => [object.Key, Number(object.Size || 0)]));
        for (const { source, targetKey } of prepared.copies) {
          if (!copiedByKey.has(targetKey) || copiedByKey.get(targetKey) !== Number(source.Size || 0)) {
            throw new Error(`R2 copy verification failed for ${targetKey}; the manifest was not changed.`);
          }
        }
        const sourceByKey = new Map(prepared.copies.map(({ source }) => [source.Key, Number(source.Size || 0)]));
        for (const required of prepared.requiredObjects || []) {
          if (!sourceByKey.has(required.sourceKey)
            || !copiedByKey.has(required.targetKey)
            || copiedByKey.get(required.targetKey) !== sourceByKey.get(required.sourceKey)) {
            throw new Error(`R2 declared-resource verification failed for ${required.targetKey}; the manifest was not changed.`);
          }
        }
      }

      const transaction = await publishAfterR2Prepare({
        prepare: async () => ({ cleanupKeys: exactCleanupKeys, copied }),
        publish: async () => manifestService.publish(manifest, { expectedRevision, deletedCourseUids, allowBasePathChanges: true }),
        cleanup: async (prepared) => deleteExactR2Keys(prepared.cleanupKeys),
      });
      return {
        ...transaction,
        copied,
        extraSourceObjects,
        unmovedSourceKeys,
        deleted: transaction.cleanupWarnings.length ? 0 : exactCleanupKeys.length,
      };
    },
  });
}

async function handleUpload(req, res, url) {
  if (!r2Client || !r2Bucket) {
    json(res, 400, { ok: false, error: "R2 upload is not configured on the server." });
    req.resume();
    return;
  }

  const courseId = url.searchParams.get("courseId");
  const sectionIndex = Number(url.searchParams.get("sectionIndex"));
  const manifest = await manifestService.read();
  const course = manifest.courses.find((item) => item.id === courseId);
  const section = course?.sections?.[sectionIndex];

  if (!course || !section) {
    json(res, 400, { ok: false, error: "Course or section was not found." });
    req.resume();
    return;
  }

  return new Promise((resolve) => {
    const abortController = new AbortController();
    const busboy = Busboy({
      headers: req.headers,
      limits: { files: 20, parts: 20, fileSize: 100 * 1024 * 1024 },
    });
    const uploads = [];
    let responded = false;
    let limitError = "";
    const respond = (status, body) => {
      if (responded) return;
      responded = true;
      if (status >= 400) abortController.abort();
      json(res, status, body);
      resolve();
    };

    busboy.on("file", (_name, file, info) => {
      const filename = info.filename || "unnamed-file";
      file.once("limit", () => {
        limitError = `File ${filename} exceeds the 100 MiB upload limit.`;
        file.resume();
        abortController.abort();
      });
      uploads.push(uploadFileToR2({
        course,
        section,
        filename,
        stream: file,
        mimeType: info.mimeType,
        abortSignal: abortController.signal,
      }));
    });

    busboy.once("filesLimit", () => { limitError = "At most 20 files may be uploaded per request."; abortController.abort(); });
    busboy.once("partsLimit", () => { limitError = "Multipart request has too many parts."; abortController.abort(); });
    busboy.on("error", (error) => respond(500, { ok: false, error: error.message }));
    busboy.on("finish", async () => {
      try {
        const files = await Promise.allSettled(uploads);
        if (limitError) throw Object.assign(new Error(limitError), { statusCode: 413 });
        const failed = files.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        respond(200, { ok: true, files: files.map((result) => result.value) });
      } catch (error) {
        respond(Number(error.statusCode) || 500, { ok: false, error: error.message });
      }
    });

    req.once("aborted", () => {
      abortController.abort();
      if (!responded) {
        responded = true;
        resolve();
      }
    });
    req.pipe(busboy);
  });
}

function terminateChildTree(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

function run(command, args, { timeoutMs = 180_000, maxOutputBytes = 256 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const executable = process.platform === "win32" && command === "npm" ? "npm.cmd" : command;
    const child = spawn(executable, args, {
      cwd: root,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      env: { ...process.env, CI: "true" },
    });
    activeChildren.add(child);
    let output = "";
    let truncated = false;
    const append = (data) => {
      if (output.length >= maxOutputBytes) {
        truncated = true;
        return;
      }
      output += data.toString().slice(0, maxOutputBytes - output.length);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      terminateChildTree(child);
      setTimeout(() => terminateChildTree(child, "SIGKILL"), 2_000).unref();
      reject(new Error(`${command} timed out after ${timeoutMs}ms${output ? `:\n${output}` : "."}`));
    }, timeoutMs);
    timeout.unref();
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        activeChildren.delete(child);
        reject(error);
      }
    });
    child.on("close", (code) => {
      activeChildren.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const suffix = truncated ? "\n[output truncated]" : "";
      if (code === 0) resolve(`${output}${suffix}`);
      else reject(new Error(`${output}${suffix}` || `${command} exited with code ${code}`));
    });
  });
}

// 静态发布成功后异步通知 IndexNow；未配置密钥时什么都不做，失败也不影响发布结果。
function notifyIndexNow() {
  if (!indexNowNotifier.enabled) return;
  indexNowChanges.flush()
    .then((pages) => (pages.length ? indexNowNotifier.notify(pages.map((page) => `${adminOrigin}${page}`)) : null))
    .then((outcome) => {
      if (outcome) console.log(JSON.stringify({ event: "indexnow-notify", ...outcome }));
    })
    .catch(() => console.error("IndexNow notify failed."));
}

// 内容发布走带通知的包装；buildAndDeploy 本身保持原样（管理响应里的发布告警契约有测试守护）。
async function buildAndDeployAndNotify() {
  const result = await buildAndDeploy();
  notifyIndexNow();
  return result;
}

async function buildAndDeploy() {
  const result = await staticReleasePublisher.publish(async () => {
    await run("npm", ["run", "check:content"]);
    await run("npm", ["run", "build"]);
  });
  for (const warning of result.warnings || []) console.warn(`Static publish durability warning: ${warning}`);
  return result;
}

function readDeploymentProof() {
  return staticReleasePublisher.readDeploymentProof();
}

async function publish(manifest, options) {
  try {
    return await manifestService.publish(manifest, options);
  } catch (error) {
    return { ok: false, statusCode: Number(error.statusCode) || 400, errors: error.validationErrors || [error.message], rolledBack: Boolean(error.publishRolledBack), currentRevision: error.currentRevision };
  }
}

const publishJournal = new ContentPublishJournal({ store: jsonStore, dataDir, readDeploymentProof });
manifestService = new ManifestService({
  store: jsonStore,
  manifestPath,
  sanitize: cleanManifestResources,
  prepare: (next, current) => preserveUnchangedCourseDates(next, current),
  buildAndDeploy: buildAndDeployAndNotify,
  journal: publishJournal,
});
contentPublishService = new ContentPublishService({ store: jsonStore, mutationQueue: manifestService, buildAndDeploy: buildAndDeployAndNotify, dataDir, journal: publishJournal });

async function readPublishedContent(filePath, normalize) {
  return contentPublishService.read(filePath, normalize);
}

/**
 * 内容保存：revision 乐观锁，默认保存后重新构建发布网站。options：
 * - build: false 只落盘、不重建网站（小程序公告走公开接口读取，不需要重建）；
 * - migrateImages: false 不把 base64 自动迁移成图片网址；
 * - rejectDataUri: 传错误码时，迁移之后正文里仍残留 data: URI 就返回 400（公告的图片必须是网址）。
 */
async function publishContent(filePath, data, expectedRevision, normalize, { build = true, migrateImages = true, rejectDataUri = "" } = {}) {
  const owner = path.basename(filePath, ".json");
  const tracksImages = CONTENT_IMAGE_OWNERS.includes(owner);
  const oldData = tracksImages ? jsonStore.readSync(filePath) : null;
  let migratedImages = 0;
  try {
    if (tracksImages && migrateImages) {
      const migrated = await migrateContentDataUris(owner, structuredClone(data));
      data = migrated.data;
      migratedImages = migrated.migrated;
    }
    if (rejectDataUri && containsDataUri(data)) {
      // 走到这里说明迁移没有把它换成网址：最常见的是对象存储没配置，也可能是迁移不认的 data: 类型。
      const error = new Error(r2Client && r2Bucket
        ? "正文里有无法转成图片网址的内嵌数据（data: URI），没有保存。请删掉它，用「插入图片」按钮重新上传。"
        : "正文里有内嵌的 base64 图片，但服务器的对象存储（R2）没有配置，没法转成图片网址，没有保存。请删掉内嵌图片，或配置好 R2 后用「插入图片」按钮上传。");
      error.statusCode = 400;
      error.code = rejectDataUri;
      throw error;
    }
    const result = await contentPublishService.publish(filePath, data, { expectedRevision, normalize,
      // 不重建网站的保存没有「发布」这一步，也就不写发布日志。
      shouldBuild: build ? undefined : () => false,
      preserve: filePath === feedbackPath ? (next, current) => {
        const privateIds = new Set((current.items || []).filter((item) => item.private === true).map((item) => item.id));
        for (const item of next.items || []) if (privateIds.has(item.id)) item.private = true;
        return next;
      } : filePath === donatePath ? (next, current) => preserveDonationIdentity(next, current, key => donateOrderStore.get(key)) : undefined,
    });
    if (result.ok && oldData) {
      const cleanup = await cleanupOrphanContentImages(owner, oldData, result.data ?? data);
      if (cleanup.warning) result.contentImageWarning = cleanup.warning;
    }
    if (result.ok && migratedImages) result.migratedImages = migratedImages;
    return result;
  } catch (error) {
    return {
      ok: false,
      statusCode: Number(error.statusCode) || 400,
      code: error.code,
      errors: error.validationErrors || [error.message],
      rolledBack: Boolean(error.publishRolledBack),
      currentRevision: error.currentRevision,
    };
  }
}

/**
 * 保存前把内容里的 base64 数据 URI 上传 R2 并改写为直链：
 * 无论编辑器处于何种状态（旧页面/不支持插图的字段），内容库都不会再落 base64。
 */
async function migrateContentDataUris(owner, data) {
  if (!r2Client || !r2Bucket || !CONTENT_IMAGE_OWNERS.includes(owner)) return { data, migrated: 0 };
  const images = extractDataUriImages(data);
  if (!images.length) return { data, migrated: 0 };
  if (images.length > CONTENT_IMAGE_MIGRATE_LIMIT) {
    const error = new Error(`单次保存最多包含 ${CONTENT_IMAGE_MIGRATE_LIMIT} 张内嵌图片，请减少后分批保存。`);
    error.statusCode = 400;
    throw error;
  }
  const manifest = await manifestService.read();
  const publicRoot = contentPublicRoot(manifest.resourceRoot);
  const replacements = [];
  for (const image of images) {
    const buffer = Buffer.from(image.base64, "base64");
    const check = validateContentImage({ mimeType: image.mime, size: buffer.length, buffer });
    if (!check.ok) {
      const error = new Error(`内嵌图片被拒绝：${check.error}`);
      error.statusCode = 400;
      throw error;
    }
    const name = newContentImageName(check.ext);
    await r2Client.send(new PutObjectCommand({
      Bucket: r2Bucket,
      Key: `${contentImagePrefix(owner)}${name}`,
      Body: buffer,
      ContentType: image.mime,
      CacheControl: "public, max-age=604800",
    }));
    replacements.push([image.uri, `${publicRoot}${owner}/${name}`]);
  }
  return { data: replaceDataUriImages(data, replacements), migrated: replacements.length };
}

/** 内容保存后删除不再被引用的本归属图片；失败不阻断发布，返回警告供界面提示。 */
async function cleanupOrphanContentImages(owner, oldObject, nextObject) {
  if (!r2Client || !r2Bucket) return { removed: 0 };
  let orphans = [];
  try {
    const manifest = await manifestService.read();
    orphans = orphanContentImageKeys(oldObject, nextObject, owner, contentPublicRoot(manifest.resourceRoot));
  } catch {
    return { removed: 0 };
  }
  if (!orphans.length) return { removed: 0 };
  try {
    await deleteExactR2Keys(orphans);
    return { removed: orphans.length };
  } catch {
    return { removed: 0, warning: `有 ${orphans.length} 张未引用图片删除失败，可稍后在“清理未引用图片”中重试。` };
  }
}

/** Startup completes the idempotent authority migration before any public read. */
async function migrateModerationAtStartup() {
  // Reject an invalid source before either file is migrated. Defaults must not
  // conceal a malformed document, rules object, or review collection.
  normalizeFeedbackData(await jsonStore.read(feedbackPath));
  normalizeReviewData(await jsonStore.read(reviewsPath));
  await jsonStore.update(feedbackPath, normalizeFeedbackData);
  await jsonStore.update(reviewsPath, normalizeReviewData);
}

async function initializeRuntimeData() {
  const initializable = new Map([
    [reviewsPath, defaultReviews],
    [feedbackPath, defaultFeedback],
    [visitStatsPath, defaultVisitStats],
    [editorSettingsPath, defaultEditorSettings],
    [backupSettingsPath, defaultBackupSettings],
    [watermarkPath, defaultWatermark],
    // 使用说明从没保存过时也要能读出来（空内容 = 显示内置说明），否则面板打不开编辑。
    [adminGuidePath, defaultAdminGuide],
    [announcementsPath, defaultAnnouncements],
    [mpAnnouncementsPath, defaultMpAnnouncements],
    [campusMapPagePath, defaultCampusMapPage],
  ]);
  for (const [filePath, factory] of initializable) {
    await jsonStore.read(filePath, { initialize: factory });
  }

  for (const filePath of [manifestPath, aboutPath, homePath, participatePath, linksPath, footerPath]) {
    await jsonStore.read(filePath);
  }
  const manifestErrors = validateManifest(jsonStore.readSync(manifestPath));
  if (manifestErrors.length) throw new Error(`Runtime manifest validation failed:\n${manifestErrors.join("\n")}`);
}

await staticReleasePublisher.recoverStartup();
await manifestService.recoverStartup();
await contentPublishService.recoverStartup();
await initializeRuntimeData();

await migrateModerationAtStartup();
// Upgrade only the exact known old default. Unknown custom wording remains for
// the operator to review; the built page always displays current rules first.
if (fs.existsSync(privacyPath)) await jsonStore.update(privacyPath, (current) => {
  const policy = effectivePrivacyDocument(current);
  return policy.upgradedLegacyDefault ? { ...current, ...policy.document } : current;
});
if (deletionService) {
  const resumed = await deletionService.resume({ all: true });
  if (resumed.pending) console.error("Account deletion cleanup remains pending; affected accounts stay disabled.");
}
await communitySupport.initialize();
// IndexNow 基线在运行数据初始化之后记录：之后的静态发布才会产生通知。
indexNowChanges.prime();

const server = createServer(async (req, res) => {
  let url;
  let leaveRequest;
  const rawWriteHead = res.writeHead.bind(res);
  try {
    url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname.startsWith("/admin-api/")) attachAdminAudit(req, res, url);
    attachSubmissionAudit(req, res, url);
    if (!["/admin-api/backup", "/admin-api/backup-run"].includes(url.pathname)) leaveRequest = snapshotGate.enter();
    else if (snapshotGate.locked) throw Object.assign(new Error("Backup busy"), { statusCode: 503, code: "BACKUP_BUSY" });
    if (req.method === "POST" && url.pathname === "/api/v1/donate/notify") {
      await handleDonateNotify(req, res);
      return;
    }

    if (await handlePublicApi(req, res, url)) return;
    if (url.pathname.startsWith("/review-api/")) {
      if (req.method === "GET" && url.pathname === "/review-api/reviews") {
        const publicRules = readReviews().rules;
        json(res, 200, { ok: true, reviews: approvedReviews(), rules: { ...publicRules, submission_hint: submissionHint(publicRules) } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/review-api/submit") {
        await handleReviewSubmit(req, res);
        return;
      }
      json(res, 404, { ok: false, error: "Not found" });
      return;
    }

    if (url.pathname.startsWith("/feedback-api/")) {
      if (req.method === "GET" && url.pathname === "/feedback-api/feedback") {
        json(res, 200, { ok: true, ...visibleFeedback() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/feedback-api/report") {
        await handleFeedbackSubmit(req, res, { reportOnly: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/feedback-api/submit") {
        await handleFeedbackSubmit(req, res);
        return;
      }
      json(res, 404, { ok: false, error: "Not found" });
      return;
    }

    if (url.pathname.startsWith("/visit-api/")) {
      if (req.method === "GET" && url.pathname === "/visit-api/stats") {
        json(res, 200, { ok: true, stats: publicVisitStats() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/visit-api/hit") {
        if (!consumeLayeredAttempt("visit-attempt", clientIp(req), { perIp: 120, global: 600 })) {
          json(res, 429, { ok: false, error: "请求太频繁，请稍后再试。" });
          req.resume();
          return;
        }
        const body = await readPublicBody(req);
        json(res, 200, { ok: true, stats: await recordVisit(req, body.path || req.headers.referer || "/") });
        return;
      }
      json(res, 404, { ok: false, error: "Not found" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/editor-settings") {
      json(res, 200, { ok: true, data: publicEditorSettings() });
      return;
    }

    const themeCssPath = url.pathname;
    if (req.method === "GET" && themeCssPath === "/theme.css") {
      const css = generateThemeCss(readThemeSettings(themeSettingsPath(dataDir)));
      res.writeHead(200, {
        "content-type": "text/css; charset=utf-8",
        "cache-control": "public, max-age=60",
        "content-length": Buffer.byteLength(css),
      });
      res.end(css);
      return;
    }

    const siteIconPath = url.pathname;
    if ((req.method === "GET" || req.method === "HEAD") && siteIconPath.startsWith("/site-icon/")) {
      const name = path.basename(siteIconPath);
      const icon = readSiteIconFile({ dataDir, publicDir, name });
      if (!icon) {
        json(res, 404, { ok: false, error: "Not found" });
        return;
      }
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "public, max-age=300",
        "x-site-icon-source": icon.source,
        "content-length": icon.bytes.length,
      });
      res.end(req.method === "HEAD" ? undefined : icon.bytes);
      return;
    }

    if (!url.pathname.startsWith("/admin-api/")) {
      json(res, 404, { ok: false, error: "Not found" });
      return;
    }

    if (!["GET", "HEAD"].includes(req.method || "GET") && !requireAdminMutationProvenance(req, res, url)) return;

    if (req.method === "POST" && url.pathname === "/admin-api/login") {
      const ip = clientIp(req);
      if (!consumeLayeredAttempt("admin-login-attempt", ip, { perIp: 5, global: 60, windowMs: 5 * 60 * 1000 })) {
        json(res, 429, { ok: false, error: "登录尝试过多，请 5 分钟后再试。" });
        req.resume();
        return;
      }
      const body = await readBody(req);
      const account = accountsStore.verify(body.username, body.password);
      if (!account) {
        req.__audit.action = "login.failed";
        json(res, 403, { ok: false, error: "账号或密码不正确。" });
        return;
      }
      const token = sessionStore.create({ username: account.username });
      res.setHeader("set-cookie", `${adminCookieName}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`);
      req.__adminAccount = account;
      req.__audit.action = "login.success";
      json(res, 200, { ok: true, data: { username: account.username, permissions: account.permissions, mustChangePassword: account.mustChangePassword } });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/logout") {
      sessionStore.revoke(cookie(req, adminCookieName));
      res.setHeader("set-cookie", [
        `${adminCookieName}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`,
        "nkustudy_admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
      ]);
      json(res, 200, { ok: true });
      return;
    }

    const account = requireAuth(req, res);
    if (!account) return;

    if (req.method === "POST" && url.pathname === "/admin-api/upload") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      await runExclusiveR2Mutation({ queue: r2MutationQueue, mutate: () => handleUpload(req, res, url) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/content-images") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      await runExclusiveR2Mutation({ queue: r2MutationQueue, mutate: () => handleContentImageUpload(req, res, url) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/content-images/cleanup") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const owner = String(body?.owner || "");
      if (!CONTENT_IMAGE_OWNERS.includes(owner)) {
        json(res, 400, { ok: false, error: "未知的内容图片归属。" });
        return;
      }
      const filePath = path.join(dataDir, `${owner}.json`);
      const current = jsonStore.readSync(filePath);
      const manifest = await manifestService.read();
      const referenced = extractContentImageKeys(current, owner, contentPublicRoot(manifest.resourceRoot));
      const existing = await listR2Objects(contentImagePrefix(owner));
      const orphans = existing.map((item) => item.Key).filter((key) => key && !key.endsWith("/") && !referenced.has(key));
      await deleteExactR2Keys(orphans);
      json(res, 200, { ok: true, data: { scanned: existing.length, removed: orphans.length, kept: referenced.size } });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/sync-r2") {
      if (!requirePermission(req, account, "storage.manage", res)) return;
      const body = await readBody(req);
      const result = await syncCourseFromR2(body.courseId, body.expectedRevision);
      json(res, 200, syncCourseResponse(result));
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/manifest-verify") {
      if (!requirePermission(req, account, "content.read", res)) return;
      try {
        const { manifest: snapshot } = await manifestService.readWithRevision();
        const { discoveries, conflicts, unmatched } = await discoverCoursesFromR2(snapshot);
        const report = compareManifestWithDiscovery(snapshot, discoveries);
        json(res, 200, { ok: true, data: { report, conflictCount: conflicts.length, unmatchedCount: unmatched.length } });
      } catch (error) {
        json(res, 500, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/sync-r2-all") {
      if (!requirePermission(req, account, "storage.manage", res)) return;
      const body = await readBody(req);
      const result = await syncAllCoursesFromR2(body.expectedRevision);
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "POST" && ["/admin-api/delete-r2", "/admin-api/delete-r2-course", "/admin-api/move-r2-prefix"].includes(url.pathname)) {
      json(res, 410, { ok: false, error: "Unsafe legacy R2 mutation route is disabled; use /admin-api/r2-publish with manifest CAS." });
      req.resume();
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/r2-publish") {
      if (!requirePermission(req, account, "storage.manage", res)) return;
      const body = await readBody(req);
      const result = await safeR2ManifestPublish(body);
      json(res, 200, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/backup") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const scope = cleanText(url.searchParams.get("scope") || "all", 40);
      if (scope === "all") {
        let backup;
        try {
          // 与备份任务用同一个设置：不留本地副本时，下载整体备份也不在服务器上留文件。
          backup = await createCompleteBackup({ keepLocal: readBackupSettings().keepLocalCopy !== false });
          reportBackupOutcome("download", false);
        } catch (error) {
          if (error.code !== "BACKUP_BUSY") reportBackupOutcome("download", true);
          throw error;
        }
        req.__audit.summary = { scope: "all", complete: true, sha256: backup.sha256 };
        res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${backup.name}"`, "cache-control": "no-store" });
        res.end(backup.bytes);
        return;
      }
      const data = backupData(scope);
      if (!data) {
        json(res, 400, { ok: false, error: "Unknown backup scope." });
        return;
      }
      jsonDownload(res, `nkustudy-${scope}-backup-${data.createdAt.slice(0, 10)}.json`, data);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/backup-settings") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      json(res, 200, { ok: true, data: publicBackupSettings() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/backup-settings") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const body = await readBody(req);
      json(res, 200, { ok: true, data: await writeBackupSettings(body.data || {}) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/editor-settings") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, data: publicEditorSettings() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/editor-settings") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      json(res, 200, { ok: true, data: await writeEditorSettings(body.data || {}) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/site-icon") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      try {
        const bytes = await readSiteIconBody(req);
        const result = await writeSiteIconAssets({ bytes, dataDir, sharpImpl: sharp });
        req.__audit.action = "site-icon.updated";
        json(res, 200, { ok: true, data: { source: "custom", written: result.written } });
      } catch (error) {
        json(res, error.statusCode || 500, { ok: false, error: error.message, code: error.code || "SITE_ICON_UPLOAD_FAILED" });
      }
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/admin-api/site-icon") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const removed = removeSiteIconAssets(dataDir);
      req.__audit.action = "site-icon.reset";
      json(res, 200, { ok: true, data: { source: "default", removed } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/theme-settings") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, data: readThemeSettings(themeSettingsPath(dataDir)) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/theme-settings") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const input = body.data || {};
      const previous = readThemeSettings(themeSettingsPath(dataDir));
      // 语义：显式保存 active 且未显式操作默认时，默认跟随本次保存（保存即成为站点默认）；
      // 只有 presets 的「设为默认」显式传 customDefault，或清除默认的 DELETE 才单独改默认。
      const hasActive = Object.hasOwn(input, "active") || Object.hasOwn(input, "light") || Object.hasOwn(input, "dark");
      const nextActive = Object.hasOwn(input, "active") ? input.active : { light: input.light, dark: input.dark };
      const normalized = normalizeThemeSettings({
        active: nextActive,
        customDefault: Object.hasOwn(input, "customDefault") ? input.customDefault
          : (hasActive ? nextActive : previous.customDefault),
        presets: Object.hasOwn(input, "presets") ? input.presets : previous.presets,
      });
      const next = { ...normalized, updated: nowIso() };
      await jsonStore.write(themeSettingsPath(dataDir), next);
      req.__audit.action = "theme-settings.updated";
      json(res, 200, { ok: true, data: next });
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/admin-api/theme-settings") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const previous = readThemeSettings(themeSettingsPath(dataDir));
      // 恢复默认：仅回到管理员保存过的自定义默认；没有则不做任何回退（出厂配色不是恢复目标）。
      const next = {
        version: 2,
        updated: nowIso(),
        active: { ...previous.customDefault },
        customDefault: { ...previous.customDefault },
        presets: previous.presets || [],
      };
      await jsonStore.write(themeSettingsPath(dataDir), next);
      req.__audit.action = "theme-settings.reset";
      json(res, 200, { ok: true, data: next });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/backup-run") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const body = await readBody(req).catch(() => ({}));
      let parts = null;
      if (body && typeof body.parts === "object" && body.parts !== null && !Array.isArray(body.parts)) {
        parts = {};
        for (const key of ["siteData", "serverConfig", "courseFiles"]) {
          if (typeof body.parts[key] === "boolean") parts[key] = body.parts[key];
        }
      }
      const result = await runBackupJob({ manual: true, parts });
      json(res, result.ok === false ? (result.code === "BACKUP_PARTS_REQUIRED" ? 400 : 409) : 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/backup-test-webdav") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const body = await readBody(req);
      const result = await testWebdavDestination(body.destination || {});
      json(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/visit-stats") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, stats: readVisitStats(), summary: publicVisitStats() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/home") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(homePath, normalizeHome) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/home") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(homePath, body.data || {}, body.expectedRevision, normalizeHome);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/footer") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(footerPath, normalizeFooter) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/footer") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(footerPath, body.data || {}, body.expectedRevision, normalizeFooter);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    // 站点水印：全站页面背景上的文字。保存在 watermark.json，随站点重新发布生效。
    // 使用说明：Markdown，保存只落盘、不重建网站（面板打开时从接口读取，保存后立即生效）。读取只需登录，与「使用说明」页签不需要权限一致。
    // 插图归属 admin-guide：保存时 base64 自动上传并改写成网址，迁移后仍残留 data: URI 则返回 400（ADMIN_GUIDE_DATA_URI）。
    if (req.method === "GET" && url.pathname === "/admin-api/admin-guide") {
      json(res, 200, { ok: true, ...await readPublishedContent(adminGuidePath, normalizeAdminGuide) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/admin-guide") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(adminGuidePath, body.data || {}, body.expectedRevision, normalizeAdminGuide,
        { build: false, rejectDataUri: "ADMIN_GUIDE_DATA_URI" });
      if (result.ok) req.__audit.action = "admin-guide.updated";
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/watermark") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(watermarkPath, normalizeWatermark) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/watermark") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(watermarkPath, body.data || {}, body.expectedRevision, normalizeWatermark);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    // 站点公告：公告页与弹出提示的数据源。保存在 announcements.json，随站点重新发布生效；不合法的公告整份拒绝。
    // 插图归属 announcements：保存时 base64 自动上传并改写成网址，迁移后仍残留 data: URI 则返回 400（ANNOUNCEMENT_DATA_URI）。
    if (req.method === "GET" && url.pathname === "/admin-api/announcements") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(announcementsPath, normalizeAnnouncements) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/announcements") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(announcementsPath, body.data || {}, body.expectedRevision, normalizeAnnouncements, { rejectDataUri: "ANNOUNCEMENT_DATA_URI" });
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    // 小程序公告：与站点公告是两份数据，小程序通过 GET /api/v1/mp/announcements 读取。保存在 mp-announcements.json，
    // 保存只落盘、不重建网站（公开接口缓存 60 秒，约一分钟内生效）；revision 冲突检测、审计与图片孤儿清理照常。
    // 正文里的 data: URI（内嵌 base64）不做迁移，由模型直接拒绝（400 MP_ANNOUNCEMENT_DATA_URI）。
    if (req.method === "GET" && url.pathname === "/admin-api/mp-announcements") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(mpAnnouncementsPath, normalizeMpAnnouncements) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/mp-announcements") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(mpAnnouncementsPath, body.data || {}, body.expectedRevision, normalizeMpAnnouncements, { build: false, migrateImages: false });
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/donate") {
      if (!requirePermission(req, account, "content.read", res)) return;
      // 首次读取自愈：donate.json 尚未保存过时用默认文案初始化，避免 ENOENT
      try {
        jsonStore.readSync(donatePath);
      } catch {
        await jsonStore.update(donatePath, () => normalizeDonate(structuredClone(DEFAULT_DONATE_CONTENT)), { initialize: normalizeDonate(structuredClone(DEFAULT_DONATE_CONTENT)), mode: 0o600 });
      }
      json(res, 200, { ok: true, ...await readPublishedContent(donatePath, normalizeDonate) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/donate") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(donatePath, body.data || {}, body.expectedRevision, normalizeDonate);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/privacy") {
      if (!requirePermission(req, account, "content.read", res)) return;
      try { jsonStore.readSync(privacyPath); } catch {
        await jsonStore.update(privacyPath, () => normalizePrivacy(structuredClone(DEFAULT_PRIVACY_CONTENT)), { initialize: normalizePrivacy(structuredClone(DEFAULT_PRIVACY_CONTENT)), mode: 0o600 });
      }
      json(res, 200, { ok: true, ...await readPublishedContent(privacyPath, normalizePrivacy),
        customNeedsReview: effectivePrivacyDocument(jsonStore.readSync(privacyPath)).customNeedsReview });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/privacy") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(privacyPath, body.data || {}, body.expectedRevision, normalizePrivacy);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    /** 依法调取：聚合账号/内容/日志/处置证据。每次调用均留痕。 */
    if (req.method === "GET" && url.pathname === "/admin-api/law-query") {
      // C-08: requireAuth above accepts every enabled administrator.
      try {
        const result = lawQueryService.query(url.searchParams);
        req.__audit.target = result.query.target;
        Object.assign(req.__audit.summary, lawResultAuditMetadata(result, secret));
        Object.assign(req.__audit.summary, { counts: result.counts, returned: { reviews: result.reviews.length, feedback: result.feedback.length, logs: result.security_logs.length, audit: result.admin_audit.length }, complete: result.complete });
        json(res, 200, { ok: true, audit_event_id: req.__audit.eventId, data: result });
      } catch (error) {
        const status = Number(error.statusCode) || 500;
        json(res, status, { ok: false, code: error.code || "LAW_QUERY_FAILED", error: status < 500 ? error.message : "查询失败，请重试或联系维护者。", audit_event_id: req.__audit.eventId });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/law-export") {
      // C-08: requireAuth above accepts every enabled administrator.
      try {
        const result = lawQueryService.export(url.searchParams);
        req.__audit.target = result.query.target;
        Object.assign(req.__audit.summary, lawResultAuditMetadata(result, secret));
        const body = JSON.stringify({ exported_at: new Date().toISOString(), exported_by: account.username, audit_event_id: req.__audit.eventId, ...result }, null, 2);
        const bytes = Buffer.byteLength(body);
        if (bytes > 32 * 1024 * 1024) throw Object.assign(new Error("导出超过32 MiB，请缩小日志时间范围或改按内容ID导出。"), { statusCode: 413, code: "LAW_EXPORT_TOO_LARGE" });
        const sha256 = createHash("sha256").update(body).digest("hex");
        Object.assign(req.__audit.summary, { counts: result.counts, complete: true, bytes, sha256 });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="law-export-${Date.now()}.json"`, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-content-sha256": sha256 });
        res.end(body);
      } catch (error) {
        const status = Number(error.statusCode) || 500;
        json(res, status, { ok: false, code: error.code || "LAW_EXPORT_FAILED", error: status < 500 ? error.message : "导出失败，请重试或联系维护者。", audit_event_id: req.__audit.eventId });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/law-logs") {
      // Reading the history is audited, but does not add a query to that same history.
      try {
        const params = url.searchParams;
        const result = lawLogStore.query({ actor: params.get("actor"), type: params.get("type"), exported: params.get("exported"), from: params.get("from"), to: params.get("to"), page: params.get("page"), pageSize: params.get("page_size") });
        Object.assign(req.__audit.summary, { total: result.total, returned: result.items.length, page: result.page });
        json(res, 200, { ok: true, ...result });
      } catch (error) {
        const status = Number(error.statusCode) || 500;
        json(res, status, { ok: false, code: error.code || "LAW_LOGS_FAILED", error: status < 500 ? error.message : "调取记录读取失败，请重试或联系维护者。" });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/donate-stats") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, data: { summary: donateOrderStore.summary(), recent: donateOrderStore.listRecent(Number(url.searchParams.get("limit")) || 2000) } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/donate-pay") {
      if (!requirePermission(req, account, "services.manage", res)) return;
      json(res, 200, { ok: true, data: donatePayStore.masked() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/donate-pay") {
      if (!requirePermission(req, account, "services.manage", res)) return;
      const body = await readBody(req);
      try {
        const data = await donatePayStore.update(body || {});
        json(res, 200, { ok: true, data });
      } catch (error) {
        json(res, 400, { ok: false, error: String(error.message || "支付配置无效。") });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/about") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(aboutPath, normalizeAbout) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/about") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(aboutPath, body.data || {}, body.expectedRevision, normalizeAbout);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    // 校园地图介绍页（/map/）：保存在 campus-map-page.json，随站点重新发布生效。地图本体在 /campus-map/，是不经这里的独立静态页面。
    if (req.method === "GET" && url.pathname === "/admin-api/campus-map-page") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(campusMapPagePath, normalizeCampusMapPage) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/campus-map-page") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const data = { ...(body.data || {}), updated: new Date().toISOString() };
      const result = await publishContent(campusMapPagePath, data, body.expectedRevision, normalizeCampusMapPage);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/participate") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(participatePath, normalizeParticipate) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/participate") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(participatePath, body.data || {}, body.expectedRevision, normalizeParticipate);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/links") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await readPublishedContent(linksPath, normalizeLinks) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/links") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publishContent(linksPath, body.data || {}, body.expectedRevision, normalizeLinks);
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/feedback") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await moderationService("feedback").read() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin-api/feedback") {
      if (!requirePermission(req, account, "content.moderate", res)) return;
      json(res, 200, { ok: true, ...await updateModerationDocument("feedback", req, await readBody(req), { legacy: true }) });
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/admin-api/feedback/settings") {
      if (!requirePermission(req, account, "content.moderate", res)) return;
      json(res, 200, { ok: true, ...await updateModerationDocument("feedback", req, await readBody(req)) });
      return;
    }
    // GET/PATCH /admin-api/feedback/:id
    const feedbackItemRoute = url.pathname.match(/^\/admin-api\/feedback\/([^/]+)$/);
    if (feedbackItemRoute && (req.method === "GET" || req.method === "PATCH")) {
      if (!requirePermission(req, account, req.method === "GET" ? "content.read" : "content.moderate", res)) return;
      const service = moderationService("feedback", req);
      const id = decodePathPart(feedbackItemRoute[1]);
      req.__audit.target = `feedback:${id}`;
      const result = req.method === "GET" ? await service.get(id) : await service.patchItem(id, await readBody(req), account.username);
      if (req.method === "PATCH") publicApiService.invalidateSnapshot();
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/reviews") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await moderationService("reviews").read() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin-api/reviews") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      json(res, 200, { ok: true, ...await updateModerationDocument("reviews", req, await readBody(req), { legacy: true }) });
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/admin-api/reviews/settings") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      json(res, 200, { ok: true, ...await updateModerationDocument("reviews", req, await readBody(req)) });
      return;
    }
    // GET/PATCH /admin-api/reviews/:id
    const reviewsItemRoute = url.pathname.match(/^\/admin-api\/reviews\/([^/]+)$/);
    if (reviewsItemRoute && (req.method === "GET" || req.method === "PATCH")) {
      if (!requirePermission(req, account, req.method === "GET" ? "content.read" : "content.edit", res)) return;
      const service = moderationService("reviews", req);
      const id = decodePathPart(reviewsItemRoute[1]);
      req.__audit.target = `review:${id}`;
      const result = req.method === "GET" ? await service.get(id) : await service.patchItem(id, await readBody(req), account.username);
      if (req.method === "PATCH") publicApiService.invalidateSnapshot();
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/catalog/import-courses") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      try {
        const category = cleanText(body?.category, 40) || "通识选修课";
        const term = cleanText(body?.term, 40) || "E课";
        const dryRun = body?.dry_run === true;
        const { manifest, revision } = await manifestService.readWithRevision();
        const result = buildCatalogCourseImports(manifest, courseCatalog.courses, { category, term, date: today() });
        if (dryRun || !result.created) {
          json(res, 200, { ok: true, data: { ...result, courses: undefined, dryRun } });
          return;
        }
        const published = await manifestService.publish({ ...manifest, courses: [...manifest.courses, ...result.courses] }, { expectedRevision: revision, deletedCourseUids: [] });
        json(res, 200, { ok: true, data: { category, term, created: result.created, skipped: result.skipped, revision: published.revision, dryRun: false } });
      } catch (error) {
        json(res, Number(error.statusCode) || 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/catalog/courses") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      try {
        const manifestTitles = new Set((jsonStore.readSync(manifestPath).courses || []).map((course) => String(course.title)));
        const course = await courseCatalog.addCourse({
          name: body?.name,
          categories: body?.categories,
          teachers: body?.teachers,
          terms: body?.terms,
          manifestTitles,
        });
        Promise.resolve(notifyModerators({
          type: "catalog-course.added",
          lines: [
            `**课程**：${course.name}`,
            `**教师**：${course.teachers.join("、") || "-"}`,
            ...(course.categories.length ? [`**学院**：${course.categories.join("、")}`] : []),
            ...(course.terms.length ? [`**学期**：${course.terms.join("、")}`] : []),
          ],
        })).catch(() => {});
        json(res, 200, { ok: true, data: { submitted: true, course } });
      } catch (error) {
        json(res, Number(error.statusCode) || 400, { ok: false, error: String(error.message || "课程信息无效。"), code: error.code || "INVALID_CATALOG_COURSE" });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/session") {
      const reviewData = readReviews();
      const feedbackData = readFeedback();
      json(res, 200, { ok: true, data: {
        username: account.username,
        permissions: account.permissions,
        mustChangePassword: account.mustChangePassword,
        pendingReviews: (reviewData.reviews || []).filter((review) => String(review.status || "pending") === "pending" && !review.hidden).length,
        logHealth: { user: securityLogStore.writer.health(), admin: accountsStore.writer.health(), law: lawLogStore.writer.health() },
        openFeedback: (feedbackData.items || []).filter((item) => !item.hidden && ["open", "processing"].includes(item.handlingStatus || "open")).length,
      } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/manifest") {
      if (!requirePermission(req, account, "content.read", res)) return;
      json(res, 200, { ok: true, ...await manifestService.readWithRevision() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/manifest") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await publish(body.manifest, { expectedRevision: body.expectedRevision, deletedCourseUids: body.deletedCourseUids });
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/manifest-draft") {
      if (!requirePermission(req, account, "content.edit", res)) return;
      const body = await readBody(req);
      const result = await saveManifestDraft(body.manifest, { expectedRevision: body.expectedRevision, deletedCourseUids: body.deletedCourseUids });
      json(res, result.ok ? 200 : result.statusCode || 400, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/notify-settings") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      json(res, 200, { ok: true, data: await feishuNotify.describe() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/notify-settings") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const body = await readBody(req);
      try {
        const data = await feishuNotify.setGuideFeedbackEnabled(body.guide_feedback_enabled === true);
        json(res, 200, { ok: true, data });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/notify-bots") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const body = await readBody(req);
      try {
        const data = await feishuNotify.upsertBot(body);
        json(res, 200, { ok: true, data });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const notifyBotMatch = url.pathname.match(/^\/admin-api\/notify-bots\/([^/]+)$/);
    if (req.method === "DELETE" && notifyBotMatch) {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const result = await feishuNotify.removeBot(decodePathPart(notifyBotMatch[1]));
      json(res, 200, { ok: true, data: result });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/notify-test") {
      if (!requirePermission(req, account, "backup.manage", res)) return;
      const body = await readBody(req).catch(() => ({}));
      const described = await feishuNotify.describe();
      const bots = described.bots || [];
      const target = body.botId ? bots.find((bot) => bot.id === body.botId) : bots.find((bot) => bot.enabled);
      if (!target) {
        json(res, 400, { ok: false, error: "没有可测试的机器人。" });
        return;
      }
      const result = await feishuNotify.sendToBot(target.id, { title: "NKUStudy 通知测试", lines: [`**机器人**：${target.name}`, "这是一条测试卡片，仅发送给该机器人。", `**触发人**：${account.username}`] });
      json(res, result.sent ? 200 : 400, { ok: result.sent, ...(result.sent ? { data: { bot: target.name } } : { error: `发送失败：${result.reason}` }) });
      return;
    }

    const mpUserBlockMatch = url.pathname.match(/^\/admin-api\/mp-users\/([^/]+)\/blocked$/);
    if (req.method === "POST" && mpUserBlockMatch) {
      if (!requirePermission(req, account, "content.moderate", res)) return;
      const body = await readBody(req);
      try {
        const id = decodePathPart(mpUserBlockMatch[1]);
        const before = mpAuthService.db.prepare("SELECT blocked FROM mp_users WHERE id=?").get(id);
        req.__audit.target = `user:${id}`;
        req.__audit.summary = { blocked: { before: before?.blocked === 1, after: body.blocked === true } };
        const data = mpAuthService.setUserBlocked(id, body.blocked === true);
        json(res, 200, { ok: true, data: { id: data.id, blocked: data.blocked === 1 } });
      } catch (error) {
        json(res, Number(error.statusCode) || 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/mp-users") {
      if (!requirePermission(req, account, "content.read", res)) return;
      const beijingDay = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const dayStartMs = Date.parse(`${beijingDay}T00:00:00+08:00`);
      json(res, 200, { ok: true, data: mpAuthService.adminOverview({ dayStartMs }) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/service-keys") {
      if (!requirePermission(req, account, "services.manage", res)) return;
      json(res, 200, { ok: true, data: await serviceAuthStore.list() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/service-keys") {
      if (!requirePermission(req, account, "services.manage", res)) return;
      const body = await readBody(req);
      try {
        const created = await serviceAuthStore.create({ name: body.name, note: body.note, dailyQuota: body.daily_quota });
        json(res, 200, { ok: true, data: created });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/ai-settings") {
      if (!requirePermission(req, account, "ai.manage", res)) return;
      json(res, 200, { ok: true, data: aiProviderStore.masked() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/ai-settings") {
      if (!requirePermission(req, account, "ai.manage", res)) return;
      const body = await readBody(req);
      try {
        const data = await aiProviderStore.update(aiSettingsWriteRequest(body));
        json(res, 200, { ok: true, data });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/ai-settings/test") {
      if (!requirePermission(req, account, "ai.manage", res)) return;
      const body = await readBody(req);
      const startedAt = Date.now();
      try {
        const runtime = aiProviderStore.preview(aiSettingsWriteRequest(body));
        if (!runtime.enabled) {
          json(res, 200, { ok: true, data: { ok: false, reason: "AI_QUESTION_DISABLED", latency_ms: 0 } });
          return;
        }
        if (!runtime.api_key) {
          json(res, 200, { ok: true, data: { ok: false, reason: "API_KEY_MISSING", latency_ms: 0 } });
          return;
        }
        const { createQwenProviderFromEnv } = await import("./qwen-provider.mjs");
        const provider = createQwenProviderFromEnv({
          DASHSCOPE_API_KEY: runtime.api_key,
          QWEN_BASE_URL: runtime.base_url,
          QWEN_MODEL: runtime.model,
          QWEN_MAX_TOKENS: String(runtime.max_tokens),
        });
        const answer = await provider([{ role: "user", content: "请只回复两个字：正常" }], { timeoutMs: 15_000 });
        const latency = Date.now() - startedAt;
        const preview = String(answer || "").trim().slice(0, 40);
        json(res, 200, { ok: true, data: { ok: true, model: runtime.model, latency_ms: latency, preview } });
      } catch (error) {
        json(res, 200, { ok: true, data: { ok: false, reason: "PROVIDER_ERROR", error: String(error.message || error).slice(0, 120), latency_ms: Date.now() - startedAt } });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/campus-network") {
      if (!requirePermission(req, account, "campus-network.manage", res)) return;
      const result = await handleCampusNetworkAdmin({ store: campusNetworkStore, method: "GET", env: process.env });
      json(res, result.status, result.body);
      return;
    }

    if (req.method === "PUT" && url.pathname === "/admin-api/campus-network") {
      if (!requirePermission(req, account, "campus-network.manage", res)) return;
      const body = await readBody(req);
      // 保存前的设置，只用来在审计摘要里写出「从哪种模式改成哪种模式」；配置损坏时按未知处理。
      let previous = null;
      try { previous = campusNetworkStore.read().settings; } catch { previous = null; }
      const result = await handleCampusNetworkAdmin({ store: campusNetworkStore, method: "PUT", body, env: process.env });
      if (result.status < 300) {
        req.__audit.action = "campus-network.updated";
        // 摘要只记录变化前后的模式、网段数量是否变化和签名的后端；不把网段本身或任何密钥写进审计日志。
        const signing = result.body.privateDownloads?.mode === "forwarded" ? "forwarded" : result.body.privateDownloads?.ready ? "presigned" : "unenforced";
        req.__audit.summary = {
          mode: { before: previous?.mode ?? null, after: result.body.data.mode },
          cidrCount: result.body.data.cidrs.length,
          cidrsChanged: previous ? JSON.stringify(previous.cidrs) !== JSON.stringify(result.body.data.cidrs) : null,
          signing,
        };
      }
      json(res, result.status, result.body);
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/service-keys-settings") {
      if (!requirePermission(req, account, "services.manage", res)) return;
      const body = await readBody(req);
      try {
        const settings = await serviceAuthStore.writeSettings(body.settings || body || {});
        json(res, 200, { ok: true, data: settings });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const serviceKeyEnabledMatch = url.pathname.match(/^\/admin-api\/service-keys\/([^/]+)\/enabled$/);
    if (req.method === "POST" && serviceKeyEnabledMatch) {
      if (!requirePermission(req, account, "services.manage", res)) return;
      const body = await readBody(req);
      try {
        await serviceAuthStore.setEnabled(decodePathPart(serviceKeyEnabledMatch[1]), body.enabled === true);
        json(res, 200, { ok: true, data: await serviceAuthStore.list() });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const serviceKeyQuotaMatch = url.pathname.match(/^\/admin-api\/service-keys\/([^/]+)\/daily-quota$/);
    if (req.method === "POST" && serviceKeyQuotaMatch) {
      if (!requirePermission(req, account, "services.manage", res)) return;
      const body = await readBody(req);
      try {
        await serviceAuthStore.setDailyQuota(decodePathPart(serviceKeyQuotaMatch[1]), body.daily_quota);
        json(res, 200, { ok: true, data: await serviceAuthStore.list() });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const serviceKeyMatch = url.pathname.match(/^\/admin-api\/service-keys\/([^/]+)$/);
    if (req.method === "DELETE" && serviceKeyMatch) {
      if (!requirePermission(req, account, "services.manage", res)) return;
      try {
        await serviceAuthStore.remove(decodePathPart(serviceKeyMatch[1]));
        json(res, 200, { ok: true, data: await serviceAuthStore.list() });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/accounts") {
      if (!requirePermission(req, account, "accounts.manage", res)) return;
      json(res, 200, { ok: true, data: { accounts: accountsStore.list(), permissionPoints: ADMIN_PERMISSION_POINTS, rolePresets: ADMIN_ROLE_PRESETS } });
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/accounts") {
      if (!requirePermission(req, account, "accounts.manage", res)) return;
      const body = await readBody(req);
      try {
        const created = accountsStore.create({
          username: body.username,
          password: body.password,
          permissions: body.permissions,
          mustChangePassword: body.mustChangePassword !== false,
          createdBy: account.username,
        });
        json(res, 200, { ok: true, data: created });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const accountPatchMatch = url.pathname.match(/^\/admin-api\/accounts\/([^/]+)$/);
    if (req.method === "PATCH" && accountPatchMatch && /^\d+$/.test(accountPatchMatch[1])) {
      if (!requirePermission(req, account, "accounts.manage", res)) return;
      const body = await readBody(req);
      try {
        const updated = accountsStore.updateSettings(Number(accountPatchMatch[1]), {
          permissions: body.permissions,
          enabled: body.enabled,
          mustChangePassword: body.mustChangePassword,
        });
        json(res, 200, { ok: true, data: updated });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    // 管理员重置他人密码：路径为 /accounts/{id}/password（与前端约定一致；单段 POST 不再受理）
    const accountPasswordMatch = url.pathname.match(/^\/admin-api\/accounts\/([^/]+)\/password$/);
    if (req.method === "POST" && accountPasswordMatch && /^\d+$/.test(accountPasswordMatch[1])) {
      if (!requirePermission(req, account, "accounts.manage", res)) return;
      const body = await readBody(req);
      try {
        accountsStore.setPassword(Number(accountPasswordMatch[1]), body.password, { forceChangeNextLogin: body.mustChangePassword === true });
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const accountDeleteMatch = url.pathname.match(/^\/admin-api\/accounts\/([^/]+)$/);
    if (req.method === "DELETE" && accountDeleteMatch && /^\d+$/.test(accountDeleteMatch[1])) {
      if (!requirePermission(req, account, "accounts.manage", res)) return;
      try {
        accountsStore.remove(Number(accountDeleteMatch[1]), { actorUsername: account.username });
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin-api/me/password") {
      const body = await readBody(req);
      const fresh = accountsStore.verify(account.username, body.currentPassword);
      if (!fresh) {
        json(res, 403, { ok: false, error: "当前密码不正确。" });
        return;
      }
      try {
        accountsStore.setPassword(account.id, body.newPassword);
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/admin-api/audit") {
      // C-08: all enabled administrators may query logs.
      const data = url.searchParams.get("kind") === "user" ? securityLogStore.query({
        userId: url.searchParams.has("user_id") ? url.searchParams.get("user_id") : undefined,
        targetType: url.searchParams.get("target_type"), targetId: url.searchParams.get("target_id"),
        action: url.searchParams.get("action"), from: url.searchParams.get("from") || 0, to: url.searchParams.get("to") || Date.now(),
        page: url.searchParams.get("page"), pageSize: url.searchParams.get("page_size"),
      }) : accountsStore.queryAudit({
        includeArchived: true, target: url.searchParams.get("target") || "",
        from: url.searchParams.get("from") || 0, to: url.searchParams.get("to") || Date.now(),
        page: url.searchParams.get("page") || 1,
        pageSize: url.searchParams.get("page_size") || 50,
        username: cleanText(url.searchParams.get("username") || "", 64),
        action: cleanText(url.searchParams.get("action") || "", 64),
      });
      req.__audit.summary = { kind: url.searchParams.get("kind") === "user" ? "user" : "admin", page: data.page, pageSize: data.page_size, total: data.total, returned: data.items.length };
      json(res, 200, { ok: true, data, logHealth: { user: securityLogStore.writer.health(), admin: accountsStore.writer.health(), law: lawLogStore.writer.health() } });
      return;
    }

    json(res, 404, { ok: false, error: "Not found" });
  } catch (error) {
    const statusCode = Number(error.statusCode) || 500;
    const blockedAction = error.code === "BACKUP_BUSY" && USER_EVENT_ACTIONS[`${req.method} ${url.pathname}`];
    if (blockedAction) {
      try { securityLogStore.record({ action: blockedAction, userId: mpAuthService.auditUserId(authorizationOf(req)), path: url.pathname,
        ip: clientIp(req), userAgent: req.headers["user-agent"] || "", result: "error", detail: "status=503 code=BACKUP_BUSY" }); }
      catch (logError) { console.error(JSON.stringify({ component: "durable-log", code: logError.code || "LOG_UNAVAILABLE" })); }
    }
    if (req.__userEvent) {
      req.__userEvent.userId = error.userId || req.__userEvent.userId;
      req.__userEvent.code = error.code || `HTTP_${statusCode}`;
    }
    const authenticatedAdmin = Boolean(url?.pathname.startsWith("/admin-api/") && sessionStore.validate(cookie(req, adminCookieName)));
    if (statusCode >= 500) console.error(`Request failed (${req.method} ${url?.pathname || "unknown"}): ${error.code || "INTERNAL_ERROR"}`);
    try {
      json(res, statusCode, {
        ok: false,
        error: statusCode < 500 || authenticatedAdmin ? error.message : "Internal server error.",
        code: error.code,
        currentRevision: error.currentRevision,
        ...(authenticatedAdmin ? { currentItem: error.currentItem, currentItemRevision: error.currentItemRevision,
          currentSettings: error.currentSettings, currentSettingsRevision: error.currentSettingsRevision } : {}),
      });
    } catch (logError) {
      // The failure response must not recurse through an unavailable audit sink.
      console.error(JSON.stringify({ component: "durable-log", phase: "response", code: logError.code || "LOG_UNAVAILABLE" }));
      if (!res.headersSent && !res.destroyed) {
        rawWriteHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: false, code: "LOG_OUTCOME_UNKNOWN", error: "日志存储故障，操作状态需核对，请勿重复提交。" }));
      } else res.destroy();
    }
  } finally { leaveRequest?.(); }
});

server.listen(port, host, () => {
  console.log(`NKUStudy admin API listening on http://${host}:${port}`);
  startBackupScheduler();
  startDigestScheduler();
  donateOrderCloser.start();
  reportOpsHealth();
  setInterval(reportOpsHealth, 30_000).unref();
  if (deletionService) setInterval(async () => {
    if (shuttingDown || snapshotGate.locked) return;
    const leave = snapshotGate.enter();
    try { await deletionService.resume(); }
    catch { console.error("Account deletion retry failed; reconciliation required."); }
    finally { leave(); }
  }, 60_000).unref();
  uploadPendingAuditArchive().catch(() => {});
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  donateOrderCloser.stop();
  for (const child of activeChildren) terminateChildTree(child);
  server.close(() => {
    try {
      securityLogStore.close();
      lawLogStore.close();
      sessionStore.close();
      accountsStore.close();
      mpAuthService.close();
      mpFavoritesService.close();
      rateLimiter.close();
      process.exit(0);
    } catch (error) {
      console.error(`Shutdown after ${signal} failed: ${error.message}`);
      process.exit(1);
    }
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
