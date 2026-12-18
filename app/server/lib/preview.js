"use strict";

const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { LIMITS } = require("./constants");

// 上限来自 constants.js，不要在这里再写一份字面量 —— 原先两边各写一遍
// 100000 / 64MiB，改一处不会同步另一处。
const DEFAULT_MAX_ENTRIES = LIMITS.MAX_PREVIEW_ENTRIES;
const DEFAULT_MAX_BYTES = LIMITS.MAX_PREVIEW_OUTPUT_BYTES;

class PreviewLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = "PreviewLimitError";
    this.code = "PREVIEW_LIMIT";
  }
}

function normalizeEntryPath(value) {
  const raw = String(value || "");
  if (!raw || /[\0\r\n]/.test(raw)) {
    throw new Error("压缩包包含格式不安全的文件名");
  }

  const normalized = raw.replace(/\\/g, "/");
  if (
    normalized.startsWith("/")
    || /^[A-Za-z]:/.test(normalized)
    || normalized.split("/").includes("..")
  ) {
    throw new Error(`压缩包包含不安全路径：${raw}`);
  }

  return normalized.replace(/^\.\//, "");
}

function parseRecord(lines) {
  const record = {};
  for (const line of lines) {
    const separator = line.indexOf(" = ");
    if (separator < 0) {
      continue;
    }
    const key = line.slice(0, separator);
    const value = line.slice(separator + 3);
    record[key] = value;
  }
  return record;
}

function toNumber(value) {
  const result = Number(value || 0);
  return Number.isFinite(result) ? result : 0;
}

function normalizeTechnicalFormat(value) {
  const format = String(value || "").trim().toLowerCase();
  return format && format !== "split" ? format : null;
}

function extractHeaderSection(text) {
  const raw = String(text ?? "");
  const separator = /^----------\r?$/m.exec(raw);
  return separator ? raw.slice(0, separator.index) : raw;
}

function detectTechnicalListFormat(text) {
  const header = extractHeaderSection(text);
  const formats = header.split(/\r?\n/)
    .map((line) => line.match(/^Type = (.+)$/)?.[1])
    .map(normalizeTechnicalFormat)
    .filter(Boolean);
  return formats.at(-1) || null;
}

// 读取 `7z l -slt` 输出里 `----------` **之前**那段「压缩包属性」，取出格式、
// 是否固实压缩、固实块数。
//
// 为什么关心固实：固实（solid）压缩把包内所有文件当成一条连续的流来压，
// 想单独取出其中任何一个文件，都必须从流的开头一路解压到目标位置。于是
// 「预览一个几 KB 的 txt」的真实代价是**整个压缩包的大小** —— 1GB+ 的固实包
// 会让一个核跑满很久，而用户完全看不出原因。
//
// 好消息是这份信息**零额外开销**：属性段本来就在列表那一次 `7z l -slt` 的
// 输出里（detectTechnicalListFormat 已经在读同一段找 Type），不用再跑一次 7z。
//
// 多层的包（如 .tar.gz）可能出现多个属性段，这里与 detectTechnicalListFormat
// 保持一致：取**最后一个**。固实预警是提示性的，宁可保守也不误报。
function detectTechnicalListProperties(text) {
  const header = extractHeaderSection(text);
  let format = null;
  let solid = false;
  let blocks = 0;
  for (const line of header.split(/\r?\n/)) {
    const typeMatch = line.match(/^Type = (.+)$/);
    if (typeMatch) {
      format = normalizeTechnicalFormat(typeMatch[1]) || format;
      continue;
    }
    // 7-Zip 用 "Solid = +" 表示固实；"Solid = -" 或字段缺失都算非固实。
    const solidMatch = line.match(/^Solid = (.+)$/);
    if (solidMatch) {
      solid = solidMatch[1].trim() === "+";
      continue;
    }
    const blocksMatch = line.match(/^Blocks = (\d+)$/);
    if (blocksMatch) {
      blocks = Number(blocksMatch[1]);
    }
  }
  return { format, solid, blocks };
}

// 从 `7z l -slt` 的归档头部（`----------` 之前）提取压缩包注释：
//   1) 多行注释在 7-Zip 中格式为 `Comment =\n{\n...\n}`（或 `Comment = {\n...\n}`）；
//   2) 单行或非花括号注释取到下一个技术属性行 `Key = Value` 或头部末尾为止。
// 只在头部截取，避免把包内成员文件的条目级 Comment 或含 Comment 字样的文件名误当包注释。
function extractTechnicalListComment(text) {
  const header = extractHeaderSection(text);
  if (!header) {
    return "";
  }
  const braced = header.match(
    /^Comment\s*=(?:[ \t]*\r?\n|[ \t]*)\{\r?\n([\s\S]*?)\r?\n\}[ \t]*(?=\r?\n|$)/m,
  );
  if (braced) {
    return braced[1].replace(/\r\n/g, "\n");
  }
  const inline = header.match(
    /^Comment\s*=[ \t]*([\s\S]*?)(?=\r?\n[A-Z][A-Za-z0-9 ]* = |\r?\n----------|$)/m,
  );
  return inline ? inline[1].replace(/\r\n/g, "\n").trim() : "";
}

function parseTechnicalList(text, options = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const raw = String(text ?? "");
  const byteLength = Buffer.byteLength(raw, "utf8");

  if (byteLength > maxBytes) {
    throw new PreviewLimitError("压缩包预览输出超过大小限制");
  }

  const summary = {
    fileCount: 0,
    directoryCount: 0,
    totalSize: 0,
    encrypted: false,
  };
  const entries = [];
  let recordLines = [];
  let foundSeparator = false;
  let entryCount = 0;

  const commitRecord = () => {
    if (!recordLines.length) {
      return;
    }
    const record = parseRecord(recordLines);
    recordLines = [];
    if (record.Path) {
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw new PreviewLimitError("压缩包文件数量超过预览限制");
      }
      const entry = buildEntry(record);
      entries.push(entry);
      updateSummary(summary, entry);
    }
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!foundSeparator) {
      if (line.trim() === "----------") {
        foundSeparator = true;
      }
      return;
    }
    if (line === "") {
      commitRecord();
      return;
    }
    recordLines.push(line);
  };

  let cursor = 0;
  while (cursor <= raw.length) {
    const nextNewline = raw.indexOf("\n", cursor);
    if (nextNewline < 0) {
      processLine(raw.slice(cursor));
      break;
    }
    processLine(raw.slice(cursor, nextNewline));
    cursor = nextNewline + 1;
  }

  if (foundSeparator) {
    commitRecord();
  }

  return { entries, summary };
}

function buildEntry(record) {
  const entryPath = normalizeEntryPath(record.Path);
  const slashIndex = entryPath.lastIndexOf("/");
  const attributes = String(record.Attributes || "");
  const isDirectory = record.Folder === "+"
    || /^D(?:\s|$)/i.test(attributes);
  return {
    path: entryPath,
    name: path.posix.basename(entryPath),
    parentPath: slashIndex >= 0 ? entryPath.slice(0, slashIndex) : "",
    type: isDirectory ? "directory" : "file",
    size: toNumber(record.Size),
    packedSize: toNumber(record["Packed Size"]),
    modified: record.Modified || "",
    encrypted: record.Encrypted === "+",
    method: record.Method || "",
    attributes: attributes || "",
  };
}

function updateSummary(summary, entry) {
  if (entry.type === "directory") {
    summary.directoryCount += 1;
  } else {
    summary.fileCount += 1;
    summary.totalSize += entry.size;
  }
  summary.encrypted ||= entry.encrypted;
}

function createTechnicalListValidator(options = {}) {
  const maxLineBytes = options.maxLineBytes || 1024 * 1024;
  const maxRecordLines = options.maxRecordLines || 256;
  const maxRecordBytes = options.maxRecordBytes || 2 * 1024 * 1024;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let record = [];
  let afterSeparator = false;
  let entryCount = 0;
  let format = null;
  let recordBytes = 0;

  const flushRecord = () => {
    if (!record.length) {
      return;
    }
    const parsed = parseRecord(record);
    record = [];
    recordBytes = 0;
    if (parsed.Path) {
      normalizeEntryPath(parsed.Path);
      entryCount += 1;
    }
  };

  const processLine = (value) => {
    const line = value.endsWith("\r") ? value.slice(0, -1) : value;
    if (!afterSeparator) {
      const type = line.match(/^Type = (.+)$/)?.[1];
      format = normalizeTechnicalFormat(type) || format;
      afterSeparator = line.trim() === "----------";
      return;
    }
    if (line === "") {
      flushRecord();
      return;
    }
    recordBytes += Buffer.byteLength(line, "utf8");
    if (
      record.length + 1 > maxRecordLines
      || recordBytes > maxRecordBytes
    ) {
      throw new Error("压缩包技术记录超过格式限制");
    }
    record.push(line);
  };

  const processPendingLines = () => {
    let newlineIndex;
    while ((newlineIndex = pending.indexOf("\n")) >= 0) {
      processLine(pending.slice(0, newlineIndex));
      pending = pending.slice(newlineIndex + 1);
    }
    if (Buffer.byteLength(pending, "utf8") > maxLineBytes) {
      throw new Error("压缩包包含超长或格式异常的文件名");
    }
  };

  return {
    write(chunk) {
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk), "utf8");
      pending += decoder.write(buffer);
      processPendingLines();
    },
    end(chunk) {
      if (chunk != null) {
        this.write(chunk);
      }
      pending += decoder.end();
      processPendingLines();
      if (pending) {
        processLine(pending);
        pending = "";
      }
      flushRecord();
      return { entryCount, format };
    },
  };
}

module.exports = {
  createTechnicalListValidator,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_ENTRIES,
  detectTechnicalListFormat,
  detectTechnicalListProperties,
  extractTechnicalListComment,
  PreviewLimitError,
  normalizeEntryPath,
  parseTechnicalList,
};
