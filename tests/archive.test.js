"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  MAX_MISSING_ENUM,
  MAX_VOLUME_NUMBER,
  classifyArchive,
  collectVolumeNames,
  detectArchiveFormatByHeader,
  missingRange,
  stripKnownExtension,
} = require("../app/server/lib/archive");
const { inspectArchive } = require("../app/server/lib/archive-service");
const { buildListArgs } = require("../app/server/lib/sevenzip");

test("classifyArchive recognizes single formats", () => {
  assert.equal(classifyArchive("/data/file.zip").format, "zip");
  assert.equal(classifyArchive("/data/file.zip").kind, "single");
  assert.equal(classifyArchive("/data/file.7z").format, "7z");
  assert.equal(classifyArchive("/data/file.tar.gz").format, "gzip");
  assert.equal(classifyArchive("/data/file.tar.gz").innerFormat, "tar");
});

test("classifyArchive recognizes split .001 volumes", () => {
  const result = classifyArchive("/data/file.7z.002");
  assert.equal(result.kind, "split");
  assert.equal(result.format, "7z");
  assert.equal(result.partNumber, 2);
  assert.equal(result.firstVolumeName, "file.7z.001");
});

test("classifyArchive recognizes RAR part volumes", () => {
  const result = classifyArchive("/data/file.part3.rar");
  assert.equal(result.kind, "rar-parts");
  assert.equal(result.format, "rar");
  assert.equal(result.partNumber, 3);
  assert.equal(result.firstVolumeName, "file.part1.rar");
});

test("classifyArchive recognizes zip .z01 volumes", () => {
  const result = classifyArchive("/data/file.z02");
  assert.equal(result.kind, "zip-z");
  assert.equal(result.format, "zip");
  assert.equal(result.partNumber, 2);
  assert.equal(result.firstVolumeName, "file.zip");
});

test("classifyArchive recognizes old RAR .r00 volumes", () => {
  const result = classifyArchive("/data/file.r00");
  assert.equal(result.kind, "rar-old");
  assert.equal(result.format, "rar");
  assert.equal(result.partNumber, 2);
  assert.equal(result.firstVolumeName, "file.rar");
});

test("classifyArchive rejects invalid files", () => {
  assert.equal(classifyArchive("/data/file.txt"), null);
  assert.equal(classifyArchive("/data/file"), null);
  assert.equal(classifyArchive("/data/file.7z.000"), null);
});

test("classifyArchive handles additional single formats", () => {
  assert.equal(classifyArchive("/data/file.iso").format, "iso");
  assert.equal(classifyArchive("/data/file.cab").format, "cab");
  assert.equal(classifyArchive("/data/file.arj").format, "arj");
  assert.equal(classifyArchive("/data/file.lzh").format, "lzh");
  assert.equal(classifyArchive("/data/file.lha").format, "lzh");
  assert.equal(classifyArchive("/data/comic.cbz").format, "zip");
  assert.equal(classifyArchive("/data/comic.cbr").format, "rar");
  assert.equal(classifyArchive("/data/book.epub").format, "zip");
  assert.equal(classifyArchive("/data/win.wim").format, "wim");
  assert.equal(classifyArchive("/data/win.swm").format, "wim");
  assert.equal(classifyArchive("/data/mac.dmg").format, "dmg");
});

test("classifyArchive recognizes extended container formats", () => {
  const expectations = {
    "/data/pkg.xar": "xar",
    "/data/root.cpio": "cpio",
    "/data/app.deb": "ar",
    "/data/app.rpm": "rpm",
    "/data/app.msi": "msi",
    "/data/help.chm": "chm",
    "/data/legacy.z": "z",
    "/data/data.lzma": "lzma",
    "/data/image.squashfs": "squashfs",
    "/data/disk.qcow2": "qcow2",
    "/data/disk.vhd": "vhd",
    "/data/disk.vhdx": "vhdx",
    "/data/disk.vdi": "vdi",
    "/data/disk.vmdk": "vmdk",
    "/data/fs.hfs": "hfs",
    "/data/fs.apfs": "apfs",
    "/data/fs.ext": "ext",
    "/data/fs.fat": "fat",
    "/data/disk.gpt": "gpt",
    "/data/disk.mbr": "mbr",
    "/data/fs.ntfs": "ntfs",
    "/data/disk.udf": "udf",
    "/data/root.cramfs": "cramfs",
  };
  for (const [filePath, format] of Object.entries(expectations)) {
    assert.equal(classifyArchive(filePath)?.format, format, filePath);
    assert.equal(
      classifyArchive(filePath)?.type,
      null,
      `${format} 不强制 -t，交给 7-Zip 自动识别`,
    );
  }
});

test("detectArchiveFormatByHeader recognizes strong archive signatures", () => {
  assert.equal(
    detectArchiveFormatByHeader(Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"))?.format,
    "rar",
  );
  assert.equal(
    detectArchiveFormatByHeader(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))?.format,
    "7z",
  );
  assert.equal(
    detectArchiveFormatByHeader(Buffer.from("MSWIM\0\0\0", "latin1"))?.format,
    "wim",
  );
  assert.equal(
    detectArchiveFormatByHeader(Buffer.from([0x50, 0x4b, 0x03, 0x04]))?.format,
    "zip",
  );
});

test("detectArchiveFormatByHeader recognizes extended strong signatures", () => {
  const expectations = [
    [Buffer.from("xar!", "latin1"), "xar"],
    [Buffer.from("070701"), "cpio"],
    [Buffer.from("!<arch>\n", "latin1"), "ar"],
    [Buffer.from([0xed, 0xab, 0xee, 0xdb]), "rpm"],
    [Buffer.from("hsqs", "latin1"), "squashfs"],
    [Buffer.from([0x28, 0xcd, 0x3d, 0x45]), "cramfs"],
    [Buffer.from([0x51, 0x46, 0x49, 0xfb]), "qcow2"],
    [Buffer.from("vhdxfile", "latin1"), "vhdx"],
    [Buffer.from("KDMV", "latin1"), "vmdk"],
    [Buffer.from("<<< Oracle", "latin1"), "vdi"],
    [Buffer.from([0x1f, 0x9d]), "z"],
  ];
  for (const [header, format] of expectations) {
    assert.equal(detectArchiveFormatByHeader(header)?.format, format);
  }
});

test("detectArchiveFormatByHeader recognizes offset and tail signatures", () => {
  const head = Buffer.alloc(64 * 1024);
  head.write("CD001", 0x8001, "ascii");
  assert.equal(detectArchiveFormatByHeader({ head }).format, "iso");

  head.fill(0);
  head.write("BEA01", 0x8001, "ascii");
  assert.equal(detectArchiveFormatByHeader({ head }).format, "udf");

  head.fill(0);
  head.write("EFI PART", 512, "ascii");
  assert.equal(detectArchiveFormatByHeader({ head }).format, "gpt");

  assert.equal(
    detectArchiveFormatByHeader({
      head: Buffer.alloc(0),
      tail: Buffer.from("koly", "latin1"),
    }).format,
    "dmg",
  );
  assert.equal(
    detectArchiveFormatByHeader({
      head: Buffer.alloc(0),
      tail: Buffer.from("conectix", "latin1"),
    }).format,
    "vhd",
  );
});

test("extended signatures do not force 7-Zip type arguments", () => {
  for (const format of [
    "xar", "cpio", "ar", "rpm", "msi", "chm", "z", "lzma",
    "squashfs", "qcow2", "vhd", "vhdx", "vdi", "vmdk", "hfs",
    "apfs", "ext", "fat", "gpt", "mbr", "ntfs", "udf", "cramfs",
  ]) {
    const args = buildListArgs(
      { format, type: format },
      { archivePath: `/data/file.${format}` },
    );
    assert.equal(
      args.some((arg) => arg.startsWith("-t")),
      false,
      `${format} 应交给 7-Zip 自动识别`,
    );
  }
});

test("collectVolumeNames finds split volumes", () => {
  const selection = classifyArchive("/data/file.7z.001");
  const directoryNames = ["file.7z.001", "file.7z.002", "file.7z.003"];
  const result = collectVolumeNames(selection, directoryNames);
  assert.deepEqual(result.names, ["file.7z.001", "file.7z.002", "file.7z.003"]);
  assert.deepEqual(result.missingParts, []);
});

test("collectVolumeNames detects missing volumes", () => {
  const selection = classifyArchive("/data/file.7z.001");
  const directoryNames = ["file.7z.001", "file.7z.003"];
  const result = collectVolumeNames(selection, directoryNames);
  assert.deepEqual(result.missingParts, [2]);
});

test("stripKnownExtension removes known extensions", () => {
  assert.equal(stripKnownExtension("file.tar.gz"), "file");
  assert.equal(stripKnownExtension("file.7z"), "file");
  assert.equal(stripKnownExtension("file.zip"), "file");
  assert.equal(stripKnownExtension("file.unknown"), "file.unknown");
});

// ---------------------------------------------------------------- A2：上界

// 分卷号直接来自目录名里的数字。没有上界时，一个合法备份名
// （backup.20260915）会被当成 2000 万号分卷，missingRange 逐号枚举
// 就会分配 2000 万个元素的数组，而结果还会 join 进 warnings 返回。
test("A2 classifyArchive rejects an out-of-range part number", () => {
  assert.equal(classifyArchive("/data/file.7z.999999999"), null);
  assert.equal(classifyArchive("/data/file.part9999999.rar"), null);
  assert.equal(classifyArchive("/data/file.z999999999"), null);
  assert.equal(classifyArchive("/data/backup.20260915"), null);
});

test("A2 classifyArchive still accepts realistic part numbers", () => {
  assert.equal(classifyArchive("/data/file.7z.001").partNumber, 1);
  assert.equal(classifyArchive("/data/file.7z.0001").partNumber, 1);
  assert.equal(
    classifyArchive(`/data/file.7z.${MAX_VOLUME_NUMBER}`).partNumber,
    MAX_VOLUME_NUMBER,
  );
  assert.equal(classifyArchive("/data/file.r00").partNumber, 2);
});

test("A2 missingRange returns the full list when it is small", () => {
  const result = missingRange([1, 3], 1, 3);
  assert.deepEqual(result.values, [2]);
  assert.equal(result.total, 1);
  assert.equal(result.truncated, false);
});

test("A2 missingRange caps the loop at MAX_VOLUME_NUMBER", () => {
  const result = missingRange([1], 1, 999999999);
  assert.equal(result.total, MAX_VOLUME_NUMBER - 1);
  assert.equal(result.values.length, MAX_MISSING_ENUM);
  assert.equal(result.values[0], 2);
  assert.equal(result.values.at(-1), MAX_MISSING_ENUM + 1);
  assert.equal(result.truncated, true);
});

test("A2 collectVolumeNames ignores out-of-range filenames in the same stem", () => {
  const selection = classifyArchive("/data/file.7z.001");
  const directoryNames = ["file.7z.001", "file.7z.999999999"];
  const result = collectVolumeNames(selection, directoryNames);

  assert.deepEqual(result.names, ["file.7z.001"]);
  assert.deepEqual(result.missingParts, []);
  assert.equal(result.missingTotal, 0);
  assert.equal(result.missingTruncated, false);
});

test("collectVolumeNames ignores unrelated out-of-range numeric files", () => {
  const selection = classifyArchive("/data/file.7z.001");
  const result = collectVolumeNames(selection, [
    "file.7z.001",
    "file.7z.002",
    "file.7z.999999999",
  ]);

  assert.deepEqual(result.names, ["file.7z.001", "file.7z.002"]);
  assert.deepEqual(result.missingParts, []);
  assert.equal(result.missingTotal, 0);
});

test("collectVolumeNames rejects duplicate part numbers across representations", () => {
  const selection = classifyArchive("/data/file.7z.001");
  assert.throws(
    () => collectVolumeNames(selection, ["file.7z.001", "file.7z.01"]),
    (error) => error.code === "VOLUME_CONFLICT" && /重复的分卷序号/.test(error.message),
  );
});

test("collectVolumeNames rejects mixed part-number widths", () => {
  const selection = classifyArchive("/data/file.7z.001");
  assert.throws(
    () => collectVolumeNames(selection, ["file.7z.001", "file.7z.0002"]),
    (error) => error.code === "VOLUME_CONFLICT" && /位数不一致/.test(error.message),
  );
});

test("collectVolumeNames accepts wider but internally consistent series", () => {
  const selection = classifyArchive("/data/file.7z.0001");
  const result = collectVolumeNames(selection, ["file.7z.0001", "file.7z.0002"]);

  assert.deepEqual(result.names, ["file.7z.0001", "file.7z.0002"]);
  assert.deepEqual(result.missingParts, []);
});

test("A2 collectVolumeNames keeps missingParts a plain number array", () => {
  const selection = classifyArchive("/data/file.7z.001");
  const result = collectVolumeNames(selection, ["file.7z.001", "file.7z.003"]);
  assert.deepEqual(result.missingParts, [2]);
  assert.equal(result.missingTotal, 1);
  assert.equal(result.missingTruncated, false);
});

// -------------------------------------------------- A2：真实 fs 上的文案

function makeArchiveDir(names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chzip-archive-"));
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), "");
  }
  return dir;
}

const SEVEN_ZIP_STUB = { path: "/nonexistent/7zzs", source: "bundled" };

test("A2 inspectArchive reports the plain missing-volume wording", () => {
  const dir = makeArchiveDir(["file.7z.001", "file.7z.003"]);
  const archive = inspectArchive(path.join(dir, "file.7z.001"), {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.partCount, 2);
  assert.deepEqual(archive.missingParts, [2]);
  assert.deepEqual(archive.warnings, ["检测到分卷缺失：2"]);
});

test("A2 inspectArchive ignores a huge numeric filename without a missing-volume false alarm", () => {
  const dir = makeArchiveDir(["file.7z.001", "file.7z.999999999"]);
  const archive = inspectArchive(path.join(dir, "file.7z.001"), {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.missingDetails, null);
  assert.equal(archive.partCount, 1);
  assert.equal(archive.missingTotal, 0);
});

test("A2 inspectArchive rejects a backup name that only looks like a split volume", () => {
  const dir = makeArchiveDir(["backup.20260915"]);
  assert.throws(
    () => inspectArchive(path.join(dir, "backup.20260915"), {
      sevenZip: SEVEN_ZIP_STUB,
    }),
    /当前文件类型不支持/,
  );
});

test("inspectArchive resolves the first volume with its real case", (t) => {
  const names = ["ARCHIVE.PART1.RAR", "ARCHIVE.PART2.RAR"];
  const dir = makeArchiveDir(names);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exactNames = new Set(names);
  const inspectSource = (filePath) => {
    const name = path.basename(filePath);
    if (!exactNames.has(name)) {
      const error = new Error("not found");
      error.code = "SOURCE_NOT_FOUND";
      throw error;
    }
    return {
      path: path.join(dir, name),
      stat: fs.statSync(path.join(dir, name)),
    };
  };

  const archive = inspectArchive(path.join(dir, "ARCHIVE.PART2.RAR"), {
    sevenZip: SEVEN_ZIP_STUB,
    inspectSource,
  });

  assert.equal(archive.filePath, path.join(dir, "ARCHIVE.PART1.RAR"));
  assert.deepEqual(archive.parts.map((part) => part.name), names);
});

test("inspectArchive opens a later numeric volume through the first volume", (t) => {
  const names = ["BEN.7z.001", "BEN.7z.002", "BEN.7z.003"];
  const dir = makeArchiveDir(names);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = inspectArchive(path.join(dir, "BEN.7z.002"), {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.selectedFileName, "BEN.7z.002");
  assert.equal(archive.fileName, "BEN.7z.001");
  assert.equal(archive.partCount, 3);
  assert.deepEqual(archive.parts.map((part) => part.name), names);
});

test("inspectArchive reports a missing numeric first volume without an access error", (t) => {
  const dir = makeArchiveDir(["BEN.7z.002", "BEN.7z.003"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = inspectArchive(path.join(dir, "BEN.7z.002"), {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.missingDetails.missingFirstVolume, true);
  assert.equal(archive.missingDetails.firstVolumeName, "BEN.7z.001");
  assert.deepEqual(archive.missingDetails.missingParts, [1]);
  assert.equal(archive.partCount, 0);
  assert.match(archive.warnings[0], /BEN\.7z\.001/);
});

test("inspectArchive preserves split format regardless of a later volume header", (t) => {
  const names = ["BEN.7z.001", "BEN.7z.002", "BEN.7z.003"];
  const dir = makeArchiveDir(names);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "BEN.7z.002"), "Rar!\x1a\x07\x01\x00");
  const archive = inspectArchive(path.join(dir, "BEN.7z.002"), {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.selection.format, "7z");
  assert.equal(archive.formatMismatch, null);
  assert.equal(archive.fileName, "BEN.7z.001");
});

test("inspectArchive reports a missing zip main volume instead of throwing", (t) => {
  const dir = makeArchiveDir(["ARCHIVE.Z01", "ARCHIVE.Z02"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const archive = inspectArchive(path.join(dir, "ARCHIVE.Z01"), {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.missingDetails.missingFirstVolume, true);
  assert.equal(archive.missingTotal, 1);
  assert.match(archive.warnings[0], /ARCHIVE\.zip/);
});

test("inspectArchive corrects a RAR5 file mislabeled as WIM", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chzip-sniff-"));
  const filePath = path.join(dir, "ukwsxc.wim");
  fs.writeFileSync(
    filePath,
    Buffer.concat([
      Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"),
      Buffer.from("test archive body"),
    ]),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const archive = inspectArchive(filePath, {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.selection.format, "rar");
  assert.equal(archive.selection.type, "rar");
  assert.equal(archive.selection.outputStem, "ukwsxc");
  assert.deepEqual(archive.formatMismatch, {
    declaredFormat: "wim",
    detectedFormat: "rar",
  });
  assert.match(archive.warnings[0], /已按 RAR 识别/);
  const args = buildListArgs(archive.selection, {
    archivePath: filePath,
    codePage: "auto",
  });
  assert.equal(args.includes("-twim"), false);
});

test("inspectArchive detects a supported archive with an unknown extension", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chzip-sniff-unknown-"));
  const filePath = path.join(dir, "payload.bin");
  fs.writeFileSync(
    filePath,
    Buffer.concat([
      Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"),
      Buffer.from("test archive body"),
    ]),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const archive = inspectArchive(filePath, {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.selection.format, "rar");
  assert.equal(archive.selection.outputStem, "payload");
  assert.equal(archive.formatMismatch, null);
});

test("inspectArchive explains an unknown extension with a strong extended signature", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chzip-sniff-xar-"));
  const filePath = path.join(dir, "payload.bin");
  fs.writeFileSync(
    filePath,
    Buffer.concat([
      Buffer.from("xar!", "latin1"),
      Buffer.from("extended archive body"),
    ]),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const archive = inspectArchive(filePath, {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.selection.format, "xar");
  assert.equal(archive.selection.type, null);
  assert.equal(archive.formatMismatch, null);
  assert.equal(archive.warnings.length, 0);
});

test("inspectArchive corrects a mismatched extended extension without rewriting the source", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chzip-sniff-rpm-"));
  const filePath = path.join(dir, "package.zip");
  const before = Buffer.concat([
    Buffer.from([0xed, 0xab, 0xee, 0xdb]),
    Buffer.from("rpm body"),
  ]);
  fs.writeFileSync(filePath, before);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const archive = inspectArchive(filePath, {
    sevenZip: SEVEN_ZIP_STUB,
  });

  assert.equal(archive.selection.format, "rpm");
  assert.equal(archive.selection.type, null);
  assert.deepEqual(archive.formatMismatch, {
    declaredFormat: "zip",
    detectedFormat: "rpm",
  });
  assert.match(archive.warnings[0], /已按 RPM 识别/);
  const args = buildListArgs(archive.selection, {
    archivePath: archive.filePath,
    codePage: "auto",
  });
  assert.equal(args.some((arg) => arg.startsWith("-t")), false);
  assert.deepEqual(fs.readFileSync(filePath), before, "解释纠正不得修改源文件");
});
