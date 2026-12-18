"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { classifyArchive } = require("../app/server/lib/archive");

const configPath = path.join(__dirname, "..", "app", "ui", "config");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const fileTypes = config[".url"]["CHzip.Application"].fileTypes;
const fileTypeSet = new Set(fileTypes);

function expectedSequence(start, end, prefix, width) {
  return Array.from(
    { length: end - start + 1 },
    (_, index) => `${prefix}${String(start + index).padStart(width, "0")}`,
  );
}

test("common numeric split volumes have a bounded right-click entry list", () => {
  const expected = expectedSequence(1, 10, "", 3);
  assert.deepEqual(
    fileTypes.filter((type) => /^\d{3}$/.test(type)),
    expected,
  );
  assert.ok(fileTypes.length <= 100, "fnOS 安装不能承受上千项右键类型");
  for (const extension of expected) {
    assert.equal(classifyArchive(`/vol1/share/BEN.7z.${extension}`)?.kind, "split");
  }
  assert.equal(classifyArchive("/vol1/share/BEN.7z.011")?.kind, "split");
});

test("ZIP and old RAR split series have entry points and full parser support", () => {
  assert.equal(fileTypeSet.has("z01"), true);
  assert.equal(fileTypeSet.has("r00"), true);
  for (const extension of ["z01", "z99", "r00", "r99"]) {
    assert.ok(classifyArchive(`/vol1/share/archive.${extension}`), extension);
  }
});

test("right-click file types are unique and omit unsupported numeric suffix 000", () => {
  assert.equal(fileTypes.length, fileTypeSet.size);
  assert.equal(fileTypeSet.has("000"), false);
  assert.equal(fileTypeSet.has("999"), false);
  assert.equal(fileTypeSet.has("z99"), false);
  assert.equal(fileTypeSet.has("r99"), false);
  assert.equal(classifyArchive("/vol1/share/archive.000"), null);
});
