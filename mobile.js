/* StratNinja — mobile app shell (phones / small tablets, ≤820px).
 *
 * On phones the desktop sidebar used to collapse into a narrow, label-less icon rail that
 * permanently ate width. Here we replace it (CSS hides the rail) with a native-app style
 * bottom tab bar + a "more" bottom sheet. Nothing is re-implemented: every tab / tile simply
 * forwards the tap to the ORIGINAL sidebar link, so routing, login gates, modals and analytics
 * keep working exactly as on desktop. Desktop (>820px) is untouched.
 */
(function () {
  "use strict";
  var MQ = window.matchMedia("(max-width: 820px)");
  // main tabs (data-page of the original sidebar link). Everything else goes into "עוד".
  var TABS = [
    { page: "pulse",   ico: "📊", lbl: "שוק" },
    { page: "scanner", ico: "🔍", lbl: "סורק" },
    { page: "live",    ico: "🔴", lbl: "לייב" },
    { page: "journal", ico: "📅", lbl: "יומן" },
  ];
  var TAB_PAGES = TABS.map(function (t) { return t.page; });
  var bar, sheet, built = false;

  function origLink(page) { return document.querySelector('.side-nav a[data-page="' + page + '"]'); }
  function isShown(el) { return el && el.style.display !== "none" && getComputedStyle(el).display !== "none"; }
  function haptic() { try { if (navigator.vibrate) navigator.vibrate(8); } catch (e) {} }

  function build() {
    if (built) return;
    built = true;

    bar = document.createElement("nav");
    bar.id = "snTabbar";
    bar.className = "sn-tabbar";
    bar.setAttribute("aria-label", "ניווט ראשי");
    bar.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="sn-tab" data-tab="' + t.page + '"><span class="sn-tab-ico">' + t.ico +
        '</span><span class="sn-tab-lbl">' + t.lbl + "</span></button>";
    }).join("") +
      '<button type="button" class="sn-tab" data-tab="__more" aria-haspopup="dialog"><span class="sn-tab-ico">☰</span>' +
      '<span class="sn-tab-lbl">עוד</span><span class="sn-tab-dot" id="snTabDot"></span></button>';
    document.body.appendChild(bar);

    bar.addEventListener("click", function (e) {
      var b = e.target.closest(".sn-tab");
      if (!b) return;
      haptic();
      var p = b.getAttribute("data-tab");
      if (p === "__more") { toggleSheet(); return; }
      closeSheet();
      var a = origLink(p);
      if (a) {
        // tapping the tab you are already on scrolls back to the top (like native apps)
        if (a.classList.contains("active")) { try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (x) { window.scrollTo(0, 0); } }
        else a.click();
      }
    });

    sheet = document.createElement("div");
    sheet.id = "snSheet";
    sheet.className = "sn-sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-label", "כל העמודים");
    sheet.innerHTML = '<div class="sn-sheet-bg"></div><div class="sn-sheet-panel"><div class="sn-sheet-grip"></div>' +
      '<div class="sn-sheet-body"></div></div>';
    document.body.appendChild(sheet);
    sheet.querySelector(".sn-sheet-bg").addEventListener("click", closeSheet);
    enableSwipeDown(sheet.querySelector(".sn-sheet-panel"));

    // keep the active tab in sync with whatever the app navigates to (sidebar, deep links, code)
    var nav = document.querySelector(".sidebar");
    if (nav) new MutationObserver(syncActive).observe(nav, { subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    syncActive();
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });
  }

  function syncActive() {
    if (!bar) return;
    var act = document.querySelector(".side-nav a.active[data-page]");
    var page = act ? act.getAttribute("data-page") : "";
    var inTabs = TAB_PAGES.indexOf(page) >= 0;
    bar.querySelectorAll(".sn-tab").forEach(function (b) {
      var t = b.getAttribute("data-tab");
      var on = inTabs ? t === page : (t === "__more" && !!page);
      b.classList.toggle("on", on);
      if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    });
    // hide the live tab if the app hides its sidebar link
    var liveTab = bar.querySelector('[data-tab="live"]');
    if (liveTab) liveTab.style.display = isShown(origLink("live")) || !origLink("live") ? "" : "none";
    // unread-alerts badge → small dot on "עוד"
    var badge = document.getElementById("alBadgeSide");
    var dot = document.getElementById("snTabDot");
    if (dot) dot.classList.toggle("on", !!(badge && badge.textContent.trim() && badge.textContent.trim() !== "0"));
  }

  // "עוד" sheet: every sidebar link that is not already a tab, as big tappable tiles.
  function fillSheet() {
    var body = sheet.querySelector(".sn-sheet-body");
    body.innerHTML = "";
    // two groups: the main pages (sidebar order) and the secondary/footer links
    var pagesG = { title: "עמודים", items: [] }, moreG = { title: "קהילה וכלים", items: [] };
    document.querySelectorAll(".sidebar .side-nav a").forEach(function (el) {
      if (!isShown(el)) return;
      var pg = el.getAttribute("data-page");
      if (pg && TAB_PAGES.indexOf(pg) >= 0) return;
      (el.closest(".side-nav-sec") ? moreG : pagesG).items.push(el);
    });
    // the guide button lives in the (hidden) sidebar brand on mobile → expose it here too
    var guide = document.getElementById("guideBtn");
    if (guide) moreG.items.unshift(guide);
    var groups = [pagesG, moreG];
    groups.forEach(function (g) {
      if (!g.items.length) return;
      var sec = document.createElement("section");
      sec.className = "sn-sheet-sec";
      if (g.title) { var h = document.createElement("h4"); h.textContent = g.title; sec.appendChild(h); }
      var grid = document.createElement("div");
      grid.className = "sn-sheet-grid";
      g.items.forEach(function (src) { grid.appendChild(tileFor(src)); });
      sec.appendChild(grid);
      body.appendChild(sec);
    });
    // account + socials
    var foot = document.createElement("div");
    foot.className = "sn-sheet-foot";
    var ua = document.getElementById("userArea");
    if (ua && !ua.classList.contains("hidden") && ua.innerHTML.trim()) {
      var u = document.createElement("div");
      u.className = "sn-sheet-user";
      var img = ua.querySelector("img.avatar"), nm = ua.querySelector(".uname"), out = ua.querySelector("#logoutBtn");
      if (img) u.appendChild(img.cloneNode(true));
      if (nm) { var s = document.createElement("span"); s.className = "uname"; s.textContent = nm.textContent; u.appendChild(s); }
      if (out) {
        var lo = document.createElement("button");
        lo.type = "button"; lo.className = "btn ghost"; lo.textContent = "התנתק";
        lo.addEventListener("click", function () { closeSheet(); out.click(); });
        u.appendChild(lo);
      }
      foot.appendChild(u);
    }
    var soc = document.querySelector(".sidebar .social-row");
    if (soc) foot.appendChild(soc.cloneNode(true));
    body.appendChild(foot);
  }

  function tileFor(src) {
    var t = document.createElement("button");
    t.type = "button";
    t.className = "sn-tile" + (src.classList.contains("active") ? " on" : "");
    var emo = src.querySelector(".nav-emoji, .side-a11y-ico");
    var ico = emo ? emo.textContent.trim() : "";
    var lblEl = src.querySelector(".lbl");
    var lbl = lblEl ? lblEl.childNodes[0] && lblEl.childNodes[0].nodeType === 3 ? lblEl.childNodes[0].textContent.trim() : lblEl.textContent.trim() : "";
    if (src.id === "guideBtn") { ico = "📖"; lbl = "מדריך שימוש"; }
    if (!ico) { var m = (src.textContent || "").trim().match(/^[\p{Extended_Pictographic}️‍]+/u); ico = m ? m[0] : "•"; }
    if (!lbl) lbl = (src.getAttribute("title") || src.textContent || "").replace(/[\p{Extended_Pictographic}️‍]/gu, "").trim();
    t.innerHTML = '<span class="sn-tile-ico"></span><span class="sn-tile-lbl"></span>';
    t.querySelector(".sn-tile-ico").textContent = ico;
    t.querySelector(".sn-tile-lbl").textContent = lbl;
    var b = src.querySelector(".al-badge, .ath52-badge");
    if (b && b.textContent.trim() && getComputedStyle(b).display !== "none") {
      var bd = document.createElement("span"); bd.className = "sn-tile-badge"; bd.textContent = b.textContent.trim(); t.appendChild(bd);
    }
    t.addEventListener("click", function () { haptic(); closeSheet(); src.click(); });
    return t;
  }

  function openSheet() {
    fillSheet();
    sheet.classList.add("open");
    document.documentElement.classList.add("sn-sheet-open");
    var m = bar.querySelector('[data-tab="__more"]'); if (m) m.setAttribute("aria-expanded", "true");
  }
  function closeSheet() {
    if (!sheet || !sheet.classList.contains("open")) return;
    sheet.classList.remove("open");
    document.documentElement.classList.remove("sn-sheet-open");
    var m = bar.querySelector('[data-tab="__more"]'); if (m) m.setAttribute("aria-expanded", "false");
    var p = sheet.querySelector(".sn-sheet-panel"); if (p) p.style.transform = "";
  }
  function toggleSheet() { if (sheet.classList.contains("open")) closeSheet(); else openSheet(); }

  // drag the sheet down to dismiss it
  function enableSwipeDown(panel) {
    var y0 = null, dy = 0;
    panel.addEventListener("touchstart", function (e) {
      var body = panel.querySelector(".sn-sheet-body");
      if (body && body.scrollTop > 0 && !e.target.closest(".sn-sheet-grip")) { y0 = null; return; }
      y0 = e.touches[0].clientY; dy = 0; panel.style.transition = "none";
    }, { passive: true });
    panel.addEventListener("touchmove", function (e) {
      if (y0 === null) return;
      dy = Math.max(0, e.touches[0].clientY - y0);
      panel.style.transform = "translateY(" + dy + "px)";
    }, { passive: true });
    panel.addEventListener("touchend", function () {
      if (y0 === null) return;
      panel.style.transition = "";
      if (dy > 90) closeSheet(); else panel.style.transform = "";
      y0 = null;
    });
  }

  function apply() {
    if (MQ.matches) { build(); document.documentElement.classList.add("sn-mobile"); syncActive(); }
    else { document.documentElement.classList.remove("sn-mobile"); closeSheet(); }
  }
  if (MQ.addEventListener) MQ.addEventListener("change", apply); else if (MQ.addListener) MQ.addListener(apply);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", apply); else apply();

  // installed as an app (home-screen icon) → tag the root so CSS can use the full screen
  try {
    var standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (standalone) document.documentElement.classList.add("sn-standalone");
  } catch (e) {}
})();
