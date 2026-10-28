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

test("every numeric split volume from .001 through .999 has a right-click entry", () => {
  const expected = expectedSequence(1, 999, "", 3);
  assert.deepEqual(
    fileTypes.filter((type) => /^\d{3}$/.test(type)),
    expected,
  );
  for (const extension of expected) {
    assert.equal(classifyArchive(`/vol1/share/BEN.7z.${extension}`)?.kind, "split");
  }
});

test("ZIP and old RAR split volumes expose the same suffixes accepted by the parser", () => {
  const zipParts = expectedSequence(1, 99, "z", 2);
  const rarParts = expectedSequence(0, 99, "r", 2);
  for (const extension of [...zipParts, ...rarParts]) {
    assert.equal(fileTypeSet.has(extension), true, extension);
    assert.ok(classifyArchive(`/vol1/share/archive.${extension}`), extension);
  }
});

test("right-click file types are unique and omit unsupported numeric suffix 000", () => {
  assert.equal(fileTypes.length, fileTypeSet.size);
  assert.equal(fileTypeSet.has("000"), false);
  assert.equal(classifyArchive("/vol1/share/archive.000"), null);
});
