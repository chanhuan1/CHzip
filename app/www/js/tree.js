(function (root, factory) {
    const api = factory();
    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.CHzipTree = api;
    }
}(typeof window !== "undefined" ? window : globalThis, function () {
    "use strict";

    const SORT_KEYS = new Set(["name", "modified", "type", "size"]);

    function fileTypeLabel(name, isDirectory = false) {
        if (isDirectory) {
            return "文件夹";
        }
        const text = String(name || "");
        const lastDot = text.lastIndexOf(".");
        if (lastDot < 0 || lastDot === text.length - 1) {
            return "文件";
        }
        const extension = text.slice(lastDot + 1).toUpperCase();
        const aliases = {
            JPG: "JPEG",
            TIF: "TIFF",
        };
        return aliases[extension] || extension.slice(0, 8);
    }

    function defaultSortDirection(key) {
        return key === "size" || key === "modified" ? "desc" : "asc";
    }

    function normalizeSortOptions(options = {}) {
        const key = SORT_KEYS.has(options.key) ? options.key : "name";
        const direction = options.direction === "desc" || options.direction === "asc"
            ? options.direction
            : defaultSortDirection(key);
        return {
            key,
            direction,
            directoryStats: options.directoryStats || null,
        };
    }

    function compareNames(aName, bName) {
        return String(aName || "").localeCompare(String(bName || ""), undefined, {
            numeric: true,
            sensitivity: "base",
        });
    }

    function nodeDisplayName(node) {
        if (node?.name) {
            return String(node.name);
        }
        const normalized = String(node?.path || "").replace(/\\/g, "/");
        return normalized.slice(normalized.lastIndexOf("/") + 1);
    }

    function compareTreeNodes(a, b, options = {}) {
        if (a.type !== b.type) {
            return a.type === "directory" ? -1 : 1;
        }
        const { key, direction, directoryStats } = normalizeSortOptions(options);
        const dir = direction === "desc" ? -1 : 1;
        const nameA = nodeDisplayName(a);
        const nameB = nodeDisplayName(b);

        if (key === "size") {
            const sizeA = a.type === "directory"
                ? Number(directoryStats?.get(a)?.totalSize ?? a.size ?? 0)
                : Number(a.size || 0);
            const sizeB = b.type === "directory"
                ? Number(directoryStats?.get(b)?.totalSize ?? b.size ?? 0)
                : Number(b.size || 0);
            if (sizeA !== sizeB) {
                return (sizeA - sizeB) * dir;
            }
        } else if (key === "modified") {
            const modA = String(a.modified || "").trim();
            const modB = String(b.modified || "").trim();
            if (Boolean(modA) !== Boolean(modB)) {
                return modA ? -1 : 1;
            }
            if (modA !== modB) {
                return modA.localeCompare(modB) * dir;
            }
        } else if (key === "type") {
            const typeA = fileTypeLabel(nameA, a.type === "directory");
            const typeB = fileTypeLabel(nameB, b.type === "directory");
            const typeDiff = compareNames(typeA, typeB);
            if (typeDiff !== 0) {
                return typeDiff * dir;
            }
        }

        const nameDiff = compareNames(nameA, nameB);
        if (nameDiff !== 0) {
            return key === "name" ? nameDiff * dir : nameDiff;
        }
        return String(a.path || "").localeCompare(String(b.path || ""));
    }

    function sortTree(nodes, options = {}) {
        if (!Array.isArray(nodes) || !nodes.length) {
            return nodes || [];
        }
        const normalized = normalizeSortOptions(options);
        const comparator = (a, b) => compareTreeNodes(a, b, normalized);
        const walk = (list) => {
            list.sort(comparator);
            for (const node of list) {
                if (node?.type === "directory" && Array.isArray(node.children) && node.children.length) {
                    walk(node.children);
                }
            }
        };
        walk(nodes);
        return nodes;
    }

    function sortEntries(entries, options = {}) {
        if (!Array.isArray(entries) || entries.length <= 1) {
            return Array.isArray(entries) ? entries.slice() : [];
        }
        const normalized = normalizeSortOptions(options);
        return entries.slice().sort((a, b) => compareTreeNodes(a, b, normalized));
    }

    function compareNodes(a, b) {
        return compareTreeNodes(a, b, { key: "name", direction: "asc" });
    }

    function buildTree(entries) {
        const rootNode = {
            path: "",
            name: "",
            type: "directory",
            children: [],
        };
        const nodes = new Map([["", rootNode]]);

        for (const entry of entries || []) {
            const normalizedPath = String(entry.path || "").replace(/\\/g, "/");
            if (!normalizedPath) {
                continue;
            }
            const segments = normalizedPath.split("/");
            let parentPath = "";
            for (let index = 0; index < segments.length; index += 1) {
                const nodePath = segments.slice(0, index + 1).join("/");
                const isLeaf = index === segments.length - 1;
                let node = nodes.get(nodePath);
                if (!node) {
                    node = {
                        path: nodePath,
                        name: segments[index],
                        parentPath,
                        type: isLeaf ? entry.type : "directory",
                        size: isLeaf ? Number(entry.size || 0) : 0,
                        packedSize: isLeaf ? Number(entry.packedSize || 0) : 0,
                        modified: isLeaf ? (entry.modified || "") : "",
                        encrypted: isLeaf ? Boolean(entry.encrypted) : false,
                        method: isLeaf ? (entry.method || "") : "",
                        attributes: isLeaf ? (entry.attributes || "") : "",
                        children: [],
                    };
                    nodes.set(nodePath, node);
                    nodes.get(parentPath).children.push(node);
                } else if (isLeaf) {
                    Object.assign(node, {
                        ...entry,
                        path: nodePath,
                        name: segments[index],
                        parentPath,
                        children: node.children || [],
                    });
                }
                parentPath = nodePath;
            }
        }

        for (const node of nodes.values()) {
            node.children.sort(compareNodes);
        }
        return rootNode.children;
    }

    function collectDescendantFiles(node) {
        if (!node) {
            return [];
        }
        if (node.type === "file") {
            return [node.path];
        }
        return (node.children || []).flatMap(collectDescendantFiles);
    }

    // 一次后序遍历算出每个节点的 {fileCount, selectedCount}。
    //
    // 原实现对**每个节点**都递归收集整棵子树的文件路径、再 filter 一遍，
    // 全树渲染的代价是 O(节点数 × 深度)，并且伴随大量临时数组分配/GC。
    // 预聚合后是严格的 O(节点数)，每个节点只走一次。
    // 返回以节点对象为键的 Map（依赖同一棵树的对象标识不变）。
    function computeSelectionCounts(nodes, selectedPaths) {
        const counts = new Map();
        const walk = (node) => {
            if (!node) {
                return { fileCount: 0, selectedCount: 0 };
            }
            if (node.type === "file") {
                const entry = {
                    fileCount: 1,
                    selectedCount: selectedPaths.has(node.path) ? 1 : 0,
                };
                counts.set(node, entry);
                return entry;
            }
            let fileCount = 0;
            let selectedCount = 0;
            for (const child of node.children || []) {
                const childCounts = walk(child);
                fileCount += childCounts.fileCount;
                selectedCount += childCounts.selectedCount;
            }
            const entry = { fileCount, selectedCount };
            counts.set(node, entry);
            return entry;
        };
        for (const node of nodes || []) {
            walk(node);
        }
        return counts;
    }

    function computeDirectoryStats(nodes) {
        const stats = new Map();
        const walk = (node) => {
            if (!node) {
                return { fileCount: 0, totalSize: 0 };
            }
            if (node.type === "file") {
                const entry = {
                    fileCount: 1,
                    totalSize: Number(node.size) || 0,
                };
                stats.set(node, entry);
                return entry;
            }
            let fileCount = 0;
            let totalSize = 0;
            for (const child of node.children || []) {
                const childStats = walk(child);
                fileCount += childStats.fileCount;
                totalSize += childStats.totalSize;
            }
            const entry = { fileCount, totalSize };
            stats.set(node, entry);
            return entry;
        };
        for (const node of nodes || []) {
            walk(node);
        }
        return stats;
    }

    function stateFromCounts(counts) {
        if (!counts || counts.fileCount === 0 || counts.selectedCount === 0) {
            return "unchecked";
        }
        if (counts.selectedCount === counts.fileCount) {
            return "checked";
        }
        return "mixed";
    }

    function selectionState(node, selectedPaths, counts) {
        // 有预聚合结果时直接查表（正常渲染路径）。
        if (counts && counts.has(node)) {
            return stateFromCounts(counts.get(node));
        }
        // 回退路径：没有预计算时保持原有行为，逐节点递归。
        const files = collectDescendantFiles(node);
        if (files.length === 0) {
            return "unchecked";
        }
        const selectedCount = files.filter((filePath) => selectedPaths.has(filePath)).length;
        if (selectedCount === 0) {
            return "unchecked";
        }
        if (selectedCount === files.length) {
            return "checked";
        }
        return "mixed";
    }

    function searchFiles(entries, query) {
        const needle = String(query || "").trim().toLocaleLowerCase();
        if (!needle) {
            return [];
        }

        const matches = [];
        for (const entry of entries || []) {
            if (entry.type !== "file") {
                continue;
            }
            const normalizedPath = String(entry.path || "").replace(/\\/g, "/");
            const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
            if (fileName.toLocaleLowerCase().includes(needle)) {
                matches.push(entry);
            }
        }
        return matches;
    }

    function createSearchScheduler(options = {}) {
        const delay = Number(options.delay || 180);
        const setTimer = options.setTimer || setTimeout;
        const clearTimer = options.clearTimer || clearTimeout;
        let timer = null;
        let generation = 0;

        return {
            schedule(callback) {
                generation += 1;
                const scheduledGeneration = generation;
                if (timer !== null) {
                    clearTimer(timer);
                }
                timer = setTimer(() => {
                    timer = null;
                    if (scheduledGeneration === generation) {
                        callback(scheduledGeneration);
                    }
                }, delay);
                return scheduledGeneration;
            },
            cancel() {
                generation += 1;
                if (timer !== null) {
                    clearTimer(timer);
                    timer = null;
                }
            },
            isCurrent(candidate) {
                return candidate === generation;
            },
        };
    }

    function renderBatches(items, options) {
        const batchSize = Math.max(1, Number(options.batchSize || 200));
        const scheduleFrame = options.scheduleFrame;
        const isCurrent = options.isCurrent;
        const renderBatch = options.renderBatch;
        let index = 0;
        let completed = false;

        function complete() {
            if (completed) {
                return;
            }
            completed = true;
            options.onComplete?.();
        }

        function renderNextBatch() {
            if (!isCurrent()) {
                return;
            }
            const nextIndex = Math.min(index + batchSize, items.length);
            renderBatch(items.slice(index, nextIndex));
            index = nextIndex;
            if (index < items.length && isCurrent()) {
                scheduleFrame(renderNextBatch);
                return;
            }
            complete();
        }

        if (!items.length) {
            complete();
        } else if (isCurrent()) {
            scheduleFrame(renderNextBatch);
        }
    }

    return {
        buildTree,
        collectDescendantFiles,
        compareTreeNodes,
        computeDirectoryStats,
        computeSelectionCounts,
        createSearchScheduler,
        defaultSortDirection,
        fileTypeLabel,
        renderBatches,
        searchFiles,
        selectionState,
        sortEntries,
        sortTree,
        stateFromCounts,
    };
}));
