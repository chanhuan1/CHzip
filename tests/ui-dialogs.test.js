"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

// ui-dialogs.js 是浏览器 IIFE，导出对象挂在 window/globalThis 上。
require("../app/www/js/ui-dialogs");

const DIALOGS = globalThis.CHzipUiDialogs;

test("CHzipUiDialogs exports recordDiagnosticError (called from app.js)", () => {
  // 回归锁：app.js:549/693 在 catch 路径里调 uiDialogs.recordDiagnosticError，
  // 它曾在导出对象里漏掉 —— 那两条路径会 TypeError，诊断记录本身崩掉。
  assert.equal(typeof DIALOGS.recordDiagnosticError, "function");
});

test("every app.js uiDialogs.* call resolves to an exported function", () => {
  // 通用防回归：扫 app.js 里所有 uiDialogs.X( 调用，逐个断言 X 已导出且
  // 是函数——比逐个硬编码清单更能防下一次漏导出。
  assertExportedCallsResolve("app.js", "uiDialogs", DIALOGS);
});

// 扫指定源文件里所有 `<receiver>.<name>(` 调用，逐个断言已导出。
function assertExportedCallsResolve(sourceName, receiver, exportObject) {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "app", "www", "js", sourceName),
    "utf8",
  );
  const called = new Set();
  const pattern = new RegExp(`\\b${receiver}\\.(\\w+)\\s*\\(`, "g");
  for (const match of source.matchAll(pattern)) {
    called.add(match[1]);
  }
  assert.ok(called.size > 0, `应扫到至少一个 ${receiver}.* 调用`);
  for (const name of called) {
    assert.equal(
      typeof exportObject[name],
      "function",
      `${sourceName} 调用了 ${receiver}.${name}，但它不在导出对象里`,
    );
  }
}

// ------------------------------------------------------------ 其它全局对象同款对账

require("../app/www/js/ui-jobs");
require("../app/www/js/ui-preview");

test("every app.js uiJobs.* call resolves to an exported function", () => {
  assertExportedCallsResolve("app.js", "uiJobs", globalThis.CHzipUiJobs);
});

test("every app.js uiPreview.* call resolves to an exported function", () => {
  assertExportedCallsResolve("app.js", "uiPreview", globalThis.CHzipPreview);
});

require("../app/www/js/ui-tree");

test("every app.js uiTree.* call resolves to an exported function", () => {
  assertExportedCallsResolve("app.js", "uiTree", globalThis.CHzipUiTree);
});

test("engine status is concise and keeps details in the tooltip", () => {
    const elements = {
        archiveType: {},
        archiveTitle: {},
        filePath: {},
        partCount: {},
        warningList: {},
        volumeList: { replaceChildren() {} },
        volumeCount: {},
        volumeDetails: { open: false },
        toolStatus: {},
        selectedDirectoryPath: {},
        outputPreview: {},
    };
    const state = { elements, selectedDirectory: "" };

    DIALOGS.renderInfo({
        filePath: "/vol1/share/a.zip",
        fileName: "a.zip",
        partCount: 1,
        parts: [],
        warnings: [],
        tool: { source: "bundled", path: "/var/apps/CHzip/7zzs" },
        selection: { format: "zip" },
    }, state);

    assert.equal(elements.toolStatus.textContent, "引擎就绪");
    assert.match(elements.toolStatus.title, /bundled/);
    assert.equal(elements.filePath.title, "/vol1/share/a.zip");
});

test("recognized volumes default to expanded and empty volumes stay closed", () => {
    const elements = {
        archiveType: {},
        archiveTitle: {},
        filePath: {},
        partCount: {},
        warningList: {},
        volumeList: { replaceChildren() {}, append() {} },
        volumeCount: {},
        volumeDetails: { open: false },
        toolStatus: {},
        selectedDirectoryPath: {},
        outputPreview: {},
    };
    const state = { elements, selectedDirectory: "" };
    const originalDocument = globalThis.document;
    globalThis.document = {
        createElement: () => ({
            append() {},
            className: "",
            textContent: "",
            title: "",
        }),
    };
    try {
        DIALOGS.renderInfo({
            filePath: "/vol1/share/a.7z.001",
            fileName: "a.7z.001",
            partCount: 2,
            parts: [
                { path: "/vol1/share/a.7z.001", name: "a.7z.001", size: 100 },
                { path: "/vol1/share/a.7z.002", name: "a.7z.002", size: 100 },
            ],
            warnings: [],
            tool: { source: "bundled", path: "/var/apps/CHzip/7zzs" },
            selection: { format: "7z" },
        }, state);
        assert.equal(elements.volumeDetails.open, true);
        assert.equal(elements.volumeCount.textContent, "2");

        DIALOGS.renderInfo({
            filePath: "/vol1/share/a.zip",
            fileName: "a.zip",
            parts: [],
            warnings: [],
            tool: { source: "bundled", path: "/var/apps/CHzip/7zzs" },
            selection: { format: "zip" },
        }, state);
        assert.equal(elements.volumeDetails.open, false);
    } finally {
        if (originalDocument) {
            globalThis.document = originalDocument;
        } else {
            delete globalThis.document;
        }
    }
});

test("opening a later split volume explains the first-volume redirect", () => {
    const elements = {
        archiveType: {},
        archiveTitle: {},
        filePath: {},
        partCount: {},
        warningList: { hidden: true, textContent: "" },
        volumeList: { replaceChildren() {}, append() {} },
        volumeCount: {},
        volumeDetails: { open: false },
        toolStatus: {},
        selectedDirectoryPath: {},
        outputPreview: {},
    };
    const state = { elements, selectedDirectory: "" };

    DIALOGS.renderInfo({
        filePath: "/vol1/share/BEN.7z.001",
        fileName: "BEN.7z.001",
        selectedFilePath: "/vol1/share/BEN.7z.002",
        selectedFileName: "BEN.7z.002",
        partCount: 3,
        parts: [],
        warnings: [],
        tool: { source: "bundled", path: "/var/apps/CHzip/7zzs" },
        selection: { kind: "split", format: "7z" },
    }, state);

    assert.equal(elements.warningList.hidden, false);
    assert.match(elements.warningList.textContent, /从后续分卷 BEN\.7z\.002 进入/);
    assert.match(elements.warningList.textContent, /首卷 BEN\.7z\.001/);
});
