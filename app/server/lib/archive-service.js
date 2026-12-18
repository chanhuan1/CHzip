"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  classifyArchive,
  collectVolumeNames,
  createDetectedSelection,
  detectArchiveFormatByHeader,
} = require("./archive");
const {
  classifySourceError,
  inspectSourceFile,
} = require("./source-access");

function toClientFile(source, index) {
  return {
    index,
    path: source.path,
    name: path.basename(source.path),
    size: source.stat.size,
    modified: source.stat.mtime.toISOString(),
  };
}

const HEADER_SNIFF_LARGE_BYTES = 64 * 1024;
const TAIL_SNIFF_BYTES = 512;

function readArchiveHeader(filePath, fsModule) {
  let fd = null;
  try {
    fd = fsModule.openSync(filePath, "r");
    const stat = fsModule.fstatSync(fd);
    const headerLength = Math.min(
      stat.size,
      HEADER_SNIFF_LARGE_BYTES,
    );
    const tailLength = Math.min(
      stat.size,
      TAIL_SNIFF_BYTES,
    );
    const header = Buffer.alloc(headerLength);
    const tail = Buffer.alloc(tailLength);
    const headerBytesRead = fsModule.readSync(
      fd,
      header,
      0,
      headerLength,
      0,
    );
    const tailBytesRead = fsModule.readSync(
      fd,
      tail,
      0,
      tailLength,
      Math.max(0, stat.size - tailLength),
    );
    return {
      head: header.subarray(0, headerBytesRead),
      tail: tail.subarray(0, tailBytesRead),
    };
  } catch (error) {
    // 文件头探测是增强能力，不能因为它失败而阻断原有后缀识别流程。
    return {
      head: Buffer.alloc(0),
      tail: Buffer.alloc(0),
    };
  } finally {
    if (fd !== null) {
      try {
        fsModule.closeSync(fd);
      } catch (error) {
        // 关闭失败没有可恢复动作，源文件可读性已由 inspectSourceFile 校验。
      }
    }
  }
}

function formatLabel(format) {
  return format === "bzip2"
    ? "BZ2"
    : String(format || "未知").toUpperCase();
}

function inspectArchive(selectedPath, options = {}) {
  if (!selectedPath || typeof selectedPath !== "string" || !path.isAbsolute(selectedPath)) {
    const error = new Error("压缩包路径必须是绝对路径");
    error.code = "SOURCE_PATH_INVALID";
    throw error;
  }
  const fsModule = options.fsModule || fs;
  // 所有分卷都在同一个目录下（下面的 volumePaths 均由同一个 directory 拼出），
  // 因此祖先目录的 stat/access 校验整趟只需做一次，把结果缓存在这次调用内复用。
  const verifiedComponents = new Map();
  const inspectSource = options.inspectSource
    || ((filePath) => inspectSourceFile(filePath, {
      fsModule,
      verifiedComponents,
    }));
  const selectedSource = inspectSource(selectedPath);
  const selectedRealPath = selectedSource.path;
  let selection = classifyArchive(selectedRealPath);
  if (!selection) {
    const detected = detectArchiveFormatByHeader(
      readArchiveHeader(selectedRealPath, fsModule),
    );
    if (detected) {
      selection = createDetectedSelection(selectedRealPath, detected);
    }
  }
  if (!selection) {
    const error = new Error("当前文件类型不支持");
    error.code = "UNSUPPORTED";
    throw error;
  }

  const directory = path.dirname(selectedRealPath);
  let directoryNames;
  try {
    directoryNames = fsModule.readdirSync(directory);
  } catch (error) {
    throw classifySourceError(error, directory, "parent");
  }
  const directoryNameIndex = new Map(
    directoryNames.map((name) => [name.toLowerCase(), name]),
  );
  const volumeInfo = collectVolumeNames(selection, directoryNames, directoryNameIndex);
  const firstVolumePath = path.join(directory, volumeInfo.firstVolumeName);
  const firstVolumeExists = directoryNameIndex.has(
    String(volumeInfo.firstVolumeName).toLowerCase(),
  );
  const missingFirstVolume = !firstVolumeExists;
  // 非首卷可能只是任意数据块，不能用它的头部推翻同系列的格式。
  if (missingFirstVolume) {
    return missingVolumeResult(
      directory,
      selection,
      volumeInfo,
      selectedRealPath,
      options.sevenZip || null,
    );
  }
  const firstSource = selectedRealPath === firstVolumePath
    ? selectedSource
    : inspectSource(firstVolumePath);
  const archivePath = firstSource?.path || firstVolumePath;
  const detected = detectArchiveFormatByHeader(
    readArchiveHeader(archivePath, fsModule),
  );
  let formatMismatch = null;
  if (detected && detected.format !== selection.format) {
    // 通用数字分卷（如 video.001）没有声明内层后缀，selection.format 为 null，
    // 首卷嗅探出真实容器属于正常补全而非「后缀不符」；且 split 必须保持 .split
    // 伪类型，防止 appendForcedType 下发 -t7z/-tzip 跳过 7-Zip 分卷拼接器。
    if (selection.format) {
      formatMismatch = {
        declaredFormat: selection.format,
        detectedFormat: detected.format,
      };
    }
    const resolvedType = selection.kind === "split"
      ? (detected.type ? `${detected.type}.split` : null)
      : (detected.type || null);
    selection = {
      ...selection,
      format: detected.format,
      type: resolvedType,
      innerFormat: detected.innerFormat || null,
      detectedBy: "header",
    };
  }
  const volumePaths = volumeInfo.names.map((name) => path.join(directory, name));
  const volumeSources = volumePaths.map((filePath) => {
    if (filePath === archivePath) {
      return firstSource;
    }
    if (filePath === selectedRealPath) {
      return selectedSource;
    }
    return inspectSource(filePath);
  });
  const missingParts = volumeInfo.missingParts;
  const missingTotal = volumeInfo.missingTotal;
  const missingLabels = missingParts;
  // F12：分卷缺失引导卡需要的结构化信息。此前 missingTotal/missingTruncated
  // 只折进 warnings 文案，前端拿不到；kind/seriesStem/partWidth 是前端按四种
  // 命名规则（.001/.z01/.partN.rar/.rNN）还原缺失文件名所必需的。
  const missingDetails = missingTotal
    ? {
      missingParts,
      missingTotal,
      missingTruncated: volumeInfo.missingTruncated,
      kind: selection.kind,
      seriesStem: selection.seriesStem || selection.outputStem,
      partWidth: selection.partWidth || 2,
      firstVolumeName: volumeInfo.firstVolumeName || selection.firstVolumeName,
      format: selection.format || "",
      missingFirstVolume: false,
    }
    : null;
  const warnings = [];
  if (formatMismatch) {
    warnings.push(
      `扩展名与实际格式不一致：后缀对应 ${formatLabel(formatMismatch.declaredFormat)}`
      + `，已按 ${formatLabel(formatMismatch.detectedFormat)} 识别`,
    );
  }
  if (missingTotal) {
    // 缺失枚举有上界（见 archive.js 的 MAX_MISSING_ENUM / MAX_VOLUME_NUMBER）：
    // 被截断时改报总数，避免把上百个分卷号整串拼进响应。
    warnings.push(volumeInfo.missingTruncated
      ? `检测到分卷缺失：至少 ${missingTotal} 个（前 ${missingLabels.length} 个：${missingLabels.join(", ")}…）`
      : `检测到分卷缺失：${missingLabels.join(", ")}`);
  }

  return {
    filePath: archivePath,
    fileName: path.basename(archivePath),
    selectedFilePath: selectedRealPath,
    selectedFileName: path.basename(selectedRealPath),
    directory,
    outputStem: selection.outputStem,
    selection,
    partCount: volumePaths.length,
    parts: volumeSources.map(toClientFile),
    // sources 是 inspectSourceFile 的原始返回（含 .stat），供 extract 直接
    // 复用构造源文件指纹，避免对同一批分卷再跑一遍 realpath+stat。
    sources: volumeSources,
    missingParts,
    missingTotal,
    missingTruncated: volumeInfo.missingTruncated,
    missingDetails,
    formatMismatch,
    warnings,
    tool: options.sevenZip || null,
  };
}

function missingVolumeResult(directory, selection, volumeInfo, selectedFilePath, tool) {
  const firstIncludedInRange = selection.kind === "split"
    || selection.kind === "rar-parts";
  const missingParts = firstIncludedInRange
    ? Array.from(new Set([1, ...volumeInfo.missingParts]))
    : volumeInfo.missingParts;
  // split 与 rar-parts 的 missingRange 从 1 起算，volumeInfo.missingTotal
  // 已包含第 1 卷；zip-z / rar-old 的 missingRange 不含 .zip/.rar 主卷，需 +1。
  const missingTotal = firstIncludedInRange
    ? Math.max(1, volumeInfo.missingTotal)
    : volumeInfo.missingTotal + 1;
  const missingDetails = {
    missingParts,
    missingTotal,
    missingTruncated: volumeInfo.missingTruncated,
    kind: selection.kind,
    seriesStem: selection.seriesStem || selection.outputStem,
    partWidth: selection.partWidth || 2,
    firstVolumeName: volumeInfo.firstVolumeName || selection.firstVolumeName,
    format: selection.format || "",
    missingFirstVolume: true,
  };
  const extraMissing = firstIncludedInRange
    ? missingParts.filter((part) => part !== 1)
    : missingParts;
  const missingLabels = [missingDetails.firstVolumeName, ...extraMissing];
  const warning = (volumeInfo.missingTruncated || missingTotal > missingLabels.length)
    ? `检测到分卷缺失：至少 ${missingTotal} 个（首卷 ${missingDetails.firstVolumeName}…）`
    : `检测到分卷缺失：${missingLabels.join(", ")}`;
  return {
    filePath: path.join(directory, missingDetails.firstVolumeName),
    fileName: missingDetails.firstVolumeName,
    selectedFilePath,
    selectedFileName: path.basename(selectedFilePath),
    directory,
    outputStem: selection.outputStem,
    selection,
    partCount: 0,
    parts: [],
    sources: [],
    missingParts,
    missingTotal,
    missingTruncated: volumeInfo.missingTruncated,
    missingDetails,
    formatMismatch: null,
    warnings: [warning],
    tool,
  };
}

module.exports = {
  inspectArchive,
};
