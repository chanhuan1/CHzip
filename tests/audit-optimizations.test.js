"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { inspectArchive } = require("../app/server/lib/archive-service");
const {
  JobStore,
  requestCancellation,
  stopAllActiveJobs,
} = require("../app/server/lib/jobs");
const {
  detectTechnicalListProperties,
  extractTechnicalListComment,
  parseTechnicalList,
} = require("../app/server/lib/preview");
const { createServices } = require("../app/server/lib/services");
const {
  buildExtractArgs,
  buildListArgs,
} = require("../app/server/lib/sevenzip");

require("../app/www/js/tree");
require("../app/www/js/ui-preview");
require("../app/www/js/ui-dialogs");
require("../app/www/js/ui-tree");
require("../app/www/js/ui-thumbs");
require("../app/www/js/ui-comment");
require("../app/www/js/ui-jobs");

function makeTempDir(t, prefix = "chzip-audit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// ---------------------------------------------------------------------------
// 1. CGI 静态资源路径安全与 MIME 处理
// ---------------------------------------------------------------------------

test("index.cgi rejects index.cgi suffix concatenation and encoded dot traversal", () => {
  const cgiPath = path.join(__dirname, "../app/ui/index.cgi");

  const concatRes = spawnSync("bash", [cgiPath], {
    env: {
      ...process.env,
      REQUEST_URI: "/cgi/ThirdParty/CHzip/index.cgifoo/bar.js",
    },
    encoding: "utf8",
  });
  assert.equal(concatRes.status, 0);
  assert.match(concatRes.stdout, /Status:\s*400 Bad Request/);

  const encodedDotsRes = spawnSync("bash", [cgiPath], {
    env: {
      ...process.env,
      REQUEST_URI: "/cgi/ThirdParty/CHzip/index.cgi/%2e%2e/ui/config",
    },
    encoding: "utf8",
  });
  assert.equal(encodedDotsRes.status, 0);
  assert.match(encodedDotsRes.stdout, /Status:\s*400 Bad Request/);

  const rootRes = spawnSync("bash", [cgiPath], {
    env: {
      ...process.env,
      REQUEST_URI: "/cgi/ThirdParty/CHzip/index.cgi",
    },
    encoding: "utf8",
  });
  assert.equal(rootRes.status, 0);
  assert.match(rootRes.stdout, /Content-Type:\s*text\/html;\s*charset=utf-8/);
  assert.match(rootRes.stdout, /<!DOCTYPE html>/);
});

// ---------------------------------------------------------------------------
// 2. 分卷头嗅探与首卷缺失计数
// ---------------------------------------------------------------------------

test("generic .001 split volume with 7z magic keeps split selection and emits no false formatMismatch", (t) => {
  const dir = makeTempDir(t);
  const part1 = path.join(dir, "bundle.001");
  const part2 = path.join(dir, "bundle.002");
  fs.writeFileSync(part1, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]));
  fs.writeFileSync(part2, Buffer.from("volume-2-payload"));

  const info = inspectArchive(part1, { sevenZip: null });
  assert.equal(info.selection.kind, "split");
  assert.equal(info.selection.format, "7z");
  assert.equal(info.selection.type, "7z.split");
  assert.equal(info.formatMismatch, null);
  assert.equal(info.warnings.some((w) => w.includes("不一致")), false);
  assert.equal(info.partCount, 2);

  const listArgs = buildListArgs(info.selection, { archivePath: part1 });
  const extractArgs = buildExtractArgs(info.selection, {
    archivePath: part1,
    outputDir: path.join(dir, "out"),
  });
  assert.equal(listArgs.some((arg) => arg.startsWith("-t")), false);
  assert.equal(extractArgs.some((arg) => arg.startsWith("-t")), false);
});

test("missing first numeric volume reports exact missingTotal without double counting", (t) => {
  const dir = makeTempDir(t);
  const part2 = path.join(dir, "movie.7z.002");
  fs.writeFileSync(part2, "part2");

  const singleMissing = inspectArchive(part2, { sevenZip: null });
  assert.equal(singleMissing.missingDetails.missingFirstVolume, true);
  assert.equal(singleMissing.missingTotal, 1);
  assert.equal(singleMissing.missingDetails.missingTotal, 1);
  assert.deepEqual(
    globalThis.CHzipUiDialogs.buildMissingVolumeNames(singleMissing.missingDetails),
    ["movie.7z.001"],
  );

  const dir2 = makeTempDir(t);
  const part3Only = path.join(dir2, "series.7z.003");
  fs.writeFileSync(part3Only, "part3");
  const twoMissing = inspectArchive(part3Only, { sevenZip: null });
  assert.equal(twoMissing.missingDetails.missingFirstVolume, true);
  assert.equal(twoMissing.missingTotal, 2);
  assert.equal(twoMissing.missingDetails.missingTotal, 2);
  assert.deepEqual(
    globalThis.CHzipUiDialogs.buildMissingVolumeNames(twoMissing.missingDetails),
    ["series.7z.001", "series.7z.002"],
  );
});

// ---------------------------------------------------------------------------
// 3. 技术列表 CRLF 解析、末尾限额与多行注释提取
// ---------------------------------------------------------------------------

test("parseTechnicalList handles CRLF output cleanly and enforces maxEntries at EOF", () => {
  const crlfText = [
    "7-Zip (z) 24.09 (x64)",
    "Path = /tmp/demo.zip",
    "Type = zip",
    "Solid = -",
    "Comment =",
    "{",
    "Release Notes",
    "",
    "Build Path = stable",
    "}",
    "----------",
    "Path = folder\\hello.txt",
    "Size = 12",
    "Packed Size = 10",
    "Attributes = A",
    "Encrypted = -",
  ].join("\r\n");

  const meta = detectTechnicalListProperties(crlfText);
  assert.equal(meta.format, "zip");
  assert.equal(meta.solid, false);

  const parsed = parseTechnicalList(crlfText);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].path, "folder/hello.txt");
  assert.equal(parsed.entries[0].attributes, "A");
  assert.equal(
    extractTechnicalListComment(crlfText),
    "Release Notes\n\nBuild Path = stable",
  );

  assert.throws(
    () => parseTechnicalList(crlfText, { maxEntries: 0 }),
    (error) => error?.code === "PREVIEW_LIMIT",
  );
});

test("extractTechnicalListComment ignores entry-level comments after separator", () => {
  const listOutput = [
    "Path = /tmp/no-archive-comment.zip",
    "Type = zip",
    "----------",
    "Path = file.txt",
    "Size = 5",
    "Comment = entry-only comment",
    "",
  ].join("\n");
  assert.equal(extractTechnicalListComment(listOutput), "");
});

// ---------------------------------------------------------------------------
// 4. JobStore 健壮性、取消竞态保护与孤儿取消收敛
// ---------------------------------------------------------------------------

test("JobStore tolerates corrupt job json and cleanupExpired batchSize does not starve behind fresh files", (t) => {
  const runtimeRoot = makeTempDir(t);
  const store = new JobStore(runtimeRoot);
  const fresh = store.create({
    archivePath: "/tmp/a.zip",
    outputDir: "/tmp/out-a",
  });
  const expired = store.create({
    archivePath: "/tmp/b.zip",
    outputDir: "/tmp/out-b",
  });
  store.update(expired.id, (cur) => ({
    ...cur,
    status: "success",
    finishedAt: new Date(Date.now() - 3600_000).toISOString(),
  }));

  // 写入一个损坏的 JSON 文件：countActive / listAndTrimHistory / removeAllFinished 均不应崩溃
  const corruptId = "f".repeat(32);
  const corruptPath = store.jobPath(corruptId);
  fs.writeFileSync(corruptPath, "{broken-json", "utf8");
  const past = new Date(Date.now() - 7200_000);
  fs.utimesSync(corruptPath, past, past);

  assert.equal(store.countActive(), 1);
  const listed = store.listAndTrimHistory();
  assert.equal(listed.jobs.filter((j) => j.status === "queued").length, 1);

  // batchSize=1 仍能跨过排在前面的 fresh 文件，精准清理过期项与过期损坏记录
  const firstSweep = store.cleanupExpired({ maxAgeMs: 1000, batchSize: 1 });
  assert.equal(firstSweep.length, 1);
  const secondSweep = store.cleanupExpired({ maxAgeMs: 1000, batchSize: 1 });
  assert.equal(secondSweep.length, 1);

  assert.ok(store.read(fresh.id));
  assert.equal(store.read(expired.id), null);
  assert.equal(fs.existsSync(corruptPath), false);
});

test("requestCancellation preserves completed job output when worker finishes concurrently", async (t) => {
  const runtimeRoot = makeTempDir(t);
  const outputDir = path.join(runtimeRoot, "finished-output");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "result.txt"), "important data");

  const store = new JobStore(runtimeRoot);
  const job = store.create({
    archivePath: "/tmp/done.zip",
    outputDir,
    outputOwned: true,
  });
  store.update(job.id, (cur) => ({
    ...cur,
    status: "running",
    startedAt: new Date().toISOString(),
  }));

  // 模拟取消读取快照后、加锁更新前，worker 恰好落盘 success
  const originalRead = store.read.bind(store);
  let intercepted = false;
  store.read = (id) => {
    const snap = originalRead(id);
    if (!intercepted && id === job.id) {
      intercepted = true;
      store.update(id, (cur) => ({
        ...cur,
        status: "success",
        phase: "complete",
        finishedAt: new Date().toISOString(),
      }));
    }
    return snap;
  };

  const result = await requestCancellation(store, job.id);
  assert.equal(result.status, "success");
  assert.equal(fs.existsSync(path.join(outputDir, "result.txt")), true);
});

test("requestCancellation immediately converges to cancelled when worker process is already dead", async (t) => {
  const runtimeRoot = makeTempDir(t);
  const partialDir = path.join(runtimeRoot, "partial-out");
  fs.mkdirSync(partialDir, { recursive: true });
  fs.writeFileSync(path.join(partialDir, "part.txt"), "partial");

  const store = new JobStore(runtimeRoot);
  const deadPid = 999991;
  const job = store.create({
    archivePath: "/tmp/orphan.zip",
    outputDir: partialDir,
    outputOwned: true,
  });
  store.update(job.id, (cur) => ({
    ...cur,
    status: "running",
    startedAt: new Date().toISOString(),
    workerPid: deadPid,
    processGroupPid: deadPid,
  }));

  const esrchKill = () => {
    const err = new Error("No such process");
    err.code = "ESRCH";
    throw err;
  };

  const cancelled = await requestCancellation(store, job.id, {
    kill: esrchKill,
    sleep: async () => {},
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.partialSuccess, true);
  assert.equal(fs.existsSync(path.join(partialDir, "part.txt")), true);

  // stopAllActiveJobs 也能批量收敛剩余排队任务并清理未启动输出目录
  const queuedDir = path.join(runtimeRoot, "queued-out");
  fs.mkdirSync(queuedDir, { recursive: true });
  const queued = store.create({
    archivePath: "/tmp/queued.zip",
    outputDir: queuedDir,
    outputOwned: true,
  });
  const stopped = await stopAllActiveJobs([runtimeRoot], {
    kill: esrchKill,
    sleep: async () => {},
  });
  assert.deepEqual(stopped, [queued.id]);
  assert.equal(store.read(queued.id).status, "cancelled");
  assert.equal(fs.existsSync(queuedDir), false);
});

// ---------------------------------------------------------------------------
// 5. services.previewFile 嵌套 TAR 支持与预览直接返回注释
// ---------------------------------------------------------------------------

test("services.preview returns archive comment and previewFile extracts from nested tar.gz", async (t) => {
  const root = makeTempDir(t);
  const tgzPath = path.join(root, "app.tar.gz");
  fs.writeFileSync(tgzPath, "fake-tgz-bytes");

  const calls = [];
  const services = createServices({
    runtimeRoot: path.join(root, "runtime"),
    discoverRoots: () => [root],
    findTool: () => ({ path: "/mock/7zzs", source: "bundled" }),
    runSync(tool, args) {
      calls.push(args);
      if (args[0] === "x") {
        const outArg = args.find((a) => a.startsWith("-o"));
        const outDir = outArg.slice(2);
        fs.writeFileSync(path.join(outDir, "app.tar"), "fake-inner-tar");
        return { exitCode: 0, stdout: "", stderr: "", log: "" };
      }
      if (args[0] === "l") {
        return {
          exitCode: 0,
          stdout: [
            "Type = tar",
            "Comment = Tarball Comment",
            "----------",
            "Path = README",
            "Size = 5",
            "Attributes = A",
            "",
          ].join("\n"),
          stderr: "",
          log: "",
        };
      }
      if (args[0] === "e") {
        return {
          exitCode: 0,
          stdout: Buffer.from("hello"),
          stderr: Buffer.alloc(0),
          log: "",
        };
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  });

  const previewResult = services.preview({ path: tgzPath });
  assert.equal(previewResult.comment, "Tarball Comment");

  const fileResult = await services.previewFile({
    path: tgzPath,
    targetPath: "README",
  });
  assert.equal(fileResult.content, "hello");
  assert.equal(fileResult.encoding, "utf8");
  assert.ok(
    calls.some((args) => args[0] === "e" && args.some((a) => a.endsWith("app.tar"))),
    "previewFile 应针对解出的内层 tar 执行提取",
  );
});

// ---------------------------------------------------------------------------
// 6. 前端交互回归测试（目录选择器、文件树搜索预览与统计缓存、高亮、注释与轮询）
// ---------------------------------------------------------------------------

test("ui-dialogs selectDirectoryNode preserves api when expanding child directory", async () => {
  const requestedUrls = [];
  const api = {
    apiUrl(name, params) {
      return `?api=${name}&path=${encodeURIComponent(params.path || "")}`;
    },
    async requestJson(url) {
      requestedUrls.push(url);
      return { path: "/vol1/share/sub", canSelect: true, children: [] };
    },
  };

  function makeMockEl(tag) {
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      disabled: false,
      hidden: false,
      children: [],
      style: { setProperty() {} },
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
      setAttribute() {},
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      async trigger(type) {
        const fn = listeners.get(type);
        if (fn) {
          await fn({ stopPropagation() {} });
        }
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
    };
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeMockEl(tag),
  };
  try {
    const directoryTree = makeMockEl("div");
    const state = {
      filePath: "/vol1/share/demo.zip",
      directoryRoots: [{ path: "/vol1/share", canBrowse: true, canSelect: true }],
      directoryCache: new Map([
        ["/vol1/share", {
          path: "/vol1/share",
          canSelect: true,
          children: [{ name: "sub", path: "/vol1/share/sub", canBrowse: true, canSelect: true }],
        }],
      ]),
      directoryExpanded: new Set(["/vol1/share"]),
      pendingDirectory: "/vol1/share",
      pendingDirectorySelectable: true,
      directoryRequestId: 1,
      elements: {
        directoryTree,
        directoryDialog: { hidden: false },
        directoryDialogPath: { textContent: "", title: "" },
        chooseDirectoryBtn: { disabled: false },
        createDirectoryBtn: { disabled: false },
        directoryUpBtn: { disabled: false },
      },
    };

    globalThis.CHzipUiDialogs.renderDirectoryTree(state, api);
    // 第 0 行是 /vol1/share，第 1 行是 /vol1/share/sub
    const subRowBefore = directoryTree.children[1];
    const subLabelBtn = subRowBefore.children[1];
    // 先点击目录文字选中该节点（此前这里重绘会丢失 api）
    await subLabelBtn.trigger("click");

    const subRowAfter = directoryTree.children[1];
    const subToggleBtn = subRowAfter.children[0];
    await subToggleBtn.trigger("click");

    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /%2Fvol1%2Fshare%2Fsub/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("ui-tree search rows render preview buttons and cache directoryStats across tree re-renders", async () => {
  function makeNode(tag) {
    const classes = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      title: "",
      dataset: {},
      children: [],
      style: { setProperty() {} },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
        },
      },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      append(...nodes) {
        for (const n of nodes) {
          if (n.tagName === "FRAGMENT") {
            el.children.push(...n.children);
            n.children = [];
          } else {
            el.children.push(n);
          }
        }
      },
      replaceChildren(...nodes) {
        el.children = [...nodes];
      },
    };
    return el;
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode("FRAGMENT"),
  };
  try {
    const entries = [
      { type: "file", path: "docs/readme.txt", name: "readme.txt", size: 64, packedSize: 32 },
      { type: "file", path: "docs/data.bin", name: "data.bin", size: 128, packedSize: 100 },
    ];
    const tree = globalThis.CHzipTree.buildTree(entries);
    let statsComputeCount = 0;
    const wrappedTreeApi = {
      ...globalThis.CHzipTree,
      computeDirectoryStats(nodes) {
        statsComputeCount += 1;
        return globalThis.CHzipTree.computeDirectoryStats(nodes);
      },
    };
    const fileTree = makeNode("div");
    const state = {
      filePath: "/tmp/demo.zip",
      entries,
      tree,
      allFilePaths: ["docs/readme.txt", "docs/data.bin"],
      fileSizeByPath: new Map([["docs/readme.txt", 64], ["docs/data.bin", 128]]),
      selectedPaths: new Set(["docs/readme.txt", "docs/data.bin"]),
      expandedPaths: new Set(["docs"]),
      previewableFiles: new Set(["docs/readme.txt"]),
      previewReady: true,
      previewLimited: false,
      previewSolid: false,
      searchRenderId: 0,
      directoryStats: null,
      directoryStatsTree: null,
      elements: {
        fileTree,
        treeSearchInput: { value: "" },
        treeSearchSummary: { hidden: true, textContent: "" },
        selectionSummary: { textContent: "" },
        selectAllInput: { checked: true, indeterminate: false },
      },
    };

    // 连续渲染同一棵树两次（模拟展开/折叠），directoryStats 只算一次
    globalThis.CHzipUiTree.renderTree(state, wrappedTreeApi);
    globalThis.CHzipUiTree.renderTree(state, wrappedTreeApi);
    assert.equal(statsComputeCount, 1);

    // 搜索结果中可预览文件同样应渲染 .tree-preview-btn
    state.elements.treeSearchInput.value = "readme";
    globalThis.CHzipUiTree.renderTree(state, wrappedTreeApi);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fileTree.children.length, 1);
    const actionCell = fileTree.children[0].children[8];
    assert.equal(actionCell.children.length, 1);
    assert.equal(actionCell.children[0].className, "tree-preview-btn");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("ui-preview single-pass syntax highlighter, extensionless text detection and base64 decoder", () => {
  const {
    decodeBase64Bytes,
    highlightSyntax,
    isPreviewable,
    isTextFile,
  } = globalThis.CHzipPreview;

  const highlighted = highlightSyntax('if (count > 0) { return compute ("if (1) return 2"); }');
  assert.match(highlighted, /<span class="syntax-keyword">if<\/span> \(/);
  assert.match(highlighted, /<span class="syntax-keyword">return<\/span> <span class="syntax-function">compute<\/span> \(/);
  assert.match(
    highlighted,
    /<span class="syntax-string">"if \(1\) return 2"<\/span>/,
    "字符串内部不应被二次插入关键字或数字标签",
  );

  for (const name of ["Dockerfile", "src/Makefile", "LICENSE", "README", ".env.production"]) {
    assert.equal(isTextFile(name), true, `${name} 应识别为文本文件`);
    assert.equal(isPreviewable(name, 512), true);
  }

  const raw = Buffer.from([0, 1, 2, 128, 254, 255]);
  const decoded = decodeBase64Bytes(raw.toString("base64"));
  assert.deepEqual(Array.from(decoded), Array.from(raw));
});

test("ui-thumbs createThumbCache notifies onEvict when LRU capacity is exceeded", () => {
  const revoked = [];
  const evicted = [];
  const prevUrl = globalThis.URL;
  globalThis.URL = {
    revokeObjectURL(url) {
      revoked.push(url);
    },
  };
  try {
    const cache = globalThis.CHzipUiThumbs.createThumbCache(2);
    cache.setOnEvict((filePath, url) => evicted.push([filePath, url]));
    cache.set("a.png", "blob:a");
    cache.set("b.png", "blob:b");
    cache.set("c.png", "blob:c");
    assert.deepEqual(evicted, [["a.png", "blob:a"]]);
    assert.deepEqual(revoked, ["blob:a"]);
  } finally {
    globalThis.URL = prevUrl;
  }
});

test("ui-comment supports preview hydration, read-only RAR viewing, and status update on save", async () => {
  let availabilityCalls = 0;
  let savedPayload = null;
  const elements = {
    commentStatus: {
      textContent: "",
      classList: {
        classes: new Set(),
        add(c) { this.classes.add(c); },
        remove(c) { this.classes.delete(c); },
      },
    },
    commentError: { textContent: "", hidden: true },
    commentTextarea: { value: "", readOnly: false, focus() {} },
    commentDialog: { hidden: true },
    saveCommentBtn: { disabled: false, hidden: false, textContent: "保存" },
    commentCopyBtn: { textContent: "复制" },
  };
  const state = {
    filePath: "/vol1/share/archive.rar",
    info: { partCount: 2, selection: { format: "rar" } },
    running: false,
    previewing: false,
    hasComment: false,
    elements,
    onAvailabilityChange() {
      availabilityCalls += 1;
    },
  };
  const manager = globalThis.CHzipComment.createCommentManager(state, {
    async postApi(name, payload) {
      savedPayload = { name, payload };
      return {};
    },
  });

  manager.applyCommentFromPreview("RAR Multi-volume Comment");
  assert.equal(state.hasComment, true);
  assert.equal(elements.commentStatus.textContent, "RAR Multi-volume Comment");
  assert.ok(availabilityCalls >= 1);

  // RAR 多分卷有注释时允许以只读模式打开查看
  manager.openCommentDialog();
  assert.equal(elements.commentDialog.hidden, false);
  assert.equal(elements.commentTextarea.readOnly, true);
  assert.equal(elements.saveCommentBtn.hidden, true);

  // 切换到单卷 ZIP 后允许编辑并保存后即时刷新状态栏
  state.filePath = "/vol1/share/single.zip";
  state.info = { partCount: 1, selection: { format: "zip" } };
  manager.openCommentDialog();
  assert.equal(elements.commentTextarea.readOnly, false);
  assert.equal(elements.saveCommentBtn.hidden, false);
  elements.commentTextarea.value = "Updated ZIP Comment";
  await manager.saveComment();
  assert.deepEqual(savedPayload, {
    name: "comment",
    payload: { path: "/vol1/share/single.zip", comment: "Updated ZIP Comment" },
  });
  assert.equal(elements.commentStatus.textContent, "Updated ZIP Comment");
});

test("ui-jobs pollStatus preserves failed job requestId and stops cleanly on expired jobs", async () => {
  const makeElements = () => ({
    progressFill: { style: {}, classList: { toggle() {} } },
    progressText: { textContent: "", hidden: true },
    progressTrack: { setAttribute() {}, classList: { toggle() {}, remove() {}, add() {} } },
    jobState: { textContent: "" },
    currentFile: { textContent: "" },
    progressEta: { hidden: true, textContent: "" },
    notice: { className: "", textContent: "" },
    diagnosticsBtn: { hidden: true },
    cancelBtn: { disabled: false, hidden: false },
    jobBar: { classList: { toggle() {}, remove() {} } },
  });

  const failedState = {
    filePath: "/vol1/share/broken.zip",
    jobId: "1".repeat(32),
    running: true,
    lastRequestId: "",
    elements: makeElements(),
  };
  await globalThis.CHzipUiJobs.pollStatus(failedState, {}, {
    active: [],
    history: [{
      id: "1".repeat(32),
      status: "failed",
      phase: "failed",
      progress: 12,
      requestId: "req-worker-99",
      error: { code: "DAMAGED", message: "CRC 失败" },
    }],
  });
  assert.equal(failedState.running, false);
  assert.equal(failedState.lastRequestId, "req-worker-99");
  assert.equal(failedState.elements.diagnosticsBtn.hidden, false);

  // 连续两次查询不到 jobId 时优雅结束轮询，不死循环也不误记连接中断
  const expiredState = {
    filePath: "/vol1/share/gone.zip",
    jobId: "2".repeat(32),
    running: true,
    pollFailCount: 0,
    missingJobCount: 0,
    elements: makeElements(),
  };
  const emptyApi = {
    POLL_TIMEOUT_MS: 1000,
    apiUrl: () => "?api=jobs",
    async requestJson() {
      return { active: [], history: [] };
    },
  };
  await globalThis.CHzipUiJobs.pollStatus(expiredState, emptyApi);
  assert.equal(expiredState.running, true);
  assert.equal(expiredState.pollFailCount, 0);

  await globalThis.CHzipUiJobs.pollStatus(expiredState, emptyApi);
  assert.equal(expiredState.running, false);
  assert.equal(expiredState.jobId, "");
  assert.equal(expiredState.pollFailCount, 0);
  assert.equal(expiredState.elements.jobState.textContent, "任务已结束");
});

test("ui-tree column sort header toggles direction, sorts tree and search rows, and syncs button state", async () => {
  function makeNode(tag) {
    const classes = new Set();
    const attrs = {};
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      title: "",
      disabled: false,
      dataset: {},
      children: [],
      style: { setProperty() {} },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
      },
      setAttribute(name, value) { attrs[name] = String(value); },
      getAttribute(name) { return attrs[name]; },
      removeAttribute(name) { delete attrs[name]; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      closest(selector) {
        if (selector.includes(".tree-col-btn") && el.dataset.sortKey) {
          return el;
        }
        return null;
      },
      querySelectorAll() { return el.children; },
      clickOn(target) {
        listeners.get("click")?.({ target });
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n.tagName === "FRAGMENT") {
            el.children.push(...n.children);
            n.children = [];
          } else {
            el.children.push(n);
          }
        }
      },
      replaceChildren(...nodes) {
        el.children = [...nodes];
      },
    };
    return el;
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode("FRAGMENT"),
  };
  try {
    const header = makeNode("div");
    const colButtons = ["name", "modified", "type", "size"].map((key) => {
      const btn = makeNode("button");
      btn.dataset.sortKey = key;
      btn.disabled = true;
      return btn;
    });
    header.children = colButtons;
    const [nameBtn, , , sizeBtn] = colButtons;

    const entries = [
      { type: "file", path: "alpha.txt", name: "alpha.txt", size: 100, packedSize: 50 },
      { type: "file", path: "big.mkv", name: "big.mkv", size: 9000, packedSize: 8000 },
      { type: "file", path: "mid.bin", name: "mid.bin", size: 500, packedSize: 400 },
    ];
    const fileTree = makeNode("div");
    const state = {
      filePath: "/tmp/sort.zip",
      entries,
      tree: globalThis.CHzipTree.buildTree(entries),
      allFilePaths: entries.map((e) => e.path),
      fileSizeByPath: new Map(entries.map((e) => [e.path, e.size])),
      selectedPaths: new Set(entries.map((e) => e.path)),
      expandedPaths: new Set(),
      previewableFiles: new Set(),
      previewReady: true,
      previewLimited: false,
      previewSolid: false,
      searchRenderId: 0,
      treeSort: { key: "name", direction: "asc" },
      treeSortTree: null,
      treeSortStamp: "",
      directoryStats: null,
      directoryStatsTree: null,
      elements: {
        fileTree,
        treeColumnHeader: header,
        treeSearchInput: { value: "", disabled: false },
        treeSearchSummary: { hidden: true, textContent: "" },
        selectionSummary: { textContent: "" },
        selectAllInput: { checked: true, indeterminate: false, disabled: false },
      },
    };

    globalThis.CHzipUiTree.initColumnSort(state, globalThis.CHzipTree);
    globalThis.CHzipUiTree.setPreviewControls(true, state);
    assert.equal(sizeBtn.disabled, false);

    // 首次点击「大小」默认降序，最大文件 big.mkv 排第一
    header.clickOn(sizeBtn);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(state.treeSort, { key: "size", direction: "desc" });
    assert.equal(sizeBtn.classList.contains("is-sorted"), true);
    assert.equal(sizeBtn.getAttribute("data-sort-dir"), "desc");
    assert.equal(nameBtn.classList.contains("is-sorted"), false);
    assert.deepEqual(
      fileTree.children.map((row) => row.dataset.path),
      ["big.mkv", "mid.bin", "alpha.txt"],
    );

    // 再点一次「大小」切换为升序，最小文件 alpha.txt 排第一
    header.clickOn(sizeBtn);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(state.treeSort, { key: "size", direction: "asc" });
    assert.equal(sizeBtn.getAttribute("data-sort-dir"), "asc");
    assert.deepEqual(
      fileTree.children.map((row) => row.dataset.path),
      ["alpha.txt", "mid.bin", "big.mkv"],
    );

    // 搜索结果同样遵从当前排序（按大小降序）
    header.clickOn(sizeBtn);
    state.elements.treeSearchInput.value = ".";
    globalThis.CHzipUiTree.renderTree(state, globalThis.CHzipTree);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      fileTree.children.map((row) => row.dataset.path),
      ["big.mkv", "mid.bin", "alpha.txt"],
    );
  } finally {
    globalThis.document = prevDoc;
  }
});
