"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  buildTree,
  collectDescendantFiles,
  computeDirectoryStats,
  computeSelectionCounts,
  createSearchScheduler,
  defaultSortDirection,
  renderBatches,
  searchFiles,
  selectionState,
  sortEntries,
  sortTree,
  stateFromCounts,
} = require("../app/www/js/tree");

test("buildTree creates correct directory structure", () => {
  const entries = [
    { path: "dir1/file1.txt", type: "file", size: 100 },
    { path: "dir1/file2.txt", type: "file", size: 200 },
    { path: "dir2/subdir/file3.txt", type: "file", size: 300 },
    { path: "rootfile.txt", type: "file", size: 50 },
  ];
  const tree = buildTree(entries);
  assert.equal(tree.length, 3);
  assert.equal(tree[0].name, "dir1");
  assert.equal(tree[0].type, "directory");
  assert.equal(tree[0].children.length, 2);
  assert.equal(tree[1].name, "dir2");
  assert.equal(tree[1].children.length, 1);
  assert.equal(tree[2].name, "rootfile.txt");
  assert.equal(tree[2].type, "file");
});

test("buildTree handles empty entries", () => {
  const tree = buildTree([]);
  assert.equal(tree.length, 0);
});

test("buildTree handles entries with backslashes", () => {
  const entries = [
    { path: "dir\\file.txt", type: "file", size: 100 },
  ];
  const tree = buildTree(entries);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].name, "dir");
  assert.equal(tree[0].children[0].name, "file.txt");
});

test("collectDescendantFiles returns all files under a node", () => {
  const entries = [
    { path: "dir/file1.txt", type: "file", size: 100 },
    { path: "dir/file2.txt", type: "file", size: 200 },
    { path: "dir/sub/file3.txt", type: "file", size: 300 },
  ];
  const tree = buildTree(entries);
  const files = collectDescendantFiles(tree[0]);
  assert.equal(files.length, 3);
  assert.ok(files.includes("dir/file1.txt"));
  assert.ok(files.includes("dir/file2.txt"));
  assert.ok(files.includes("dir/sub/file3.txt"));
});

test("collectDescendantFiles returns single file for file node", () => {
  const entries = [
    { path: "file.txt", type: "file", size: 100 },
  ];
  const tree = buildTree(entries);
  const files = collectDescendantFiles(tree[0]);
  assert.deepEqual(files, ["file.txt"]);
});

test("selectionState returns correct states", () => {
  const entries = [
    { path: "dir/file1.txt", type: "file", size: 100 },
    { path: "dir/file2.txt", type: "file", size: 200 },
  ];
  const tree = buildTree(entries);
  const node = tree[0];

  assert.equal(selectionState(node, new Set()), "unchecked");
  assert.equal(selectionState(node, new Set(["dir/file1.txt"])), "mixed");
  assert.equal(selectionState(node, new Set(["dir/file1.txt", "dir/file2.txt"])), "checked");
});

test("searchFiles finds matching files", () => {
  const entries = [
    { path: "dir/file1.txt", type: "file", size: 100 },
    { path: "dir/file2.log", type: "file", size: 200 },
    { path: "other/file3.txt", type: "file", size: 300 },
  ];
  const results = searchFiles(entries, ".txt");
  assert.equal(results.length, 2);
  assert.ok(results.some((e) => e.path === "dir/file1.txt"));
  assert.ok(results.some((e) => e.path === "other/file3.txt"));
});

test("searchFiles returns empty for no matches", () => {
  const entries = [
    { path: "dir/file1.txt", type: "file", size: 100 },
  ];
  const results = searchFiles(entries, ".xyz");
  assert.equal(results.length, 0);
});

test("createSearchScheduler schedules callbacks", () => {
  return new Promise((resolve, reject) => {
    const scheduler = createSearchScheduler({ delay: 50 });
    let called = false;
    const generation = scheduler.schedule(() => {
      called = true;
      try {
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    assert.equal(scheduler.isCurrent(generation), true);
    setTimeout(() => {
      if (!called) {
        reject(new Error("Callback was not called"));
      }
    }, 200);
  });
});

test("createSearchScheduler cancels pending callbacks", () => {
  return new Promise((resolve, reject) => {
    const scheduler = createSearchScheduler({ delay: 50 });
    let called = false;
    scheduler.schedule(() => {
      called = true;
    });
    scheduler.cancel();
    setTimeout(() => {
      if (called) {
        reject(new Error("Callback should have been cancelled"));
      } else {
        resolve();
      }
    }, 100);
  });
});

// ------------------------------------------- 预聚合选中计数（等价性）

test("computeSelectionCounts aggregates per subtree", () => {
  const entries = [
    { path: "a/1.txt", type: "file", size: 1 },
    { path: "a/2.txt", type: "file", size: 1 },
    { path: "a/sub/3.txt", type: "file", size: 1 },
    { path: "b/4.txt", type: "file", size: 1 },
  ];
  const tree = buildTree(entries);
  const selected = new Set(["a/1.txt", "a/sub/3.txt"]);
  const counts = computeSelectionCounts(tree, selected);

  const a = tree.find((node) => node.path === "a");
  assert.deepEqual(counts.get(a), { fileCount: 3, selectedCount: 2 });
  assert.equal(selectionState(a, selected, counts), "mixed");

  const sub = a.children.find((node) => node.path === "a/sub");
  assert.deepEqual(counts.get(sub), { fileCount: 1, selectedCount: 1 });
  assert.equal(selectionState(sub, selected, counts), "checked");

  const b = tree.find((node) => node.path === "b");
  assert.deepEqual(counts.get(b), { fileCount: 1, selectedCount: 0 });
  assert.equal(selectionState(b, selected, counts), "unchecked");

  const rootFile = b.children.find((node) => node.path === "b/4.txt");
  assert.deepEqual(counts.get(rootFile), { fileCount: 1, selectedCount: 0 });
});

test("stateFromCounts mirrors the original tri-state rules", () => {
  assert.equal(stateFromCounts(null), "unchecked");
  assert.equal(stateFromCounts({ fileCount: 0, selectedCount: 0 }), "unchecked");
  assert.equal(stateFromCounts({ fileCount: 3, selectedCount: 0 }), "unchecked");
  assert.equal(stateFromCounts({ fileCount: 3, selectedCount: 3 }), "checked");
  assert.equal(stateFromCounts({ fileCount: 3, selectedCount: 1 }), "mixed");
});

function createRandom(seed) {
  let value = seed;
  return () => {
    value = (value * 1103515245 + 12345) % 2147483648;
    return value / 2147483648;
  };
}

test("computeSelectionCounts agrees with the legacy recursion on random trees", () => {
  const random = createRandom(20260914);

  for (let round = 0; round < 25; round += 1) {
    const entries = [];
    const directoryCount = 1 + Math.floor(random() * 4);
    for (let d = 0; d < directoryCount; d += 1) {
      const dir = `dir${d}`;
      const fileCount = 1 + Math.floor(random() * 5);
      for (let f = 0; f < fileCount; f += 1) {
        entries.push({ path: `${dir}/f${f}.txt`, type: "file", size: f });
      }
      if (random() > 0.5) {
        entries.push({ path: `${dir}/sub/deep/g.txt`, type: "file", size: 1 });
      }
    }

    const tree = buildTree(entries);
    const allFiles = entries.map((entry) => entry.path);
    const selected = new Set(allFiles.filter(() => random() > 0.4));
    const counts = computeSelectionCounts(tree, selected);

    const visit = (node) => {
      const legacy = selectionState(node, selected);
      const fast = selectionState(node, selected, counts);
      assert.equal(
        fast,
        legacy,
        `节点 ${node.path} 的选中状态应与旧实现一致`,
      );
      for (const child of node.children || []) {
        visit(child);
      }
    };
    for (const node of tree) {
      visit(node);
    }
  }
});

test("selectionState without counts keeps the legacy behaviour", () => {
  const entries = [
    { path: "a/1.txt", type: "file", size: 1 },
    { path: "a/2.txt", type: "file", size: 1 },
  ];
  const tree = buildTree(entries);
  const a = tree[0];

  assert.equal(selectionState(a, new Set()), "unchecked");
  assert.equal(selectionState(a, new Set(["a/1.txt"])), "mixed");
  assert.equal(selectionState(a, new Set(["a/1.txt", "a/2.txt"])), "checked");
});

test("renderBatches calls onComplete exactly once after the final batch", () => {
  const rendered = [];
  let completed = 0;
  renderBatches([1, 2, 3, 4, 5], {
    batchSize: 2,
    scheduleFrame(callback) {
      callback();
    },
    isCurrent() {
      return true;
    },
    renderBatch(items) {
      rendered.push(...items);
    },
    onComplete() {
      completed += 1;
    },
  });

  assert.deepEqual(rendered, [1, 2, 3, 4, 5]);
  assert.equal(completed, 1);
});

test("computeDirectoryStats aggregates file count and total size", () => {
  const entries = [
    { path: "a/one.bin", type: "file", size: 100 },
    { path: "a/two.bin", type: "file", size: 250 },
    { path: "a/sub/three.bin", type: "file", size: 50 },
  ];
  const tree = buildTree(entries);
  const stats = computeDirectoryStats(tree);
  const root = tree[0];
  const sub = root.children.find((node) => node.path === "a/sub");

  assert.deepEqual(stats.get(root), { fileCount: 3, totalSize: 400 });
  assert.deepEqual(stats.get(sub), { fileCount: 1, totalSize: 50 });
});

test("sortTree sorts directories by recursive size and files by size while keeping directories first", () => {
  const entries = [
    { path: "small-dir/a.txt", type: "file", size: 10, modified: "2026-01-02 10:00:00" },
    { path: "big-dir/sub/movie.mkv", type: "file", size: 9000, modified: "2026-03-01 08:00:00" },
    { path: "big-dir/note.txt", type: "file", size: 50, modified: "2026-02-01 08:00:00" },
    { path: "tiny.jpg", type: "file", size: 100, modified: "2026-01-01 00:00:00" },
    { path: "huge.mp4", type: "file", size: 5000, modified: "2026-05-01 00:00:00" },
    { path: "mid.bin", type: "file", size: 500, modified: "" },
  ];
  const tree = buildTree(entries);
  const directoryStats = computeDirectoryStats(tree);

  assert.equal(defaultSortDirection("size"), "desc");
  assert.equal(defaultSortDirection("modified"), "desc");
  assert.equal(defaultSortDirection("name"), "asc");
  assert.equal(defaultSortDirection("type"), "asc");

  // 按大小降序：大文件夹在前，根目录大文件在前，目录内大项也在前
  sortTree(tree, { key: "size", direction: "desc", directoryStats });
  assert.deepEqual(
    tree.map((node) => node.name),
    ["big-dir", "small-dir", "huge.mp4", "mid.bin", "tiny.jpg"],
  );
  assert.deepEqual(
    tree[0].children.map((node) => node.name),
    ["sub", "note.txt"],
  );

  // 按大小升序：文件夹依然排在文件前，各自按大小升序
  sortTree(tree, { key: "size", direction: "asc", directoryStats });
  assert.deepEqual(
    tree.map((node) => node.name),
    ["small-dir", "big-dir", "tiny.jpg", "mid.bin", "huge.mp4"],
  );

  // 按修改时间降序：最新在前，缺失时间排最后
  sortTree(tree, { key: "modified", direction: "desc", directoryStats });
  assert.deepEqual(
    tree.filter((node) => node.type === "file").map((node) => node.name),
    ["huge.mp4", "tiny.jpg", "mid.bin"],
  );

  // 按类型升序：BIN < JPEG < MP4
  sortTree(tree, { key: "type", direction: "asc", directoryStats });
  assert.deepEqual(
    tree.filter((node) => node.type === "file").map((node) => node.name),
    ["mid.bin", "tiny.jpg", "huge.mp4"],
  );

  // 按名称降序还原自然序倒序
  sortTree(tree, { key: "name", direction: "desc", directoryStats });
  assert.deepEqual(
    tree.map((node) => node.name),
    ["small-dir", "big-dir", "tiny.jpg", "mid.bin", "huge.mp4"],
  );
});

test("sortEntries sorts flat search results without mutating the source list", () => {
  const matches = [
    { path: "a/part2.mp4", name: "part2.mp4", type: "file", size: 200, modified: "2026-01-01" },
    { path: "b/part10.mp4", name: "part10.mp4", type: "file", size: 800, modified: "2026-04-01" },
    { path: "c/part1.mp4", name: "part1.mp4", type: "file", size: 500, modified: "2026-02-01" },
  ];
  const bySizeDesc = sortEntries(matches, { key: "size", direction: "desc" });
  assert.deepEqual(
    bySizeDesc.map((entry) => entry.name),
    ["part10.mp4", "part1.mp4", "part2.mp4"],
  );
  // 原数组不被原地修改
  assert.equal(matches[0].name, "part2.mp4");

  const byNameAsc = sortEntries(matches, { key: "name", direction: "asc" });
  assert.deepEqual(
    byNameAsc.map((entry) => entry.name),
    ["part1.mp4", "part2.mp4", "part10.mp4"],
  );
});

