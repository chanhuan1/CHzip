"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { LIMITS, PERMISSIONS, TIMEOUTS } = require("./constants");
const { inspectArchive } = require("./archive-service");
const {
  findSevenZip,
  runSevenZipSync,
} = require("./engine");
const {
  JobStore,
  requestCancellation,
  TERMINAL_STATUSES,
} = require("./jobs");
const {
  createAuthorizedDirectory,
  discoverAuthorizedRoots,
  getDirectoryCapabilities,
  isPathInside,
  listAuthorizedDirectory,
  prepareConflictAwareOutputDir,
  resolveAuthorizedDirectory,
} = require("./paths");
const {
  findNestedTar,
  innerTarSelection,
  isNestedTar,
} = require("./nested");
const {
  detectTechnicalListFormat,
  detectTechnicalListProperties,
  extractTechnicalListComment,
  normalizeEntryPath,
  parseTechnicalList,
} = require("./preview");
const {
  validateSelectedPaths,
  writeSelectionFile,
} = require("./selection");
const {
  buildCommentArgs,
  buildExtractArgs,
  buildListArgs,
  buildReadCommentArgs,
  buildStdoutExtractArgs,
  buildTestArgs,
  normalizeConflictPolicy,
  passwordNeedsArgv,
} = require("./sevenzip");
const {
  fingerprintFiles,
} = require("./source");
const {
  createDiagnosticLogger,
  safeDiagnosticWrite,
} = require("./diagnostics");
const {
  inspectSourceFile,
} = require("./source-access");
const {
  acquireFileLock,
  overwriteFileSync,
} = require("./fs-utils");
const {
  createDiagnosticService,
} = require("./diagnostic-service");

function defaultRuntimeRoot() {
  const candidates = [
    process.env.TRIM_PKGTMP,
    process.env.TRIM_PKGVAR,
    path.join(os.tmpdir(), "CHzip"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      return candidate;
    } catch (error) {
      // Try the next runtime directory.
    }
  }
  throw new Error("无法创建 CHzip 运行目录");
}

function requireTool(findTool) {
  const tool = findTool();
  if (!tool) {
    throw new Error("未找到内置或系统 7-Zip 解压引擎");
  }
  return tool;
}

// 对外的任务视图：只暴露前端真正消费的字段。
// 原始 job 还带 log（最大 64KB）、sourceFingerprint、selectionFile、
// passwordFile（绝对路径）等内部状态，status 每秒轮询一次，全量回传既浪费
// 带宽/序列化开销，也会把内部路径泄露给前端。
function toJobView(job) {
  return {
    id: job.id,
    status: job.status,
    phase: job.phase || "",
    progress: job.progress || 0,
    currentFile: job.currentFile || "",
    archivePath: job.archivePath || "",
    archiveName: job.archivePath ? path.basename(job.archivePath) : "",
    outputDir: job.outputDir || "",
    requestId: job.requestId || "",
    startedAt: job.startedAt || "",
    finishedAt: job.finishedAt || "",
    createdAt: job.createdAt || "",
    // 对外扩展字段（F2/F6/F7）。旧 job JSON 缺字段时用 || 默认值兜底。
    // conflictPolicy/outputStem 是内部字段，刻意不透传给前端。
    kind: job.kind || "extract",
    partialSuccess: Boolean(job.partialSuccess),
    flattened: Boolean(job.flattened),
    flattenNote: job.flattenNote || "",
    queueAhead: job.queueAhead ?? null,
    deleteSource: Boolean(job.deleteSource),
    deletedSourceCount: job.deletedSourceCount || 0,
    deleteSourceNote: job.deleteSourceNote || "",
    // 解压吞吐估算（字节/秒）：worker 在 running 期间按「百分比×总大小/耗时」
    // 写入；前端进度条下展示 MB/s。0/缺字段表示暂不可用（旧 job、非 running）。
    speedBytesPerSec: job.speedBytesPerSec || 0,
    error: job.error
      ? { code: job.error.code || "", message: job.error.message || "" }
      : null,
  };
}

function createServices(options = {}) {
  const runtimeRoot = options.runtimeRoot || defaultRuntimeRoot();
  const store = options.store || new JobStore(runtimeRoot);
  const findTool = options.findTool || findSevenZip;
  const runSync = options.runSync || runSevenZipSync;
  const discoverRoots = options.discoverRoots || discoverAuthorizedRoots;
  const getCapabilities = options.getDirectoryCapabilities
    || getDirectoryCapabilities;
  const inspectSource = options.inspectSource || inspectSourceFile;
  const logger = options.logger || createDiagnosticLogger({
    rootDirs: options.logRoot
      ? [options.logRoot]
      : [
        process.env.TRIM_PKGVAR
          ? path.join(process.env.TRIM_PKGVAR, "logs")
          : "",
        path.join(runtimeRoot, "logs"),
      ].filter(Boolean),
  });
  const maxNestedPreviewBytes = options.maxNestedPreviewBytes
    || LIMITS.MAX_NESTED_PREVIEW_BYTES;
  const maxPreviewFileBytes = options.maxPreviewFileBytes
    || LIMITS.MAX_PREVIEW_FILE_BYTES;
  const previewFileTimeoutMs = options.previewFileTimeoutMs
    || TIMEOUTS.PREVIEW_FILE_MS;
  function runSyncWithZipPasswordFallback(tool, args, runOptions, format, password) {
    try {
      return runSync(tool, args, runOptions);
    } catch (error) {
      const canRetryLegacyZip = error?.code === "PASSWORD"
        && format === "zip"
        && passwordNeedsArgv(password)
        && !runOptions.passwordEncoding;
      if (!canRetryLegacyZip) {
        throw error;
      }
      return runSync(tool, args, {
        ...runOptions,
        passwordEncoding: "gbk",
      });
    }
  }
  const spawnWorker = options.spawnWorker || ((jobId) => {
    const apiPath = path.resolve(__dirname, "..", "api.js");
    const child = spawn(process.execPath, [apiPath, "--worker", jobId], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        CHZIP_RUNTIME_ROOT: runtimeRoot,
      },
      windowsHide: true,
    });
    child.unref();
    return child;
  });

  function makeBusyError(message, code = "ARCHIVE_BUSY") {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function withFileOperationLock(
    lockPath,
    callback,
    busyMessage,
    busyCode = "ARCHIVE_BUSY",
    staleMs = TIMEOUTS.STALE_LOCK_MS,
  ) {
    let lock;
    try {
      lock = acquireFileLock(lockPath, {
        maxAttempts: TIMEOUTS.LOCK_MAX_ATTEMPTS,
        retryMs: TIMEOUTS.LOCK_RETRY_MS,
        staleMs,
      });
    } catch (error) {
      if (error.code === "LOCK_BUSY") {
        throw makeBusyError(busyMessage, busyCode);
      }
      throw error;
    }
    try {
      return callback();
    } finally {
      try {
        lock.release();
      } catch (error) {
        safeDiagnosticWrite(logger, {
          event: "lock_release_error",
          lockPath,
          message: error.message,
        });
      }
    }
  }

  function hashedLockPath(prefix, value) {
    const lockDir = path.join(runtimeRoot, "locks");
    fs.mkdirSync(lockDir, { recursive: true, mode: PERMISSIONS.MODE_DIR });
    const key = crypto.createHash("sha256")
      .update(path.resolve(value))
      .digest("hex")
      .slice(0, 32);
    return path.join(lockDir, `${prefix}-${key}.lock`);
  }

  function sourceLockPath(archivePath) {
    return hashedLockPath("source", archivePath);
  }

  function withSourceLock(archivePath, callback) {
    return withFileOperationLock(
      sourceLockPath(archivePath),
      callback,
      "压缩包正在被其它操作使用，请稍后重试",
      "ARCHIVE_BUSY",
      TIMEOUTS.SOURCE_LOCK_STALE_MS,
    );
  }

  function withLaunchLock(callback) {
    return withFileOperationLock(
      path.join(runtimeRoot, "launch.lock"),
      callback,
      "任务调度正忙，请稍后重试",
      "QUEUE_BUSY",
    );
  }

  function withOutputLock(outputDir, callback) {
    return withFileOperationLock(
      hashedLockPath("output", outputDir),
      callback,
      "输出目录正在被其它任务使用，请稍后重试",
      "OUTPUT_BUSY",
    );
  }

  function sourceSnapshotChanged(archive) {
    for (const source of archive?.sources || []) {
      if (!source?.path || !source.stat) {
        return true;
      }
      let current;
      try {
        current = fs.statSync(source.path);
      } catch (error) {
        return true;
      }
      if (
        current.dev !== source.stat.dev
        || current.ino !== source.stat.ino
        || current.size !== source.stat.size
        || current.mtimeMs !== source.stat.mtimeMs
      ) {
        return true;
      }
    }
    return false;
  }

  function ensureFreshArchive(archive, input) {
    if (!sourceSnapshotChanged(archive)) {
      return archive;
    }
    const fresh = info(input);
    if (fresh.filePath !== archive.filePath) {
      const error = new Error("源压缩包路径在操作期间发生变化");
      error.code = "SOURCE_CHANGED";
      throw error;
    }
    return fresh;
  }

  function activeJobsForArchive(archive) {
    const canonicalPath = (value) => {
      try {
        return fs.realpathSync(value);
      } catch (error) {
        return path.resolve(value);
      }
    };
    const sourcePaths = new Set([
      archive.archivePath || archive.filePath,
      archive.filePath,
      ...(archive.parts || []).map((part) => part.path),
      ...(archive.sources || []).map((source) => source.path),
    ].filter(Boolean).map(canonicalPath));
    const active = [];
    for (const name of fs.readdirSync(store.jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      let job;
      try {
        job = store.read(name.slice(0, -5));
      } catch (error) {
        continue;
      }
      if (!job || TERMINAL_STATUSES.has(job.status)) {
        continue;
      }
      if (typeof store.isJobLikelyAlive === "function" && !store.isJobLikelyAlive(job)) {
        continue;
      }
      const jobPaths = [
        job.archivePath,
        ...(job.sourceFingerprint || []).map((source) => source.path),
      ].filter(Boolean).map(canonicalPath);
      if (jobPaths.some((jobPath) => sourcePaths.has(jobPath))) {
        active.push(job);
      }
    }
    return active;
  }

  function activeJobsForOutputDir(outputDir) {
    const expected = (() => {
      try {
        return fs.realpathSync(outputDir);
      } catch (error) {
        return path.resolve(outputDir);
      }
    })();
    const active = [];
    for (const name of fs.readdirSync(store.jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      let job;
      try {
        job = store.read(name.slice(0, -5));
      } catch (error) {
        continue;
      }
      if (
        !job
        || TERMINAL_STATUSES.has(job.status)
        || !job.outputDir
      ) {
        continue;
      }
      if (typeof store.isJobLikelyAlive === "function" && !store.isJobLikelyAlive(job)) {
        continue;
      }
      let current;
      try {
        current = fs.realpathSync(job.outputDir);
      } catch (error) {
        current = path.resolve(job.outputDir);
      }
      if (current === expected) {
        active.push(job);
      }
    }
    return active;
  }

  // 统一的「为一个已创建 job 启动 worker」入口（F7 排队唤起复用）。
  // extract 满员时不调用，由后续请求的 spawnQueued() 在腾出名额时唤起。
  // 返回最新写入的 job（成功时已带真实 workerPid）。
  // 并发安全：多个 CGI 进程同时进入时，先用 store.update 把 workerPid 占位
  // 为 -1 抢到启动权；没抢到的进程看到 workerPid !== -1 直接返回。
  function launchWorker(jobId) {
    const launchClaimAge = (job) => {
      const claimedAt = job.workerClaimedAt
        ? new Date(job.workerClaimedAt).getTime()
        : Date.parse(job.createdAt);
      return Number.isFinite(claimedAt)
        ? Date.now() - claimedAt
        : 0;
    };
    const claim = store.update(jobId, (current) => {
      const claimIsStale = current.workerPid === -1
        && launchClaimAge(current) > TIMEOUTS.WORKER_LAUNCH_CLAIM_MS;
      if (
        current.status !== "queued"
        || current.cancelRequestedAt
        || (current.workerPid && !claimIsStale)
      ) {
        return current;
      }
      return {
        ...current,
        workerPid: -1,
        workerClaimedAt: new Date().toISOString(),
      };
    });
    if (claim.workerPid !== -1) {
      return claim;
    }
    let worker;
    try {
      worker = spawnWorker(jobId);
    } catch (spawnError) {
      // spawn 同步抛错：抹掉占位，让任务回到「待唤起」状态，下一次
      // spawnQueued 会重试。同时记一条诊断方便排查。
      try {
        store.update(jobId, (current) => (
          current.workerPid === -1
            ? { ...current, workerPid: null, workerClaimedAt: "" }
            : current
        ));
      } catch (revertError) {
        // 任务可能已被并发清理，静默。
      }
      safeDiagnosticWrite(logger, {
        event: "worker_spawn_error",
        jobId,
        message: spawnError.message,
      });
      throw spawnError;
    }
    const job = store.update(jobId, (current) => {
      if (TERMINAL_STATUSES.has(current.status)) {
        return current;
      }
      return {
        ...current,
        workerPid: worker.pid || null,
        workerClaimedAt: "",
      };
    });
    const failWorker = (workerError, code) => {
      const current = store.read(jobId);
      if (!current || TERMINAL_STATUSES.has(current.status)) {
        return;
      }
      if (current.passwordFile) {
        overwriteFileSync(current.passwordFile);
      }
      for (const filePath of [current.passwordFile, current.selectionFile]) {
        if (filePath) {
          fs.rmSync(filePath, { force: true });
        }
      }
      if (current.outputOwned && current.outputDir) {
        try {
          fs.rmSync(current.outputDir, { recursive: true, force: true });
        } catch (cleanupError) {
          safeDiagnosticWrite(logger, {
            event: "worker_output_cleanup_error",
            jobId,
            path: current.outputDir,
            message: cleanupError.message,
          });
        }
      }
      store.update(jobId, (latest) => ({
        ...latest,
        status: "failed",
        phase: "failed",
        passwordFile: "",
        selectionFile: "",
        workerPid: null,
        workerClaimedAt: "",
        finishedAt: new Date().toISOString(),
        error: {
          code,
          message: workerError.message || "Worker 运行失败",
        },
      }));
    };
    if (typeof worker.once === "function") {
      worker.once("error", (workerError) => {
        failWorker(workerError, "WORKER_START");
      });
      worker.once("exit", (exitCode, signal) => {
        if (exitCode !== 0) {
          failWorker(
            new Error(
              `Worker 异常退出${signal ? `（${signal}）` : `（${exitCode}）`}`,
            ),
            "WORKER_EXIT",
          );
        }
      });
    }
    return job;
  }

  function compareQueueOrder(a, b) {
    return String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
      || String(a.id || "").localeCompare(String(b.id || ""));
  }

  function computeQueueAheadFromList(targetJob, jobs) {
    if (!targetJob || targetJob.status !== "queued" || targetJob.workerPid) {
      return null;
    }
    let ahead = 0;
    for (const other of jobs || []) {
      if (!other || other.id === targetJob.id) {
        continue;
      }
      if (other.status !== "queued" || other.workerPid || other.cancelRequestedAt) {
        continue;
      }
      if (compareQueueOrder(other, targetJob) < 0) {
        ahead += 1;
      }
    }
    return ahead;
  }

  // 计算指定 queued job 在「等待唤起」队列里前面还有多少个。
  // F6：test 与 extract 共用同一并发池和同一队列（避免两套并发模型），
  // 位次统计不再按 kind 过滤——排在任何 queued 任务之后都要计数。
  function computeQueueAhead(targetJob) {
    if (!targetJob || targetJob.status !== "queued" || targetJob.workerPid) {
      return null;
    }
    const jobs = [];
    for (const name of fs.readdirSync(store.jobsDir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) {
        continue;
      }
      const other = typeof store.readSafe === "function"
        ? store.readSafe(name.slice(0, -5))
        : (() => {
          try {
            return store.read(name.slice(0, -5));
          } catch (error) {
            return null;
          }
        })();
      if (other) {
        jobs.push(other);
      }
    }
    return computeQueueAheadFromList(targetJob, jobs);
  }

  // 顺带唤起：扫 jobs 找到仍在 queued（无 workerPid、无 cancelRequestedAt）的
  // 任务（extract 与 test 共用同一并发池，不再按 kind 过滤），按 createdAt
  // 升序在还有名额时逐个 launchWorker。
  // 这是 status / jobs / extract 高频路径上的顺手动作，必须轻量且永不抛出——
  // 单个任务的启动失败只影响它自己，不能拖垮用户的轮询请求。
  function spawnQueued() {
    try {
      withLaunchLock(() => {
        const pending = [];
        for (const name of fs.readdirSync(store.jobsDir)) {
          if (!/^[a-f0-9]{32}\.json$/.test(name)) {
            continue;
          }
          let job = null;
          try {
            job = store.read(name.slice(0, -5));
          } catch (readError) {
            continue;
          }
          if (!job) {
            continue;
          }
          if (job.status !== "queued" || job.workerPid || job.cancelRequestedAt) {
            continue;
          }
          pending.push(job);
        }
        if (!pending.length) {
          return;
        }
        pending.sort(compareQueueOrder);
        for (const job of pending) {
          if (store.countActive({
            includeStartingQueued: false,
          }) >= LIMITS.MAX_CONCURRENT_EXTRACTS) {
            return;
          }
          try {
            launchWorker(job.id);
          } catch (launchError) {
            safeDiagnosticWrite(logger, {
              event: "queue_launch_error",
              jobId: job.id,
              message: launchError.message,
            });
          }
        }
      });
    } catch (error) {
      // 整体兜底：spawnQueued 是顺手做的事，任何意外都不能冒到调用方。
      safeDiagnosticWrite(logger, {
        event: "queue_scan_error",
        message: error.message,
      });
    }
  }
  function withPreparedArchive(archive, input, callback) {
    if (!isNestedTar(archive.selection)) {
      return callback(archive);
    }

    const preparationDir = fs.mkdtempSync(
      path.join(runtimeRoot, "nested-"),
      { encoding: "utf8" },
    );
    try {
      const outerList = runSync(archive.tool, buildListArgs(archive.selection, {
        archivePath: archive.filePath,
        password: input.password || "",
        codePage: input.codePage || "auto",
      }), {
        cwd: archive.directory,
        maxBuffer: LIMITS.MAX_PREVIEW_OUTPUT_BYTES,
        password: input.password || "",
      });
      const outerPreview = parseTechnicalList(outerList.stdout);
      const nestedSize = outerPreview.summary.totalSize;
      let availableBytes = Number.POSITIVE_INFINITY;
      if (typeof fs.statfsSync === "function") {
        const statfs = fs.statfsSync(preparationDir);
        availableBytes = Number(statfs.bavail) * Number(statfs.bsize);
      }
      if (
        nestedSize > maxNestedPreviewBytes
        || nestedSize > availableBytes * LIMITS.MAX_NESTED_DISK_USAGE_RATIO
      ) {
        const error = new Error("内部 TAR 归档过大，预览已降级为整包解压");
        error.code = "PREVIEW_LIMIT";
        throw error;
      }
      runSync(archive.tool, buildExtractArgs(archive.selection, {
        archivePath: archive.filePath,
        outputDir: preparationDir,
        selectionFile: "",
        password: input.password || "",
        codePage: input.codePage || "auto",
      }), {
        cwd: archive.directory,
        password: input.password || "",
      });
      const innerPath = findNestedTar(preparationDir);
      return callback({
        ...archive,
        filePath: innerPath,
        directory: path.dirname(innerPath),
        selection: innerTarSelection(),
      });
    } finally {
      try {
        fs.rmSync(preparationDir, { recursive: true, force: true });
      } catch (cleanupError) {
        safeDiagnosticWrite(logger, {
          event: "cleanup_error",
          path: preparationDir,
          error: cleanupError.message,
        });
      }
    }
  }

  function info(input) {
    const tool = requireTool(findTool);
    return inspectArchive(input.path, { sevenZip: tool, inspectSource });
  }

  // providedArchive：调用方（extract）已经解析过同一个压缩包时可以直接传入，
  // 避免 inspectArchive 在同一请求内跑两遍（分卷多时这一遍是逐级 stat 的
  // 重活，见 archive-service.inspectArchive → source-access.inspectSourceFile）。
  // F12：MISSING_VOLUME 抛错时把 inspectArchive 产出的 missingDetails
  // 挂到 error.details，api.js catch 会平铺进响应，前端据此渲染
  // 「缺哪几卷、请右键首卷」引导卡。
  function attachMissingDetails(error, archive) {
    if (archive.missingDetails) {
      error.details = archive.missingDetails;
    }
    return error;
  }

  function archiveHasMissingVolumes(archive) {
    return Boolean(
      archive?.missingTotal
      || archive?.missingParts?.length
      || archive?.missingDetails?.missingFirstVolume,
    );
  }

  function verifyEncryptedPassword(archive, input, entries, selection = archive.selection, options = {}) {
    const encryptedFiles = entries
      .filter((entry) => entry.type === "file" && entry.encrypted);
    if (!encryptedFiles.length) {
      // 加密目录头在无正确密码时连列表都无法完成，能走到这里说明列表
      // 已经用该密码成功解析；没有可测试的数据成员时只能以此为准。
      return true;
    }

    // 非固实包只需解出目标成员，选最小文件最便宜。固实包则必须从固实块
    // 开头顺序解压到目标位置；此时选体积最小但排在包尾的文件，反而会扫过
    // 几乎整个压缩包。按归档顺序验证第一个加密文件，累计解压量最小。
    const probeFile = options.solid
      ? encryptedFiles[0]
      : encryptedFiles.sort(
        (a, b) => (Number(a.packedSize) || Number(a.size) || 0)
          - (Number(b.packedSize) || Number(b.size) || 0),
      )[0];
    const verifyDir = fs.mkdtempSync(path.join(runtimeRoot, "verify-"));
    const selectionFile = path.join(verifyDir, "selection.txt");
    fs.writeFileSync(selectionFile, `${probeFile.path}\n`, {
      encoding: "utf8",
      mode: PERMISSIONS.MODE_FILE_SECRET,
    });
    try {
      runSyncWithZipPasswordFallback(
        archive.tool,
        buildTestArgs(selection, {
          archivePath: archive.filePath,
          password: input.password || "",
          codePage: input.codePage || "auto",
          selectionFile,
        }),
        {
          cwd: archive.directory,
          maxBuffer: LIMITS.MAX_PREVIEW_OUTPUT_BYTES,
          timeout: TIMEOUTS.PASSWORD_VERIFY_MS,
          passwordProvided: true,
          password: input.password || "",
          phase: "password-verify",
        },
        selection.format,
        input.password || "",
      );
      return true;
    } catch (error) {
      if (error?.code === "ETIMEDOUT") {
        const timeoutError = new Error(
          `密码验证超过 ${Math.round(TIMEOUTS.PASSWORD_VERIFY_MS / 1000)} 秒，`
          + "未完成预验证。可重试，或直接整包解压由后台继续校验。",
        );
        timeoutError.code = "PASSWORD_VERIFY_TIMEOUT";
        throw timeoutError;
      }
      throw error;
    } finally {
      try {
        fs.rmSync(verifyDir, { recursive: true, force: true });
      } catch (error) {
        safeDiagnosticWrite(logger, {
          event: "verify_cleanup_error",
          path: verifyDir,
          message: error.message,
        });
      }
    }
  }

  function preview(input, providedArchive = null) {
    const archive = providedArchive || info(input);
    if (archiveHasMissingVolumes(archive)) {
      const error = new Error(archive.warnings[0]);
      error.code = "MISSING_VOLUME";
      throw attachMissingDetails(error, archive);
    }
    return withPreparedArchive(archive, input, (listingArchive) => {
      let result = runSyncWithZipPasswordFallback(
        listingArchive.tool,
        buildListArgs(
        listingArchive.selection,
        {
          archivePath: listingArchive.filePath,
          password: input.password || "",
          codePage: input.codePage || "auto",
        },
        ),
        {
          cwd: listingArchive.directory,
          maxBuffer: LIMITS.MAX_PREVIEW_OUTPUT_BYTES,
          phase: "preview",
          passwordProvided: Boolean(input.password),
          password: input.password || "",
        },
        listingArchive.selection.format,
        input.password || "",
      );
      let effectiveSelection = listingArchive.selection;
      let detectedFormat = detectTechnicalListFormat(result.stdout);
      if (!effectiveSelection.format && detectedFormat) {
        effectiveSelection = {
          ...effectiveSelection,
          format: detectedFormat,
        };
        if ((input.codePage || "auto") !== "auto") {
          result = runSyncWithZipPasswordFallback(
            listingArchive.tool,
            buildListArgs(effectiveSelection, {
              archivePath: listingArchive.filePath,
              password: input.password || "",
              codePage: input.codePage || "auto",
            }),
            {
              cwd: listingArchive.directory,
              maxBuffer: LIMITS.MAX_PREVIEW_OUTPUT_BYTES,
              phase: "preview",
              passwordProvided: Boolean(input.password),
              password: input.password || "",
            },
            effectiveSelection.format,
            input.password || "",
          );
          detectedFormat = detectTechnicalListFormat(result.stdout);
        }
      }
      const parsed = parseTechnicalList(result.stdout);
      const passwordRequired = Boolean(parsed.summary.encrypted);
      // 固实标记随列表一起返回：前端据此在预览单文件前给出预警。
      // 固实包取出任一文件都要先解压整包，是"预览小文件却跑满一个核"的根因。
      const properties = detectTechnicalListProperties(result.stdout);
      const passwordVerified = !passwordRequired
        ? true
        : (input.password
          ? verifyEncryptedPassword(
            listingArchive,
            input,
            parsed.entries,
            effectiveSelection,
            { solid: properties.solid },
          )
          : false);
      return {
        ...parsed,
        format: detectedFormat || effectiveSelection.format,
        type: effectiveSelection.type,
        parts: archive.parts,
        passwordRequired,
        passwordVerified,
        solid: properties.solid,
        comment: extractTechnicalListComment(result.stdout),
      };
    });
  }

  function directories(input) {
    const archive = inspectArchive(input.archivePath, {
      sevenZip: requireTool(findTool),
    });
    const roots = discoverRoots(archive.filePath);
    if (!input.path) {
      const matchingRoot = roots
        .filter((root) => isPathInside(root.path || root, archive.directory))
        .sort((a, b) => (b.path || b).length - (a.path || a).length)[0];
      const fallbackRoot = roots.find((root) => root.canSelect ?? true);
      let archiveDirectorySelectable = false;
      try {
        archiveDirectorySelectable = getCapabilities(archive.directory).canSelect;
      } catch (error) {
        archiveDirectorySelectable = false;
      }
      return {
        roots,
        defaultPath: matchingRoot && archiveDirectorySelectable
          ? archive.directory
          : (fallbackRoot?.path || fallbackRoot || ""),
        path: "",
        children: [],
      };
    }
    return {
      roots,
      ...listAuthorizedDirectory(input.path, roots),
    };
  }

  function createDirectory(input) {
    const archive = inspectArchive(input.archivePath, {
      sevenZip: requireTool(findTool),
    });
    return createAuthorizedDirectory(
      input.parentPath,
      input.name,
      discoverRoots(archive.filePath),
    );
  }

  function extract(input) {
    let archive = info(input);
    if (archiveHasMissingVolumes(archive)) {
      const error = new Error(archive.warnings[0]);
      error.code = "MISSING_VOLUME";
      throw attachMissingDetails(error, archive);
    }

    let previewResult = null;

    const roots = discoverRoots(archive.filePath);
    const destinationRoot = resolveAuthorizedDirectory(
      input.destinationRoot || archive.directory,
      roots,
    );
    const conflictPolicy = normalizeConflictPolicy(
      input.conflictPolicy || "rename",
    ).id;
    const outputPlan = prepareConflictAwareOutputDir(
      destinationRoot,
      archive.outputStem,
      conflictPolicy,
    );
    const outputDir = outputPlan.path;
    const outputOwned = outputPlan.owned;
    let job;

    try {
      job = withSourceLock(archive.filePath, () => {
        archive = ensureFreshArchive(archive, input);
        if (archiveHasMissingVolumes(archive)) {
          const error = new Error(archive.warnings[0]);
          error.code = "MISSING_VOLUME";
          throw attachMissingDetails(error, archive);
        }
        if (Array.isArray(input.selectedPaths)) {
          // 在源文件锁内做唯一一次选择性解压预检，确保 entries 与即将写入
          // 任务的 selectionFile 来自同一份源文件快照。
          previewResult = preview(input, archive);
        }

        return withOutputLock(outputDir, () => {
          if (activeJobsForOutputDir(outputDir).length) {
            throw makeBusyError(
              "相同输出目录已有解压任务，请等待其结束或选择其它目录",
              "OUTPUT_BUSY",
            );
          }

          const jobSelection = isNestedTar(archive.selection)
            ? archive.selection
            : {
              ...archive.selection,
              format: previewResult?.format
                || archive.selection.format,
              type: previewResult?.type
                ?? archive.selection.type,
            };
          const extractFingerprint = (archive.sources && archive.sources.length
            ? archive.sources
            : [{ path: archive.filePath, stat: null }]).map((source) => (
            source.stat
              ? {
                path: source.path,
                dev: source.stat.dev,
                ino: source.stat.ino,
                size: source.stat.size,
                mtimeMs: source.stat.mtimeMs,
              }
              : fingerprintFiles([source.path])[0]));
          let created = store.create({
            requestId: input.requestId || "",
            archivePath: archive.filePath,
            outputDir,
            outputOwned,
            // 压缩包总字节数：worker 估算吞吐用（百分比 × 总大小 / 耗时）。
            sizeBytes: extractFingerprint.reduce(
              (sum, entry) => sum + (Number(entry?.size) || 0),
              0,
            ),
            outputStem: archive.outputStem || "",
            selection: jobSelection,
            sevenZipPath: archive.tool.path,
            sevenZipSource: archive.tool.source,
            codePage: input.codePage || "auto",
            conflictPolicy,
            autoFlatten: input.autoFlatten !== false,
            deleteSource: Boolean(input.deleteSource),
            partCount: archive.partCount,
            sourceFingerprint: extractFingerprint,
            // undefined 保持 JobStore 的默认 null；只在选择性解压时携带。
            validatedListing: Array.isArray(input.selectedPaths)
              ? {
                sourceFingerprint: extractFingerprint,
                entryCount: previewResult.entries.length,
                format: previewResult.format,
              }
              : undefined,
          });

          let selectionFile = "";
          if (Array.isArray(input.selectedPaths)) {
            const selectedPaths = validateSelectedPaths(
              input.selectedPaths,
              previewResult.entries,
            );
            selectionFile = writeSelectionFile(store.dataDir(created.id), selectedPaths);
          }

          let passwordFile = "";
          if (input.password) {
            passwordFile = path.join(store.dataDir(created.id), "password.txt");
            fs.writeFileSync(passwordFile, input.password, {
              encoding: "utf8",
              mode: PERMISSIONS.MODE_FILE_SECRET,
            });
          }

          return store.update(created.id, (current) => ({
            ...current,
            selectionFile,
            passwordFile,
          }));
        });
      });

      // F7：不再 429 硬拒绝。计数和占位必须在同一把跨进程锁内完成，
      // 否则两个并发请求都可能看到最后一个空位。
      let queued = false;
      job = withLaunchLock(() => {
        if (
          store.countActive({
            excludeJobId: job.id,
          }) < LIMITS.MAX_CONCURRENT_EXTRACTS
        ) {
          return launchWorker(job.id);
        }
        queued = true;
        return job;
      });

      const result = {
        jobId: job.id,
        outputDir: job.outputDir,
        partCount: job.partCount,
      };
      if (queued) {
        result.queued = true;
        result.queueAhead = computeQueueAhead(job);
      }
      return result;
    } catch (error) {
      if (outputOwned) {
        try {
          fs.rmSync(outputDir, { recursive: true, force: true });
        } catch (cleanupError) {
          safeDiagnosticWrite(logger, {
            event: "start_output_cleanup_error",
            path: outputDir,
            message: cleanupError.message,
          });
        }
      }
      if (job) {
        try {
          const current = store.read(job.id);
          if (current?.passwordFile) {
            overwriteFileSync(current.passwordFile);
          }
          for (const filePath of [current?.passwordFile, current?.selectionFile]) {
            if (filePath) {
              try {
                fs.rmSync(filePath, { force: true });
              } catch (cleanupError) {
                // 临时文件清理失败不能覆盖原始启动错误。
              }
            }
          }
          store.update(job.id, (current) => ({
            ...current,
            status: "failed",
            passwordFile: "",
            selectionFile: "",
            error: {
              code: error.code || "START_FAILED",
              message: error.message,
            },
            finishedAt: new Date().toISOString(),
          }));
        } catch (finalizeError) {
          safeDiagnosticWrite(logger, {
            event: "start_failure_finalize_error",
            jobId: job.id,
            message: finalizeError.message,
          });
        }
      }
      throw error;
    }
  }

  // F6 完整性体检：起一个 kind=test 的 job 跑 `7z t` 流式 CRC 校验。
  // 与 extract 的关键差别：
  // - 不写盘：outputDir="" 且 outputOwned=false，worker 的 cleanupOutput /
  //   过期清理的 outputOwned 守卫都不会碰文件系统；
  // - 整包校验：不带 selectedPaths（7z t 没有 -i@ 语义上的部分校验价值——
  //   固实包无法只校验局部，非固实包部分校验会漏掉头部/其它文件的损坏）；
  // - 嵌套 tar 不预解：体检目标是「压缩包本身是否完好」，外层 CRC 通过即可，
  //   内层 tar 的合法性属于解压阶段的事。
  // 并发模型：与 extract 共用 LIMITS.MAX_CONCURRENT_EXTRACTS 同一池，满员保持
  // queued 由 spawnQueued 唤起（F7 机制原样复用）。
  function test(input) {
    let archive = info(input);
    if (archiveHasMissingVolumes(archive)) {
      const error = new Error(archive.warnings[0]);
      error.code = "MISSING_VOLUME";
      throw attachMissingDetails(error, archive);
    }

    let job;
    try {
      job = withSourceLock(archive.filePath, () => {
        archive = ensureFreshArchive(archive, input);
        if (archiveHasMissingVolumes(archive)) {
          const error = new Error(archive.warnings[0]);
          error.code = "MISSING_VOLUME";
          throw attachMissingDetails(error, archive);
        }
        const testFingerprint = (archive.sources && archive.sources.length
          ? archive.sources
          : [{ path: archive.filePath, stat: null }]).map((source) => (
          source.stat
            ? {
              path: source.path,
              dev: source.stat.dev,
              ino: source.stat.ino,
              size: source.stat.size,
              mtimeMs: source.stat.mtimeMs,
            }
            : fingerprintFiles([source.path])[0]));
        let created = store.create({
          requestId: input.requestId || "",
          kind: "test",
          archivePath: archive.filePath,
          sizeBytes: testFingerprint.reduce(
            (sum, entry) => sum + (Number(entry?.size) || 0),
            0,
          ),
          outputDir: "",
          outputOwned: false,
          selection: archive.selection,
          sevenZipPath: archive.tool.path,
          sevenZipSource: archive.tool.source,
          codePage: input.codePage || "auto",
          partCount: archive.partCount,
          sourceFingerprint: testFingerprint,
        });

        let passwordFile = "";
        if (input.password) {
          passwordFile = path.join(store.dataDir(created.id), "password.txt");
          fs.writeFileSync(passwordFile, input.password, {
            encoding: "utf8",
            mode: PERMISSIONS.MODE_FILE_SECRET,
          });
          created = store.update(created.id, (current) => ({
            ...current,
            passwordFile,
          }));
        }
        return created;
      });

      // 与 extract 同一并发池：有名额立刻启动，满员留 queued 等 spawnQueued。
      let queued = false;
      job = withLaunchLock(() => {
        if (
          store.countActive({
            excludeJobId: job.id,
          }) < LIMITS.MAX_CONCURRENT_EXTRACTS
        ) {
          return launchWorker(job.id);
        }
        queued = true;
        return job;
      });

      const result = {
        jobId: job.id,
        partCount: job.partCount,
      };
      if (queued) {
        result.queued = true;
        result.queueAhead = computeQueueAhead(job);
      }
      return result;
    } catch (error) {
      if (job) {
        try {
          const current = store.read(job.id);
          if (current?.passwordFile) {
            overwriteFileSync(current.passwordFile);
            try {
              fs.rmSync(current.passwordFile, { force: true });
            } catch (cleanupError) {
              // 清理失败不覆盖启动错误。
            }
          }
          store.update(job.id, (current) => ({
            ...current,
            status: "failed",
            passwordFile: "",
            error: {
              code: error.code || "START_FAILED",
              message: error.message,
            },
            finishedAt: new Date().toISOString(),
          }));
        } catch (finalizeError) {
          safeDiagnosticWrite(logger, {
            event: "test_failure_finalize_error",
            jobId: job.id,
            message: finalizeError.message,
          });
        }
      }
      throw error;
    }
  }

  function status(input) {
    // 高频轮询入口：顺带唤起排队任务（名额释放后 1~3s 内启动）。
    spawnQueued();
    const job = store.read(input.jobId);
    if (!job) {
      throw new Error("任务不存在或已过期");
    }
    const view = toJobView(job);
    // queueAhead 不落库（队列随唤起/取消实时变化），每次现算覆盖到视图。
    view.queueAhead = computeQueueAhead(job);
    return view;
  }

  async function cancel(input) {
    const job = await requestCancellation(
      store,
      input.jobId,
      options.cancellationDependencies,
    );
    if (!job) {
      throw new Error("任务不存在或已过期");
    }
    return toJobView(job);
  }

  const diagnosticService = createDiagnosticService({
    runtimeRoot,
    findTool,
    discoverRoots,
    inspectSource,
    logger,
  });

  function diagnostics(input) {
    return diagnosticService.diagnostics(input);
  }

  function comment(input) {
    let archive = info(input);
    if (input.comment !== undefined) {
      return withSourceLock(archive.filePath, () => {
        archive = ensureFreshArchive(archive, input);
        if (archiveHasMissingVolumes(archive)) {
          const error = new Error(archive.warnings[0]);
          error.code = "MISSING_VOLUME";
          throw attachMissingDetails(error, archive);
        }
        if (
          (archive.partCount || 1) > 1
          || !["zip", "7z"].includes(archive.selection.format)
        ) {
          throw makeBusyError(
            "只有单文件 ZIP / 7Z 支持安全修改注释",
            "COMMENT_UNSUPPORTED",
          );
        }
        if (activeJobsForArchive(archive).length) {
          throw makeBusyError(
            "压缩包正在解压或体检，暂时不能修改注释",
          );
        }

        const commentDir = fs.mkdtempSync(path.join(runtimeRoot, "comment-"));
        const commentFile = path.join(commentDir, "comment.txt");
        fs.writeFileSync(commentFile, input.comment, { encoding: "utf8", mode: 0o600 });
        try {
          runSync(archive.tool, buildCommentArgs(archive.selection, {
            archivePath: archive.filePath,
            commentFile,
          }), {
            cwd: archive.directory,
          });
        } finally {
          try {
            fs.rmSync(commentDir, { recursive: true, force: true });
          } catch (error) {
            safeDiagnosticWrite(logger, {
              event: "comment_cleanup_error",
              path: commentDir,
              message: error.message,
            });
          }
        }
        return { success: true };
      });
    }
    const listResult = runSync(archive.tool, buildReadCommentArgs(archive.selection, {
      archivePath: archive.filePath,
    }), {
      cwd: archive.directory,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { comment: extractTechnicalListComment(listResult.stdout) };
  }

  function listJobs() {
    // 任务中心轮询入口：顺带唤起排队任务。
    spawnQueued();
    // 历史只保留最近 20 条，超出自动清除最旧（环形覆盖）。
    // listAndTrimHistory 在**一次**目录遍历里同时完成「溢出修剪」与「列出」，
    // 取代原先 removeFinishedOverflow() + list() 各扫一遍目录的做法。
    const { jobs } = store.listAndTrimHistory(20);
    const active = [];
    const history = [];
    for (const job of jobs) {
      const item = toJobView(job);
      item.queueAhead = computeQueueAheadFromList(job, jobs);
      if (TERMINAL_STATUSES.has(job.status)) {
        history.push(item);
      } else {
        active.push(item);
      }
    }
    return { active, history: history.slice(0, 20) };
  }

  // 手动清空解压历史：仅移除已结束任务的记录，进行中的任务与
  // 已解压的文件都不受影响。
  function clearHistory() {
    const removed = store.removeAllFinished();
    return { removed: removed.length };
  }

  async function previewFile(input) {
    const archive = info(input);
    if (archiveHasMissingVolumes(archive)) {
      const error = new Error(archive.warnings[0]);
      error.code = "MISSING_VOLUME";
      throw attachMissingDetails(error, archive);
    }
    const rawTargetPath = input.targetPath;
    if (!rawTargetPath) {
      throw new Error("未指定预览文件路径");
    }
    const targetPath = normalizeEntryPath(rawTargetPath);
    const previewDir = fs.mkdtempSync(path.join(runtimeRoot, "preview-"));
    const selectionFile = path.join(previewDir, "selection.txt");
    fs.writeFileSync(selectionFile, targetPath, { encoding: "utf8", mode: 0o600 });
    try {
      // 嵌套 TAR（.tar.gz/.tar.bz2/.tar.xz/.tar.zst/.tgz）需先经 withPreparedArchive
      // 解出内层 .tar 再按内部路径提取单文件，否则对包外层直接 -i@ 只会输出空字节。
      return withPreparedArchive(archive, input, (preparedArchive) => {
        const nestedPrepared = preparedArchive !== archive;
        const effectivePassword = nestedPrepared ? "" : (input.password || "");
        const effectiveCodePage = nestedPrepared ? "auto" : (input.codePage || "auto");
        let result;
        try {
          result = runSyncWithZipPasswordFallback(
            preparedArchive.tool,
            buildStdoutExtractArgs(preparedArchive.selection, {
              archivePath: preparedArchive.filePath,
              password: effectivePassword,
              codePage: effectiveCodePage,
              selectionFile,
            }),
            {
              cwd: preparedArchive.directory,
              maxBuffer: maxPreviewFileBytes,
              encoding: null,
              timeout: previewFileTimeoutMs,
              // 超时后必须真的把 7z 杀掉，否则它会在后台继续烧 CPU。
              killSignal: "SIGKILL",
              password: effectivePassword,
            },
            preparedArchive.selection.format,
            effectivePassword,
          );
        } catch (previewError) {
          // spawnSync 超时会给出 ETIMEDOUT（此时子进程已按 killSignal 被杀）。
          if (previewError.code === "ETIMEDOUT") {
            // 秒数格式化：45s 显示「45 秒」；不足 10s 保留一位小数，
            // 免得短超时（如单测里的 300ms）在文案里显示成「0 秒」。
            const timeoutSeconds = previewFileTimeoutMs / 1000;
            const secondsText = timeoutSeconds >= 10
              ? String(Math.round(timeoutSeconds))
              : String(Math.round(timeoutSeconds * 10) / 10);
            const error = new Error(
              `预览该文件已超过 ${secondsText} 秒，已中止：此压缩包很可能是固实（solid）压缩，`
              + "取出其中任一文件都需先解压整个包，耗时与压缩包体积成正比（与目标文件大小无关）。"
              + "建议直接解压后再查看。",
            );
            error.code = "PREVIEW_TIMEOUT";
            throw error;
          }
          // maxBuffer 触顶时 runSevenZipSync 转成 PREVIEW_LIMIT；
          // 这里换成更具体的 PREVIEW_TOO_LARGE，前端才能提示"文件太大"。
          if (previewError.code === "PREVIEW_LIMIT") {
            const limitMiB = Math.round(maxPreviewFileBytes / 1024 / 1024);
            const error = new Error(`文件超过预览上限（${limitMiB} MiB），无法预览`);
            error.code = "PREVIEW_TOO_LARGE";
            throw error;
          }
          throw previewError;
        }
        // runSevenZipSync 在 encoding:null 下回传 Buffer；这里加一层防御，
        // 万一将来有人改成 utf8，也不会静默产出内容错误的预览。
        const output = Buffer.isBuffer(result.stdout)
          ? result.stdout
          : Buffer.from(String(result.stdout || ""), "utf8");
        const isImage = /\.(png|jpe?g|gif|bmp|webp|ico|tiff?)$/i.test(targetPath);
        // F11：PDF 与图片走同一条 base64 路径 —— 前端拿到后装进
        // <iframe src=blob:...> 交给浏览器内置 PDF 查看器渲染，避免引入
        // pdf.js 这类新依赖。体积仍受 maxPreviewFileBytes（默认 12 MiB）封顶；
        // 超出的 PDF 走 PREVIEW_TOO_LARGE，前端在 previewFile 里转成明确提示。
        const isPdf = /\.pdf$/i.test(targetPath);
        if (isImage || isPdf) {
          return {
            content: output.toString("base64"),
            fileName: path.basename(targetPath),
            encoding: "base64",
          };
        }
        return {
          content: output.toString("utf8"),
          fileName: path.basename(targetPath),
          encoding: "utf8",
        };
      });
    } finally {
      fs.rmSync(previewDir, { recursive: true, force: true });
    }
  }

  return {
    cancel,
    clearHistory,
    comment,
    computeQueueAhead,
    createDirectory,
    diagnostics,
    directories,
    extract,
    info,
    launchWorker,
    listJobs,
    preview,
    previewFile,
    spawnQueued,
    status,
    store,
    test,
    logger,
  };
}

module.exports = {
  createServices,
  defaultRuntimeRoot,
};
