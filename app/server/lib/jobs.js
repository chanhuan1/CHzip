"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  CRYPTO,
  JOB,
  LIMITS,
  PERMISSIONS,
  TIMEOUTS,
} = require("./constants");
const { acquireFileLock, overwriteFileSync } = require("./fs-utils");

const TERMINAL_STATUSES = new Set(JOB.TERMINAL_STATUSES);

function nowIso() {
  return new Date().toISOString();
}

// countActive / listAndTrimHistory / removeAllFinished / cleanupExpired 各自
// readdirSync 一遍 jobs 目录，看似可合并为一次共享扫描。但 jobsDir 条目上限
// 约 30（历史 20 + 并发上限 + 少量过期残留），一次 readdir 是微秒级；同一
// 请求内也没有同一函数的重复调用。合并带来的代码复杂度不值这个收益——
// 保持各自独立、按需调用。
class JobStore {
  constructor(runtimeRoot) {
    this.runtimeRoot = runtimeRoot;
    this.jobsDir = path.join(runtimeRoot, "jobs");
    fs.mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
  }

  validateId(jobId) {
    if (!/^[a-f0-9]{32}$/.test(jobId || "")) {
      throw new Error("无效的任务 ID");
    }
  }

  jobPath(jobId) {
    this.validateId(jobId);
    return path.join(this.jobsDir, `${jobId}.json`);
  }

  dataDir(jobId) {
    this.validateId(jobId);
    return path.join(this.jobsDir, `${jobId}.d`);
  }

  read(jobId) {
    const filePath = this.jobPath(jobId);
    // 直接读，靠 ENOENT 判断不存在；省掉一次 existsSync 的 stat。
    // 注意：只有 ENOENT 返回 null，JSON 损坏等其它错误必须照旧抛出。
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  // 批量扫描目录时使用：单个任务 JSON 损坏或并发删除时返回 null，
  // 防止一条坏记录把任务中心、并发计数或历史清空永久拖垮。
  readSafe(jobId) {
    try {
      return this.read(jobId);
    } catch (error) {
      return null;
    }
  }

  withLock(jobId, callback) {
    const lockPath = `${this.jobPath(jobId)}.lock`;
    // 复用 fs-utils 的锁实现：它会在 EEXIST 时检查锁文件 mtime，
    // 超过 staleMs 视为陈旧锁回收。原先这里只 sleep 不回收，
    // 一旦 worker 被 SIGKILL，残留的 .lock 会让该任务永久卡死。
    let lock;
    try {
      lock = acquireFileLock(lockPath, {
        maxAttempts: TIMEOUTS.LOCK_MAX_ATTEMPTS,
        retryMs: TIMEOUTS.LOCK_RETRY_MS,
        staleMs: TIMEOUTS.STALE_LOCK_MS,
      });
    } catch (error) {
      if (error.code === "LOCK_BUSY") {
        throw new Error("任务状态文件正忙");
      }
      throw error;
    }
    try {
      return callback();
    } finally {
      lock.release();
    }
  }

  write(job) {
    const filePath = this.jobPath(job.id);
    const temporaryPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(job, null, 2), {
      encoding: "utf8",
      mode: PERMISSIONS.MODE_FILE_SECRET,
    });
    fs.renameSync(temporaryPath, filePath);
    return job;
  }

  create(input) {
    const id = crypto.randomBytes(CRYPTO.JOB_ID_BYTES).toString("hex");
    const job = {
      id,
      requestId: input.requestId || "",
      // 任务类型（F6）：extract=解压（默认）/test=完整性体检。一次扩齐避免
      // 多次 schema 漂移；旧 job JSON 缺这些字段，各消费方用 || 默认值兜底。
      kind: input.kind || "extract",
      status: "queued",
      archivePath: input.archivePath,
      outputDir: input.outputDir,
      outputOwned: input.outputOwned !== false,
      // 解压冲突策略（F1）：rename/overwrite/skip/keepNew，worker 映射到 -ao*。
      conflictPolicy: input.conflictPolicy || "rename",
      // 自动拍平是用户可选项；旧任务 JSON 没有该字段时仍按原默认行为开启。
      autoFlatten: input.autoFlatten !== false,
      // 压缩包名主干（F2）：用于「拍平同名一层目录」的比对。
      outputStem: input.outputStem || "",
      // 失败保留部分成果（F8）：非源文件问题时已解压文件保留，置 true。
      partialSuccess: false,
      // 智能拍平（F2）：成功收尾时若上移了内容，置 true 并记 flattenNote。
      flattened: false,
      flattenNote: "",
      // 解压成功后自动删除源压缩包
      deleteSource: Boolean(input.deleteSource),
      deletedSourceCount: 0,
      deleteSourceNote: "",
      selection: input.selection || null,
      sevenZipPath: input.sevenZipPath || "",
      sevenZipSource: input.sevenZipSource || "",
      codePage: input.codePage || "auto",
      selectionFile: input.selectionFile || "",
      passwordFile: input.passwordFile || "",
      // 选择性解压在 CGI 阶段已经做过安全列表校验；worker 校验源指纹一致
      // 后复用该摘要，避免大包/加密包重复跑一次 7z l。
      validatedListing: input.validatedListing || null,
      partCount: input.partCount || 1,
      sourceFingerprint: input.sourceFingerprint || [],
      // 源压缩包总字节数（全卷合计）：worker 估算解压吞吐用。
      // 创建任务时从指纹里汇总，worker 不再重复 stat。
      sizeBytes: input.sizeBytes || 0,
      processGroupPid: null,
      workerPid: null,
      workerClaimedAt: "",
      progress: 0,
      currentFile: "",
      log: "",
      error: null,
      startedAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      createdAt: nowIso(),
    };
    fs.mkdirSync(this.dataDir(id), { recursive: true, mode: PERMISSIONS.MODE_DIR });
    return this.withLock(id, () => this.write(job));
  }

  update(jobId, mutator) {
    return this.withLock(jobId, () => {
      const current = this.read(jobId);
      if (!current) {
        throw new Error("任务不存在或已过期");
      }
      const updated = mutator({ ...current });
      if (!updated || updated.id !== jobId) {
        throw new Error("任务更新结果无效");
      }
      return this.write(updated);
    });
  }

  // 节流的过期清理：cleanupExpired() 要扫三遍目录 + 逐个读 job，
  // 而 status 是 1s 一次轮询。用 runtimeRoot 下的 cleanup.stamp 记录上次
  // 真正扫描的时间（CGI 每请求一个新进程，内存态无法跨请求，必须落盘），
  // 只有距上次扫描超过 minIntervalMs 才真正执行。
  // 返回 null 表示本次被节流跳过。
  cleanupExpiredIfDue(options = {}) {
    const minIntervalMs = options.minIntervalMs ?? TIMEOUTS.CLEANUP_MIN_INTERVAL_MS;
    const nowMs = options.nowMs ?? Date.now();
    const stampPath = path.join(this.runtimeRoot, "cleanup.stamp");
    let lastRunMs = null;
    try {
      lastRunMs = fs.statSync(stampPath).mtimeMs;
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    // minIntervalMs <= 0 表示「禁用节流」：必须显式放行，否则文件系统
    // 时间戳精度可能导致 stamp mtime 略快于 Date.now()，产生负值而误触发。
    if (
      minIntervalMs > 0
      && lastRunMs !== null
      && nowMs - lastRunMs < minIntervalMs
    ) {
      return null;
    }
    const removed = this.cleanupExpired(options);
    try {
      fs.writeFileSync(stampPath, "", {
        encoding: "utf8",
        mode: PERMISSIONS.MODE_FILE_SECRET,
      });
    } catch (error) {
      // 时间戳写失败不影响清理结果本身，下个请求会重试。
    }
    return removed;
  }

  cleanupExpired(options = {}) {
    const now = options.now || new Date();
    const maxAgeMs = options.maxAgeMs || JOB.EXPIRY_MS;
    const batchSize = options.batchSize || LIMITS.MAX_CLEANUP_BATCH_SIZE;
    // 注入点：单测用它模拟「statSync 时条目已被并发删除」这类竞态。
    const fsModule = options.fsModule || fs;
    const checkProcess = options.processExists || ((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error.code === "ESRCH") {
          return false;
        }
        throw error;
      }
    });
    const removed = [];

    // worker 收尾会同时删除 job JSON、<id>.d 目录与锁文件，过期清理与之并发
    // 时任何一步都可能扑空（ENOENT）；目录权限异常则可能 EPERM/EACCES。
    // 清理是「顺手做」的事，失败必须就地吞掉，不能冒到调用方的请求里。
    const tryRemove = (target, removeOptions) => {
      try {
        fsModule.rmSync(target, removeOptions);
        return true;
      } catch (error) {
        return false;
      }
    };
    const statMtimeMs = (target) => {
      try {
        return fsModule.statSync(target).mtimeMs;
      } catch (error) {
        return null;
      }
    };

    // 一次目录遍历同时完成「过期任务删除」与「残留 lock/tmp/.d 清理」。
    // 原先扫两遍，且第一遍对每个条目无条件 statSync —— worker 收尾可能在
    // readdir 与 stat 之间把条目删掉，ENOENT 就直接冒到请求层。
    for (const entry of fsModule.readdirSync(this.jobsDir, { withFileTypes: true })) {
      const name = entry.name;
      const entryPath = path.join(this.jobsDir, name);

      if (entry.isFile() && /^[a-f0-9]{32}\.json$/.test(name) && removed.length < batchSize) {
        const id = name.slice(0, -5);
        let job = null;
        let corrupt = false;
        try {
          job = this.read(id);
        } catch (error) {
          corrupt = true;
        }
        if (!job) {
          if (corrupt) {
            const corruptMtime = statMtimeMs(entryPath);
            if (corruptMtime !== null && now.getTime() - corruptMtime > maxAgeMs) {
              tryRemove(this.jobPath(id), { force: true });
              tryRemove(this.dataDir(id), { recursive: true, force: true });
              removed.push(id);
            }
          }
          continue;
        }
        const timestamp = job.finishedAt || job.startedAt || job.createdAt;
        if (
          !timestamp
          || now.getTime() - new Date(timestamp).getTime() <= maxAgeMs
        ) {
          continue;
        }
        if (
          !TERMINAL_STATUSES.has(job.status)
          && (
            (job.workerPid && job.workerPid > 0 && checkProcess(job.workerPid))
            || (job.processGroupPid && job.processGroupPid > 0 && checkProcess(-job.processGroupPid))
          )
        ) {
          continue;
        }
        if (!TERMINAL_STATUSES.has(job.status) && job.outputOwned && job.outputDir) {
          tryRemove(job.outputDir, { recursive: true, force: true });
        }
        tryRemove(this.jobPath(id), { force: true });
        tryRemove(this.dataDir(id), { recursive: true, force: true });
        removed.push(id);
        continue;
      }

      // 残留清理：先按名字正则过滤再 stat，避免对无关条目做无谓的 syscall。
      const isOrphanDataDir = entry.isDirectory()
        && /^[a-f0-9]{32}\.d$/.test(name);
      const isStaleArtifact = entry.isFile()
        && (
          /^[a-f0-9]{32}\.json\.lock$/.test(name)
          || /^[a-f0-9]{32}\.json\.\d+\.[a-f0-9]+\.tmp$/.test(name)
        );
      if (!isOrphanDataDir && !isStaleArtifact) {
        continue;
      }
      const mtimeMs = statMtimeMs(entryPath);
      if (mtimeMs === null || now.getTime() - mtimeMs <= maxAgeMs) {
        continue;
      }
      if (
        isOrphanDataDir
        && fsModule.existsSync(
          path.join(this.jobsDir, `${name.slice(0, -2)}.json`),
        )
      ) {
        continue;
      }
      tryRemove(
        entryPath,
        isOrphanDataDir ? { recursive: true, force: true } : { force: true },
      );
    }

    for (const entry of fsModule.readdirSync(this.runtimeRoot, { withFileTypes: true })) {
      if (
        !entry.isDirectory()
        || !/^(?:nested|validate|verify|comment|preview)-/.test(entry.name)
      ) {
        continue;
      }
      const directoryPath = path.join(this.runtimeRoot, entry.name);
      const mtimeMs = statMtimeMs(directoryPath);
      if (mtimeMs === null || now.getTime() - mtimeMs <= maxAgeMs) {
        continue;
      }
      tryRemove(directoryPath, { recursive: true, force: true });
    }
    return removed;
  }

  isJobLikelyAlive(job, options = {}) {
    if (!job || TERMINAL_STATUSES.has(job.status)) {
      return false;
    }
    const processExists = options.processExists || defaultProcessExists;
    const now = options.now || new Date();
    const includeStartingQueued = options.includeStartingQueued !== false;
    const livePid = (job.workerPid && job.workerPid > 0 ? job.workerPid : null)
      || (job.processGroupPid && job.processGroupPid > 0 ? job.processGroupPid : null);
    if (livePid && processExists(livePid)) {
      return true;
    }
    // Worker 刚起（还没登记 pid）或排队中的任务也算活跃，避免瞬时超发；
    // 超过启动宽限窗口且无存活进程的非终态任务视为已崩溃孤儿。
    const claimedStartingSlot = job.workerPid === -1
      || job.status === "running"
      || job.status === "cancelling";
    if (!includeStartingQueued && !claimedStartingSlot) {
      return false;
    }
    const started = job.startedAt ? new Date(job.startedAt).getTime() : null;
    const created = new Date(job.createdAt).getTime();
    return started
      ? now.getTime() - started < 90 * 1000
      : now.getTime() - created < 5 * 60 * 1000;
  }

  countActive(options = {}) {
    const excludeJobId = options.excludeJobId || "";
    let count = 0;
    for (const name of fs.readdirSync(this.jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      const job = this.readSafe(name.slice(0, -5));
      if (
        !job
        || job.id === excludeJobId
        || TERMINAL_STATUSES.has(job.status)
      ) {
        continue;
      }
      if (this.isJobLikelyAlive(job, options)) {
        count += 1;
      }
    }
    return count;
  }

  // 一次遍历同时完成「已结束任务溢出修剪」与「列表返回」。
  // 语义等同于原先 removeFinishedOverflow(keep) + list() 的组合：
  // 先按 finishedAt||createdAt 升序修剪掉最旧的溢出记录，再返回未过期的任务。
  // 区别只在于目录只扫一遍、每个 job 只读一次。
  listAndTrimHistory(keep = 20, options = {}) {
    const maxAgeMs = options.maxAgeMs || JOB.EXPIRY_MS;
    const now = options.now || new Date();
    const active = [];
    const finished = [];
    for (const name of fs.readdirSync(this.jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      const job = this.readSafe(name.slice(0, -5));
      if (!job) {
        continue;
      }
      if (TERMINAL_STATUSES.has(job.status)) {
        finished.push(job);
      } else {
        active.push(job);
      }
    }

    finished.sort((a, b) => String(a.finishedAt || a.createdAt || "")
      .localeCompare(String(b.finishedAt || b.createdAt || "")));
    const overflow = Math.max(0, finished.length - keep);
    const removed = [];
    for (let index = 0; index < overflow; index += 1) {
      const job = finished[index];
      try {
        fs.rmSync(this.dataDir(job.id), { recursive: true, force: true });
      } catch (error) {
        // 并发清理时忽略目录移除异常
      }
      try {
        fs.rmSync(this.jobPath(job.id), { force: true });
      } catch (error) {
        // 并发清理时忽略状态文件移除异常
      }
      removed.push(job.id);
    }

    const jobs = [...active, ...finished.slice(overflow)].filter((job) => {
      const timestamp = job.finishedAt || job.startedAt || job.createdAt;
      return Boolean(timestamp)
        && now.getTime() - new Date(timestamp).getTime() <= maxAgeMs;
    });
    jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { jobs, removed };
  }

  // 手动清空历史：只删已结束（success/failed/cancelled）的任务记录，
  // 不碰进行中的任务，也不删除已解压出来的文件（outputDir 归用户所有）。
  removeAllFinished() {
    const removed = [];
    for (const name of fs.readdirSync(this.jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      const id = name.slice(0, -5);
      const job = this.readSafe(id);
      if (!job || !TERMINAL_STATUSES.has(job.status)) {
        continue;
      }
      try {
        fs.rmSync(this.dataDir(id), { recursive: true, force: true });
      } catch (error) {
        // 忽略并发删除
      }
      try {
        fs.rmSync(this.jobPath(id), { force: true });
      } catch (error) {
        // 忽略并发删除
      }
      removed.push(id);
    }
    return removed;
  }
}

function defaultProcessExists(pid) {
  if (!pid || pid === -1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function isSignalTargetAlive(targetPid, killFn) {
  if (!targetPid) {
    return false;
  }
  try {
    killFn(targetPid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

function finalizeOrphanOrQueuedCancellation(store, jobId, options = {}) {
  const allowDeadWorker = Boolean(options.allowDeadWorker);
  const killFn = options.kill || process.kill.bind(process);
  let finalized = null;
  try {
    store.withLock(jobId, () => {
      const current = store.read(jobId);
      if (
        !current
        || TERMINAL_STATUSES.has(current.status)
        || current.status !== "cancelling"
      ) {
        return;
      }
      const hasLiveWorker = current.workerPid
        && current.workerPid !== -1
        && (!allowDeadWorker || isSignalTargetAlive(current.workerPid, killFn));
      const hasLiveGroup = current.processGroupPid
        && (!allowDeadWorker || isSignalTargetAlive(-current.processGroupPid, killFn));
      if (hasLiveWorker || hasLiveGroup) {
        return;
      }
      if (current.passwordFile) {
        overwriteFileSync(current.passwordFile);
      }
      for (const filePath of [current.passwordFile, current.selectionFile]) {
        if (!filePath) {
          continue;
        }
        try {
          fs.rmSync(filePath, { force: true });
        } catch (error) {
          // 取消不应因临时文件清理失败而卡死；过期清理会继续兜底。
        }
      }
      const hadStarted = Boolean(current.startedAt);
      const isExtractKind = (current.kind || "extract") === "extract";
      if (!hadStarted && current.outputOwned && current.outputDir) {
        try {
          fs.rmSync(current.outputDir, { recursive: true, force: true });
        } catch (error) {
          // 同上：任务状态必须落终态，目录清理允许后续重试。
        }
      }
      finalized = store.write({
        ...current,
        status: "cancelled",
        phase: "cancelled",
        processGroupPid: null,
        workerPid: null,
        workerClaimedAt: "",
        currentFile: "",
        progress: hadStarted ? (current.progress || 0) : 0,
        speedBytesPerSec: 0,
        passwordFile: "",
        selectionFile: "",
        partialSuccess: Boolean(hadStarted && isExtractKind && current.outputDir),
        finishedAt: nowIso(),
        error: null,
      });
    });
  } catch (error) {
    // 状态文件可能被并发清理；返回调用方重新读取到的最新结果。
  }
  return finalized || store.read(jobId);
}

async function requestCancellation(store, jobId, dependencies = {}) {
  const kill = dependencies.kill || process.kill.bind(process);
  const sleep = dependencies.sleep
    || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let job = store.read(jobId);
  if (!job) {
    throw new Error("任务不存在或已过期");
  }
  if (TERMINAL_STATUSES.has(job.status)) {
    return job;
  }

  // 必须在锁内重检终态：避免解锁读与加锁写之间 worker 刚好成功落盘，
  // 被盲目改回 cancelling 后触发目录清理误删已完成产物。
  job = store.update(jobId, (current) => {
    if (TERMINAL_STATUSES.has(current.status)) {
      return current;
    }
    return {
      ...current,
      status: "cancelling",
      cancelRequestedAt: current.cancelRequestedAt || nowIso(),
    };
  });
  if (TERMINAL_STATUSES.has(job.status)) {
    return job;
  }

  if (
    !job.processGroupPid
    && (!job.workerPid || job.workerPid === -1)
  ) {
    return finalizeOrphanOrQueuedCancellation(store, jobId) || job;
  }

  if (!job.processGroupPid) {
    // 若 worker 进程已崩溃退出，无需空等 3 秒，直接收敛终态。
    if (job.workerPid > 0 && !isSignalTargetAlive(job.workerPid, kill)) {
      return finalizeOrphanOrQueuedCancellation(store, jobId, {
        allowDeadWorker: true,
        kill,
      }) || job;
    }
    for (let attempt = 0; attempt < TIMEOUTS.CANCELLATION_MAX_ATTEMPTS; attempt += 1) {
      await sleep(TIMEOUTS.CANCELLATION_WAIT_MS);
      job = store.read(jobId) || job;
      if (TERMINAL_STATUSES.has(job.status) || job.processGroupPid) {
        break;
      }
      if (job.workerPid > 0 && !isSignalTargetAlive(job.workerPid, kill)) {
        break;
      }
    }
    if (TERMINAL_STATUSES.has(job.status)) {
      return job;
    }
    if (!job.processGroupPid) {
      if (
        !job.workerPid
        || job.workerPid === -1
        || !isSignalTargetAlive(job.workerPid, kill)
      ) {
        return finalizeOrphanOrQueuedCancellation(store, jobId, {
          allowDeadWorker: true,
          kill,
        }) || job;
      }
      return job;
    }
  }

  const pidToKill = job.processGroupPid;
  try {
    kill(-pidToKill, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error;
    }
    const latest = store.read(jobId) || job;
    if (!TERMINAL_STATUSES.has(latest.status)) {
      return finalizeOrphanOrQueuedCancellation(store, jobId, {
        allowDeadWorker: true,
        kill,
      }) || latest;
    }
    return latest;
  }

  for (let attempt = 0; attempt < TIMEOUTS.CANCELLATION_MAX_ATTEMPTS; attempt += 1) {
    let processAlive = false;
    try {
      kill(-pidToKill, 0);
      processAlive = true;
    } catch (error) {
      if (error.code !== "ESRCH") {
        throw error;
      }
    }
    if (!processAlive) {
      const latest = store.read(jobId) || job;
      if (!TERMINAL_STATUSES.has(latest.status)) {
        return finalizeOrphanOrQueuedCancellation(store, jobId, {
          allowDeadWorker: true,
          kill,
        }) || latest;
      }
      return latest;
    }
    await sleep(TIMEOUTS.CANCELLATION_WAIT_MS);
  }

  try {
    kill(-pidToKill, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error;
    }
  }
  const latest = store.read(jobId) || job;
  if (!TERMINAL_STATUSES.has(latest.status)) {
    return finalizeOrphanOrQueuedCancellation(store, jobId, {
      allowDeadWorker: true,
      kill,
    }) || latest;
  }
  return latest;
}

async function stopAllActiveJobs(runtimeRoots, dependencies = {}) {
  const kill = dependencies.kill || process.kill.bind(process);
  const roots = Array.from(new Set((runtimeRoots || []).filter(Boolean)));
  const stopped = [];
  for (const root of roots) {
    const jobsDir = path.join(root, "jobs");
    if (!fs.existsSync(jobsDir)) {
      continue;
    }
    const store = new JobStore(root);
    for (const name of fs.readdirSync(jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      const id = name.slice(0, -5);
      const job = store.readSafe(id);
      if (!job || TERMINAL_STATUSES.has(job.status)) {
        continue;
      }
      try {
        await requestCancellation(store, id, dependencies);
      } catch (error) {
        // 单个任务停止失败不阻塞其余任务回收
      }
      if (job.workerPid && job.workerPid > 0) {
        try {
          kill(job.workerPid, "SIGTERM");
        } catch (error) {
          // ignore ESRCH
        }
      }
      stopped.push(id);
    }
  }
  return stopped;
}

module.exports = {
  JobStore,
  TERMINAL_STATUSES,
  nowIso,
  requestCancellation,
  stopAllActiveJobs,
};
