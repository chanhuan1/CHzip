(function (root) {
    "use strict";

    function createCommentManager(state, api) {
        let originalComment = "";
        let copyResetTimer = null;

        function canEditComment() {
            return Boolean(
                state.info
                && !state.running
                && !state.previewing
                && (state.info.partCount || 1) === 1
                && ["zip", "7z"].includes(state.info.selection?.format),
            );
        }

        function updateCommentStatus() {
            state.hasComment = Boolean(originalComment);
            const els = state.elements;
            if (els?.commentStatus) {
                if (originalComment) {
                    const preview = originalComment.slice(0, 50).replace(/\r?\n/g, " ");
                    els.commentStatus.textContent = preview + (originalComment.length > 50 ? "..." : "");
                    els.commentStatus.classList.add("has-comment");
                } else {
                    els.commentStatus.textContent = "无注释";
                    els.commentStatus.classList.remove("has-comment");
                }
            }
            state.onAvailabilityChange?.();
        }

        function applyCommentFromPreview(commentText) {
            originalComment = String(commentText || "");
            updateCommentStatus();
        }

        function openCommentDialog() {
            const els = state.elements;
            const editable = canEditComment();
            if (!editable && !(state.info && originalComment)) {
                return;
            }
            els.commentError.textContent = "";
            els.commentError.hidden = true;
            els.commentTextarea.value = originalComment;
            els.commentTextarea.readOnly = !editable;
            els.saveCommentBtn.hidden = !editable;
            els.commentDialog.hidden = false;
            setTimeout(() => els.commentTextarea.focus(), 0);
        }

        function closeCommentDialog() {
            state.elements.commentDialog.hidden = true;
        }

        async function loadComment() {
            const targetPath = state.filePath;
            if (!targetPath) {
                originalComment = "";
                updateCommentStatus();
                return;
            }
            try {
                const result = await api.requestJson(api.apiUrl("comment", {
                    path: targetPath,
                }));
                if (state.filePath !== targetPath) {
                    return;
                }
                originalComment = result.comment || "";
            } catch (error) {
                if (state.filePath !== targetPath) {
                    return;
                }
                originalComment = "";
            }
            updateCommentStatus();
        }

        async function saveComment() {
            const els = state.elements;
            const comment = els.commentTextarea.value;
            if (!canEditComment()) {
                els.commentError.textContent = "当前压缩包处于只读或任务运行状态，暂时不能修改压缩包注释。";
                els.commentError.hidden = false;
                return;
            }

            els.saveCommentBtn.disabled = true;
            els.saveCommentBtn.textContent = "保存中...";

            try {
                await api.postApi("comment", {
                    path: state.filePath,
                    comment,
                });
                originalComment = comment;
                updateCommentStatus();
                closeCommentDialog();
            } catch (error) {
                els.commentError.textContent = error.message || "保存失败";
                els.commentError.hidden = false;
            } finally {
                els.saveCommentBtn.disabled = state.running || state.previewing;
                els.saveCommentBtn.textContent = "保存";
            }
        }

        async function copyComment() {
            const els = state.elements;
            const text = els.commentTextarea.value || originalComment;
            if (!text) {
                return;
            }
            try {
                if (typeof root.CHzipPreview?.copyTextToClipboard === "function") {
                    await root.CHzipPreview.copyTextToClipboard(text);
                } else if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(text);
                } else {
                    const textarea = document.createElement("textarea");
                    textarea.value = text;
                    textarea.style.position = "fixed";
                    textarea.style.opacity = "0";
                    document.body.appendChild(textarea);
                    textarea.select();
                    document.execCommand("copy");
                    textarea.remove();
                }
                if (copyResetTimer) {
                    clearTimeout(copyResetTimer);
                }
                els.commentCopyBtn.textContent = "已复制";
                copyResetTimer = setTimeout(() => {
                    copyResetTimer = null;
                    els.commentCopyBtn.textContent = "复制";
                }, 1500);
            } catch {
                // Ignore copy errors
            }
        }

        return {
            applyCommentFromPreview,
            closeCommentDialog,
            copyComment,
            loadComment,
            openCommentDialog,
            saveComment,
            updateCommentStatus,
        };
    }

    root.CHzipComment = { createCommentManager };
}(typeof window !== "undefined" ? window : globalThis));
