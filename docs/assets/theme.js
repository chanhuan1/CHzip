(function () {
    "use strict";
    var root = document.documentElement;
    root.classList.add("js");
    var saved = "";
    try {
        saved = window.localStorage.getItem("chzip-site-theme") || "";
    } catch (error) {
        // 本地存储不可用时保持默认深色主题。
    }
    root.dataset.theme = saved === "light" ? "light" : "dark";
}());