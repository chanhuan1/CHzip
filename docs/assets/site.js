(function () {
    "use strict";

    var root = document.documentElement;
    var themeKey = "chzip-site-theme";
    var copyTimers = new WeakMap();
    var state = { version: "4.8", versionInfo: null };

    function queryAll(selector, context) {
        return Array.from((context || document).querySelectorAll(selector));
    }

    function setText(selector, text) {
        queryAll(selector).forEach(function (element) {
            element.textContent = text;
        });
    }

    function formatVersion(version) {
        if (!version) {
            return "v4.8";
        }
        return "v" + String(version).replace(/^v/i, "");
    }

    function initTheme() {
        var buttons = queryAll("[data-theme-toggle]");

        function syncThemeUi() {
            var isLight = root.dataset.theme === "light";
            var label = isLight ? "切换到深色主题" : "切换到浅色主题";
            buttons.forEach(function (button) {
                button.setAttribute("aria-label", label);
                button.setAttribute("title", label);
            });
            var meta = document.querySelector('meta[name="theme-color"]');
            if (meta) {
                meta.setAttribute("content", isLight ? "#eef3fb" : "#050811");
            }
        }

        buttons.forEach(function (button) {
            button.addEventListener("click", function () {
                var next = root.dataset.theme === "light" ? "dark" : "light";
                root.dataset.theme = next;
                try {
                    window.localStorage.setItem(themeKey, next);
                } catch (error) {
                    // 忽略隐私模式或受限环境下的存储错误。
                }
                syncThemeUi();
            });
        });

        syncThemeUi();
    }

    function initHeaderState() {
        var header = document.querySelector("[data-site-header]");
        if (!header) {
            return;
        }
        function update() {
            header.classList.toggle("is-scrolled", window.scrollY > 12);
        }
        update();
        window.addEventListener("scroll", update, { passive: true });
    }

    function prefersReducedMotion() {
        return Boolean(
            window.matchMedia
            && window.matchMedia("(prefers-reduced-motion: reduce)").matches
        );
    }

    function initReveal() {
        var items = queryAll("[data-reveal]");
        if (!items.length) {
            return;
        }
        if (prefersReducedMotion() || !("IntersectionObserver" in window)) {
            items.forEach(function (item) {
                item.classList.add("is-visible");
            });
            return;
        }

        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add("is-visible");
                    observer.unobserve(entry.target);
                }
            });
        }, { threshold: 0.12, rootMargin: "0px 0px -8% 0px" });

        items.forEach(function (item) {
            observer.observe(item);
        });
    }

    function setupTabs(options) {
        var buttons = queryAll(options.buttonSelector);
        if (!buttons.length) {
            return;
        }
        var panels = queryAll(options.panelSelector);

        function getValue(button) {
            return button.dataset[options.buttonDataset];
        }

        function getPanelValue(panel) {
            return panel.dataset[options.panelDataset];
        }

        function activate(value, moveFocus) {
            var targetButton = null;
            buttons.forEach(function (button) {
                var selected = getValue(button) === value;
                button.setAttribute("aria-selected", selected ? "true" : "false");
                button.tabIndex = selected ? 0 : -1;
                if (selected) {
                    targetButton = button;
                }
            });
            panels.forEach(function (panel) {
                var selected = getPanelValue(panel) === value;
                panel.hidden = !selected;
                panel.classList.toggle("is-active", selected);
            });
            if (moveFocus && targetButton) {
                targetButton.focus();
            }
            if (typeof options.onChange === "function") {
                options.onChange(value);
            }
        }

        var initial = buttons.find(function (button) {
            return button.getAttribute("aria-selected") === "true";
        }) || buttons[0];
        activate(getValue(initial), false);

        buttons.forEach(function (button, index) {
            button.addEventListener("click", function () {
                activate(getValue(button), false);
            });
            button.addEventListener("keydown", function (event) {
                var nextIndex = index;
                if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                    nextIndex = (index + 1) % buttons.length;
                } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                    nextIndex = (index - 1 + buttons.length) % buttons.length;
                } else if (event.key === "Home") {
                    nextIndex = 0;
                } else if (event.key === "End") {
                    nextIndex = buttons.length - 1;
                } else {
                    return;
                }
                event.preventDefault();
                activate(getValue(buttons[nextIndex]), true);
            });
        });
    }

    function initTabs() {
        setupTabs({
            buttonSelector: "[data-demo-tab]",
            panelSelector: "[data-demo-panel]",
            buttonDataset: "demoTab",
            panelDataset: "demoPanel"
        });
        setupTabs({
            buttonSelector: "[data-gallery-tab]",
            panelSelector: "[data-gallery-panel]",
            buttonDataset: "galleryTab",
            panelDataset: "galleryPanel"
        });
    }

    function showChangelogError() {
        var container = document.querySelector("[data-changelog-list]");
        if (!container) {
            return;
        }
        var message = document.createElement("p");
        message.className = "loading-state is-error";
        message.textContent = "版本记录读取失败，请刷新页面；若仍无法读取，可检查站点根目录的 version.json 是否存在。";
        container.replaceChildren(message);
        container.setAttribute("aria-busy", "false");
    }

    function renderChangelog(info) {
        var container = document.querySelector("[data-changelog-list]");
        if (!container || !info || !Array.isArray(info.changelog)) {
            return;
        }
        var kindLabels = { add: "新增", fix: "修复", change: "优化" };
        var fragment = document.createDocumentFragment();

        info.changelog.forEach(function (entry) {
            var article = document.createElement("article");
            article.className = "release-entry";

            var meta = document.createElement("div");
            meta.className = "release-meta";

            var version = document.createElement("span");
            version.className = "release-version";
            version.textContent = formatVersion(entry.version);

            var date = document.createElement("time");
            date.dateTime = entry.date || "";
            date.textContent = entry.date || "";

            var kind = document.createElement("span");
            var kindKey = entry.kind || "change";
            kind.className = "release-kind kind-" + kindKey;
            kind.textContent = kindLabels[kindKey] || "更新";

            meta.append(version, date, kind);

            var items = document.createElement("ul");
            items.className = "release-items";
            (entry.items || []).forEach(function (itemText) {
                var item = document.createElement("li");
                item.textContent = itemText;
                items.append(item);
            });

            article.append(meta, items);
            fragment.append(article);
        });

        container.replaceChildren(fragment);
        container.setAttribute("aria-busy", "false");
        container.classList.add("is-hydrated");
    }

    function updatePackageLinks(version) {
        if (!version) {
            return;
        }
        queryAll("[data-package-link]").forEach(function (link) {
            var arch = link.dataset.arch;
            if (!arch) {
                return;
            }
            link.setAttribute("href", "dist/CHzip_" + version + "_" + arch + ".fpk");
        });
    }

    async function loadVersion() {
        try {
            var response = await fetch("version.json", { cache: "no-store" });
            if (!response.ok) {
                showChangelogError();
                return null;
            }
            var info = await response.json();
            if (!info || typeof info.version !== "string") {
                showChangelogError();
                return null;
            }
            state.version = info.version;
            state.versionInfo = info;
            setText("[data-version-label]", formatVersion(info.version));
            setText("[data-release-date]", info.releaseDate || "最新版本");
            updatePackageLinks(info.version);
            renderChangelog(info);
            return info;
        } catch (error) {
            showChangelogError();
            return null;
        }
    }

    async function checkPackageReadiness() {
        var links = queryAll("[data-package-link]");
        if (!links.length) {
            return;
        }

        await Promise.all(links.map(async function (link) {
            var card = link.closest("[data-package-card]");
            var stateElement = card ? card.querySelector("[data-package-state]") : null;
            var label = link.querySelector("[data-package-label]");
            var arch = link.dataset.arch || "安装包";
            var href = link.getAttribute("href") || "";
            var ready = false;

            try {
                var response = await fetch(href, { method: "HEAD", cache: "no-store" });
                ready = response.ok;
            } catch (error) {
                ready = false;
            }

            link.dataset.pending = ready ? "false" : "true";
            if (ready) {
                link.removeAttribute("aria-disabled");
                if (card) {
                    card.classList.remove("is-pending");
                    card.classList.add("is-ready");
                }
                if (stateElement) {
                    stateElement.textContent = "安装包已同步";
                }
                if (label) {
                    label.textContent = "下载 " + arch + " 安装包";
                }
            } else {
                link.setAttribute("aria-disabled", "true");
                if (card) {
                    card.classList.remove("is-ready");
                    card.classList.add("is-pending");
                }
                if (stateElement) {
                    stateElement.textContent = "安装包待发布同步";
                }
                if (label) {
                    label.textContent = arch + " 安装包待同步";
                }
            }
        }));
    }

    function parseChecksums(text) {
        return String(text || "").split(/\r?\n/).map(function (line) {
            var match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
            if (!match) {
                return null;
            }
            var filename = match[2].trim();
            var arch = filename.indexOf("x86_64") >= 0
                ? "x86_64"
                : (filename.indexOf("arm64") >= 0 ? "arm64" : "安装包");
            return { hash: match[1].toLowerCase(), filename: filename, arch: arch };
        }).filter(Boolean).sort(function (a, b) {
            if (a.arch === b.arch) {
                return 0;
            }
            if (a.arch === "x86_64") {
                return -1;
            }
            if (b.arch === "x86_64") {
                return 1;
            }
            return a.arch.localeCompare(b.arch);
        });
    }

    async function loadChecksums() {
        var container = document.querySelector("[data-checksum-list]");
        if (!container) {
            return;
        }
        var status = document.querySelector("[data-checksum-state]");
        var box = container.closest(".checksum-box");

        function showPending() {
            var message = document.createElement("p");
            message.className = "checksum-pending";
            message.textContent = "发布校验文件尚未同步，请在发布产物更新后刷新本页。";
            container.replaceChildren(message);
            if (status) {
                status.textContent = "校验信息待发布同步";
            }
            if (box) {
                box.classList.add("is-pending");
            }
        }

        try {
            var response = await fetch("dist/SHA256SUMS.txt", { cache: "no-store" });
            if (!response.ok) {
                throw new Error("checksum file unavailable");
            }
            var rows = parseChecksums(await response.text());
            if (!rows.length) {
                throw new Error("checksum file empty");
            }

            var fragment = document.createDocumentFragment();
            rows.forEach(function (row) {
                var rowElement = document.createElement("div");
                rowElement.className = "checksum-row";

                var arch = document.createElement("span");
                arch.className = "checksum-arch";
                arch.textContent = row.arch;

                var hash = document.createElement("code");
                hash.className = "checksum-hash";
                hash.textContent = row.hash;
                hash.title = row.filename;

                var copy = document.createElement("button");
                copy.className = "copy-button";
                copy.type = "button";
                copy.textContent = "复制";
                copy.dataset.copyText = row.hash;
                copy.setAttribute("aria-label", "复制 " + row.arch + " 安装包 SHA256");

                rowElement.append(arch, hash, copy);
                fragment.append(rowElement);
            });

            container.replaceChildren(fragment);
            if (status) {
                status.textContent = "校验信息已同步";
            }
            if (box) {
                box.classList.remove("is-pending");
            }
        } catch (error) {
            showPending();
        }
    }

    function formatStatCount(value) {
        return Number(value || 0).toLocaleString("zh-CN");
    }

    async function loadFooterStats() {
        var box = document.querySelector("[data-download-stats]");
        if (!box) {
            return;
        }

        var totalEl = box.querySelector("[data-download-total]");
        var x86El = box.querySelector("[data-download-x86]");
        var armEl = box.querySelector("[data-download-arm]");
        var starEl = box.querySelector("[data-stars]");

        function showReleaseUnavailable() {
            if (totalEl) {
                totalEl.textContent = "暂不可用";
            }
            if (x86El) {
                x86El.textContent = "--";
            }
            if (armEl) {
                armEl.textContent = "--";
            }
        }

        if (!/^https?:$/.test(window.location.protocol)) {
            showReleaseUnavailable();
            if (starEl) {
                starEl.textContent = "--";
            }
            box.classList.remove("is-loading");
            return;
        }

        var version = String(state.version || "4.8").replace(/^v/i, "");
        var tagName = "v" + version;
        var x86Name = "CHzip_" + version + "_x86_64.fpk";
        var armName = "CHzip_" + version + "_arm64.fpk";
        var repoApi = "https://api.github.com/repos/chanhuan1/CHzip";
        var headers = { Accept: "application/vnd.github+json" };

        var releasesTask = fetch(repoApi + "/releases?per_page=100", {
            headers: headers,
            cache: "no-store",
        })
            .then(function (response) {
                if (!response.ok) {
                    throw new Error("release stats unavailable");
                }
                return response.json();
            })
            .then(function (releases) {
                if (!Array.isArray(releases)) {
                    throw new Error("invalid release stats");
                }
                var total = 0;
                var x86 = 0;
                var arm = 0;
                releases.forEach(function (release) {
                    (release.assets || []).forEach(function (asset) {
                        if (!/\.fpk$/i.test(asset.name || "")) {
                            return;
                        }
                        var count = Number(asset.download_count || 0);
                        total += count;
                        if (release.tag_name === tagName && asset.name === x86Name) {
                            x86 += count;
                        }
                        if (release.tag_name === tagName && asset.name === armName) {
                            arm += count;
                        }
                    });
                });
                if (totalEl) {
                    totalEl.textContent = formatStatCount(total);
                }
                if (x86El) {
                    x86El.textContent = formatStatCount(x86);
                }
                if (armEl) {
                    armEl.textContent = formatStatCount(arm);
                }
            })
            .catch(showReleaseUnavailable);

        var starsTask = starEl
            ? fetch(repoApi, { headers: headers, cache: "no-store" })
                .then(function (response) {
                    if (!response.ok) {
                        throw new Error("repo stats unavailable");
                    }
                    return response.json();
                })
                .then(function (repo) {
                    if (!repo || typeof repo.stargazers_count !== "number") {
                        throw new Error("invalid repo stats");
                    }
                    starEl.textContent = formatStatCount(repo.stargazers_count);
                })
                .catch(function () {
                    starEl.textContent = "--";
                })
            : Promise.resolve();

        await Promise.all([releasesTask, starsTask]);
        box.classList.remove("is-loading");
    }

    async function copyText(text, button) {
        var copied = false;
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                copied = true;
            }
        } catch (error) {
            copied = false;
        }

        if (!copied) {
            var textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.setAttribute("readonly", "");
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            textarea.style.pointerEvents = "none";
            document.body.appendChild(textarea);
            textarea.select();
            try {
                copied = document.execCommand("copy");
            } catch (error) {
                copied = false;
            }
            textarea.remove();
        }

        if (!copied || !button) {
            return;
        }
        var oldText = button.textContent;
        button.textContent = "已复制";
        var previousTimer = copyTimers.get(button);
        if (previousTimer) {
            window.clearTimeout(previousTimer);
        }
        var timer = window.setTimeout(function () {
            button.textContent = oldText;
            copyTimers.delete(button);
        }, 1600);
        copyTimers.set(button, timer);
    }

    function initClipboard() {
        document.addEventListener("click", function (event) {
            var button = event.target.closest("[data-copy-text]");
            if (!button) {
                return;
            }
            copyText(button.dataset.copyText || "", button);
        });
    }

    function initPackageLinks() {
        document.addEventListener("click", function (event) {
            var link = event.target.closest('[data-package-link][data-pending="true"]');
            if (link) {
                event.preventDefault();
            }
        });
    }

    function initYear() {
        setText("[data-current-year]", String(new Date().getFullYear()));
    }

    async function initData() {
        await loadVersion();
        await Promise.all([checkPackageReadiness(), loadChecksums(), loadFooterStats()]);
    }

    initTheme();
    initHeaderState();
    initReveal();
    initTabs();
    initClipboard();
    initPackageLinks();
    initYear();
    initData();
}());