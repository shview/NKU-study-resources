// 备份任务里与时间有关的几条规则，单独放出来便于测试。

// 一次备份里留给课程文件同步的总时间。主站服务器的出口带宽很小（2026-12-06 实测到 123 云盘约 0.4MB/s），
// 7.5GB 的课程文件第一次要分几个晚上传完：到点就停，下次从账本接着传。
// 手动执行时页面请求等不了太久，只给 30 分钟。
export const COURSE_SYNC_TIME_BUDGET_MS = Object.freeze({ manual: 30 * 60 * 1000, scheduled: 3 * 60 * 60 * 1000 });

// 自动备份没完成时每小时重试一次，但只在第一次失败之后的这个窗口内：不在白天反复重传。
// 过了窗口就等第二天的计划时间；告警状态保持为故障，恢复之前不会清除。
export const SCHEDULED_BACKUP_RETRY_WINDOW_MS = 5 * 60 * 60 * 1000;

// 每个目的地各分到一段同步时间，按顺序使用；前面的没用完的时间自然留给后面的。
export function courseSyncDeadlines(count, { manual = false, now = Date.now() } = {}) {
  const budget = COURSE_SYNC_TIME_BUDGET_MS[manual ? "manual" : "scheduled"];
  return Array.from({ length: Math.max(0, Number(count) || 0) }, (_, index) => now + (budget * (index + 1)) / Math.max(1, count));
}

// 到了计划时间要不要再跑一次：firstFailure 是今天第一次失败的时刻（今天还没失败过就是 null）。
export function scheduledBackupShouldRetry({ firstFailure, now = Date.now() } = {}) {
  return firstFailure === null || now - firstFailure < SCHEDULED_BACKUP_RETRY_WINDOW_MS;
}
