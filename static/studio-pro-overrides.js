/* Toon Studio — PiP controls (collapse / expand + zoom)
 *
 * Loaded as an external file so the page CSP (script-src 'self') allows it.
 * Design notes:
 *  - The controls are hit-tested on `pointerdown` at the document capture
 *    phase. That keeps them working even when another layer (canvas, agent
 *    sheet, ...) swallows the normal click, and even if the nodes are
 *    re-rendered.
 *  - No pointerup/click double binding: one physical tap must toggle once.
 *  - Zoom buttons are always visible while the preview is expanded, so the
 *    controls are discoverable (no hidden "tap the preview first" step).
 */
try {
(function () {
  "use strict";

  var lastAction = 0;
  var lastPointer = 0;

  function store() {
    return (window.__toon && window.__toon.viewportStore) || null;
  }

  /* Some WebViews deliver pointerdown and touchstart for the same physical
     tap (and click after both). A short guard keeps each tap single-shot. */
  function recentlyHandled(ms) {
    return Date.now() - lastPointer < (ms || 600);
  }

  function readZoom() {
    var s = store();
    if (!s || typeof s.subscribe !== "function") return 1.8;
    var v = 1.8;
    try {
      var un = s.subscribe(function (st) {
        if (st && typeof st.pipZoom === "number" && isFinite(st.pipZoom)) v = st.pipZoom;
      });
      if (typeof un === "function") un();
    } catch (e) {
      /* ignore broken stores */
    }
    return v || 1.8;
  }

  function setZoom(z) {
    var s = store();
    z = Math.min(3, Math.max(0.2, Math.round(z * 100) / 100));
    if (s) {
      try {
        if (typeof s.setPIPZoom === "function") s.setPIPZoom(z);
        else if (typeof s.setPipZoom === "function") s.setPipZoom(z);
      } catch (e) {
        /* ignore */
      }
    }
    syncZoom();
  }

  function syncZoom() {
    var pct = document.getElementById("pip-pct");
    if (!pct) return;
    var p = Math.max(5, Math.round((readZoom() / 1.8) * 100));
    pct.textContent = p + "%";
  }

  function pipEl() {
    return document.getElementById("pip");
  }

  function isCollapsed() {
    var pip = pipEl();
    return !!(pip && pip.classList.contains("collapsed"));
  }

  function setCollapsed(collapsed) {
    var pip = pipEl();
    if (!pip) return;
    pip.classList.toggle("collapsed", collapsed);
    var arrow = document.getElementById("pip-arrow");
    if (arrow) arrow.setAttribute("aria-expanded", String(!collapsed));
    // The stylesheet owns the collapsed geometry (28x28 card). Only keep an
    // inline fallback for the preview body, in case the CSS is stale.
    var frame = pip.querySelector(".pip-frame");
    if (frame) {
      try {
        frame.style.setProperty("display", collapsed ? "none" : "", "important");
      } catch (e) {
        frame.style.display = collapsed ? "none" : "";
      }
    }
  }

  function toggle() {
    var now = Date.now();
    if (now - lastAction < 120) return;
    lastAction = now;
    setCollapsed(!isCollapsed());
  }

  function rectOf(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    return el.getBoundingClientRect();
  }

  function inRect(r, x, y, pad) {
    if (!r || (r.width === 0 && r.height === 0)) return false;
    pad = pad || 0;
    return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  }

  /* Returns "toggle" | "in" | "out" | null for a viewport point. */
  function hitAt(x, y) {
    var a = rectOf(document.getElementById("pip-arrow"));
    // The handle's own box wins, so a tap on it never zooms by accident.
    if (a && inRect(a, x, y, 0)) return "toggle";
    // Zoom buttons live in the PiP header bar, just left of the collapse
    // handle (padding kept small so they never steal the handle's taps).
    if (!isCollapsed()) {
      if (inRect(rectOf(document.getElementById("pip-plus")), x, y, 4)) return "in";
      if (inRect(rectOf(document.getElementById("pip-minus")), x, y, 4)) return "out";
    }
    if (a) {
      // Then a slightly padded handle area (outwards only) for easy taps.
      var pad = {
        left: a.left,
        top: a.top - 8,
        right: a.right + 8,
        bottom: a.bottom + 8,
        width: a.width,
        height: a.height
      };
      if (inRect(pad, x, y, 0)) return "toggle";
    }
    return null;
  }

  function act(hit) {
    if (hit === "toggle") toggle();
    else if (hit === "in") setZoom(readZoom() + 0.2);
    else if (hit === "out") setZoom(readZoom() - 0.2);
  }

  /* Capture-phase pointerdown: works even when a layer covers the buttons. */
  function onPointerDown(ev) {
    if (ev.isPrimary === false) return;
    if (typeof ev.button === "number" && ev.button !== 0) return;
    var x = ev.clientX;
    var y = ev.clientY;
    if (typeof x !== "number" || typeof y !== "number") return;
    var hit = hitAt(x, y);
    if (!hit) return;
    lastPointer = Date.now();
    ev.preventDefault();
    ev.stopPropagation();
    act(hit);
  }

  /* Fallback for environments without Pointer Events (skipped when a
     pointerdown for the same tap was already handled). */
  function onTouchStart(ev) {
    if (recentlyHandled(600)) return;
    var t = ev.touches && ev.touches[0];
    if (!t) return;
    var hit = hitAt(t.clientX, t.clientY);
    if (!hit) return;
    lastPointer = Date.now();
    ev.preventDefault();
    ev.stopPropagation();
    act(hit);
  }

  /* Fallback click binding (also makes the buttons work with keyboards). */
  function onClick(ev) {
    if (recentlyHandled(600)) return; // already handled by pointerdown/touchstart
    var t = ev.target;
    var el = t && t.nodeType === 3 ? t.parentElement : t;
    if (!el || !el.closest) return;
    var btn = el.closest("#pip-arrow, #pip-plus, #pip-minus");
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (btn.id === "pip-arrow") toggle();
    else if (btn.id === "pip-plus") setZoom(readZoom() + 0.2);
    else if (btn.id === "pip-minus") setZoom(readZoom() - 0.2);
  }

  function init() {
    var pip = pipEl();
    if (!pip) return; // markup is not the PiP build; nothing to wire up

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("touchstart", onTouchStart, { capture: true, passive: false });
    document.addEventListener("click", onClick, true);

    // Keep the readout in sync with the viewport store.
    var s = store();
    if (s && typeof s.subscribe === "function") {
      try {
        s.subscribe(function () {
          syncZoom();
        });
      } catch (e) {
        /* ignore */
      }
    }

    syncZoom();
    var arrow = document.getElementById("pip-arrow");
    if (arrow) arrow.setAttribute("aria-expanded", String(!isCollapsed()));
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
} catch (e) { console.error('[override]', e); }

/* =========================================================================
   Technical theme helpers (charcoal + electric yellow)
   - viewport clear colour: old blue-black default -> #141519
   - camera preset buttons keep a yellow active state (visual only)
   - yellow timeline progress scrubber next to the ANIMATE badge
   Append-only: no bundle node is moved or removed.
   ========================================================================= */
try {
(function () {
  "use strict";

  /* 1. viewport background ------------------------------------------------ */
  var bgTries = 0;
  function applyViewportBg() {
    var engine = window.__lookEngine;
    if (engine && engine.state && typeof engine.state.bgColor === "string") {
      if (String(engine.state.bgColor).toLowerCase() === "#0d0f14") {
        engine.state.bgColor = "#141519";
      }
      return;
    }
    if (++bgTries < 60) setTimeout(applyViewportBg, 250);
  }

  /* 2. selection highlight: the engine passes its teal constant through
     uniform3f every frame. Remap only that exact triple to electric yellow
     so picked objects/edges get a yellow wireframe without touching the
     bundle or any other uniform. ---------------------------------------- */
  function tintSelection() {
    var protos = [];
    if (window.WebGL2RenderingContext) protos.push(window.WebGL2RenderingContext.prototype);
    if (window.WebGLRenderingContext) protos.push(window.WebGLRenderingContext.prototype);
    for (var i = 0; i < protos.length; i++) {
      (function (P) {
        if (!P || P.__twSelectionTint || typeof P.uniform3f !== "function") return;
        var orig = P.uniform3f;
        P.uniform3f = function (loc, x, y, z) {
          if (
            typeof x === "number" && typeof y === "number" && typeof z === "number" &&
            x > 0.2 && x < 0.28 && y > 0.8 && y < 0.9 && z > 0.6 && z < 0.72
          ) {
            x = 0.918; // #EAB308
            y = 0.702;
            z = 0.031;
          }
          return orig.call(this, loc, x, y, z);
        };
        P.__twSelectionTint = true;
      })(protos[i]);
    }
  }

  /* 3. camera presets: keep the last preset highlighted ------------------- */
  function wireCameraPresets() {
    var btns = document.querySelectorAll("[data-cam-preset]");
    if (!btns.length) return;
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        if (btn.dataset.twActive === "1") return;
        btn.dataset.twActive = "1";
        btn.addEventListener("click", function () {
          for (var j = 0; j < btns.length; j++) btns[j].classList.remove("on");
          btn.classList.add("on");
        });
      })(btns[i]);
    }
  }

  function boot() {
    tintSelection();
    applyViewportBg();
    wireCameraPresets();
  }

  tintSelection();

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
} catch (e) { console.error('[override]', e); }

/* Local-only layout measurement for ?diag=1. Posts the real on-screen boxes
   to the debug listener on 4180 so the panel/viewport split can be diagnosed
   without a screenshot. Never runs in normal use. */
try {
(function () {
  'use strict';
  if (!/[?&]diag=1/.test(location.search || '')) return;
  function post(tag) {
    try {
      var ids = ['cv', 'dock', 'dock-topbar', 'dock-resize', 'action-panel', 'rail', 'pip', 'topbar', 'sh'];
      var rootStyle = getComputedStyle(document.documentElement);
      var out = {
        tag: tag, iw: window.innerWidth, ih: window.innerHeight,
        apH: rootStyle.getPropertyValue('--ap-h').trim(),
        dh: rootStyle.getPropertyValue('--dh').trim()
      };
      ids.forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        var r = el.getBoundingClientRect();
        var s = getComputedStyle(el);
        out[id] = {
          t: Math.round(r.top), b: Math.round(r.bottom),
          w: Math.round(r.width), h: Math.round(r.height),
          display: s.display
        };
      });
      var vp = document.querySelector('.view-presets');
      if (vp) {
        var r = vp.getBoundingClientRect();
        out.viewPresets = { t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      }
      fetch('http://127.0.0.1:4180/look', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(out)
      }).catch(function () {});
    } catch (e) { /* ignore */ }
  }
  function start() {
    post('layout-0');
    setTimeout(function () { post('layout-1'); }, 800);
    setTimeout(function () { post('layout-2'); }, 2200);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
} catch (e) { console.error('[override]', e); }

/* Local-only DOM inspector for ?inspect=1. Lists every visible control with
   its on-screen box so a screenshot can be diagnosed without image input. */
try {
(function () {
  'use strict';
  if (!/[?&](inspect=1|diag=1)/.test(location.search || '')) return;
  var selectors = [
    '#cv', '#pip', '#rail', '#topbar', '#dock',
    '#dock-topbar', '#dock-topbar *',
    '#timelineSlot', '#action-panel',
    '#sh', '#sh *',
    '#agent-bar-wrap', '#agent-bar-wrap > *',
    '.view-presets', '.view-presets > *',
    '#action-panel button', '#action-panel a', '#action-panel [role="button"]', '#action-panel input',
    '#dock-topbar button'
  ];
  function clean(v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 90); }
  function collect() {
    try {
      var out = {
        url: location.href,
        iw: window.innerWidth, ih: window.innerHeight,
        bodyCls: clean(document.body.className),
        dockCls: clean((document.getElementById('dock') || {}).className),
        nodes: []
      };
      var seen = new Set();
      selectors.forEach(function (sel) {
        Array.prototype.forEach.call(document.querySelectorAll(sel), function (el) {
          if (seen.has(el)) return;
          seen.add(el);
          var s = getComputedStyle(el), r = el.getBoundingClientRect();
          if (r.width < 3 || r.height < 3 || s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return;
          out.nodes.push({
            tag: el.tagName.toLowerCase(),
            id: clean(el.id),
            cls: clean(typeof el.className === 'string' ? el.className : ''),
            txt: clean(el.textContent || el.value || el.getAttribute('aria-label') || el.title),
            title: clean(el.title),
            l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
            z: s.zIndex,
            bg: clean(s.backgroundColor)
          });
        });
      });
      out.nodes.sort(function (a, b) { return a.t - b.t || a.l - b.l; });
      out.count = out.nodes.length;
      fetch('http://127.0.0.1:4180/inspect', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out)
      }).catch(function () {});
    } catch (e) {
      fetch('http://127.0.0.1:4180/inspect', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: String(e) })
      }).catch(function () {});
    }
  }
  function start() { collect(); setTimeout(collect, 2500); setTimeout(collect, 5000); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
} catch (e) { console.error('[override]', e); }

/* Local-only timeline geometry report for ?kf=1. Posts the exact pixels of the
   yellow centre playhead, the ruler ticks, the clip box and every keyframe
   diamond so the time-to-pixel formula can be compared against the header
   readout without a screenshot. Never runs in normal use. */
try {
(function () {
  'use strict';
  if (!/[?&]kf=1/.test(location.search || '')) return;
  function num(v) { return Math.round(v * 100) / 100; }
  /* Convenience analysis: the time the yellow centre line shows, how far each
     key diamond is from it, and the closest labelled tick. Makes the formula
     comparison a one-glance number instead of mental subtraction. */
  function enrich(d) {
    if (d == null || d.playheadX == null || !d.pps) return d;
    d.tAtPh = d.contentL != null ? Math.round((d.playheadX - d.contentL) / d.pps * 1000) / 1000 : null;
    d.keyDelta = (d.keys || []).map(function (k) { return Math.round((k.x - d.playheadX) * 100) / 100; });
    var best = null;
    (d.ticks || []).forEach(function (t) {
      if (t.txt === '•' || !t.txt) return;
      var dist = Math.abs(t.x - d.playheadX);
      if (!best || dist < best.d) best = { d: Math.round(dist), txt: t.txt, x: t.x };
    });
    if (best) d.tickNear = best;
    return d;
  }

  function snap(tl, store) {
    try {
      var sc = document.getElementById('tl-scroller');
      var body = document.getElementById('tl-body');
      var inner = document.getElementById('tl-inner');
      var content = document.getElementById('tl-content');
      var ruler = document.getElementById('tl-ruler');
      var rows = document.getElementById('tl-rows');
      var ph = document.getElementById('tl-playhead');
      var tt = document.getElementById('tt');
      if (!sc || !body) return { tag: store, missing: true };
      var pps = tl.pxPerSecond;
      var phR = ph ? ph.getBoundingClientRect() : null;
      var cR = content ? content.getBoundingClientRect() : null;
      var inR = inner ? inner.getBoundingClientRect() : null;
      var scR = sc.getBoundingClientRect();
      var out = {
        tag: store,
        pps: pps,
        scrollLeft: num(sc.scrollLeft),
        clientW: num(sc.clientWidth),
        scrollW: num(sc.scrollWidth),
        currentTime: num(tl.currentTime),
        frameRate: tl.frameRate,
        frame: Math.round(tl.currentTime * tl.frameRate),
        timeFromScroll: num(sc.scrollLeft / pps),
        headerTxt: tt ? (tt.textContent || '').replace(/\s+/g, ' ').trim() : null,
        /* Animate-entry + Freeze diagnostic state (stable28). */
        editMode: !!(function () { try { return window.__toon.scene().editMode; } catch (e) { return null; } })(),
        elementMode: (function () { try { return window.__toon.scene().elementMode; } catch (e) { return null; } })(),
        trackFilter: window.__animEngine && window.__animEngine.state ? window.__animEngine.state.trackFilter : null,
        soloTrackId: window.__animEngine && window.__animEngine.state ? window.__animEngine.state.soloTrackId : null,
        freezeApplying: Boolean(window.__freezeApplying),
        scrubbing: Boolean(window.__tlScrubbing),
        objCount: (function () { try { return window.__toon.scene().objects.length; } catch (e) { return null; } })(),
        selectedId: (function () { try { return window.__toon.scene().selectedId; } catch (e) { return null; } })(),
        timelineOpen: !!(document.getElementById('timelineSlot') || {}).className &&
          String((document.getElementById('timelineSlot') || {}).className).indexOf('open') >= 0,
        rowsChildren: document.getElementById('tl-rows') ? document.getElementById('tl-rows').children.length : null,
        visibleKeys: document.querySelectorAll('.tl-key').length,
        visibleRows: document.querySelectorAll('[data-row-obj]').length,
        bodyH: body ? Math.round(body.getBoundingClientRect().height) : null,
        rowsH: rows ? Math.round(rows.getBoundingClientRect().height) : null,
        firstRowH: rows && rows.firstElementChild ? Math.round(rows.firstElementChild.getBoundingClientRect().height) : null,
        selectedRowVisible: (function () {
          try {
            var id = window.__toon.scene().selectedId;
            return !!(id && rows && rows.querySelector('[data-row-obj="' + id + '"]'));
          } catch (e) { return null; }
        })(),
        bodyL: num(scR.left), bodyW: num(scR.width),
        innerL: num(inR ? inR.left : -1), innerPadL: inner ? getComputedStyle(inner).paddingLeft : null,
        contentL: num(cR ? cR.left : -1), contentW: num(cR ? cR.width : -1),
        playheadX: phR ? num(phR.left + phR.width / 2) : null,
        playheadInside: ph ? ph.parentNode.id || ph.parentNode.className : null,
        /* time value whose pixels land exactly on the yellow line */
        timeUnderPlayhead: phR && cR ? num((phR.left + phR.width / 2 - cR.left) / pps) : null,
        timeUnderPlayheadVsScroll: null,
        ticks: [],
        keys: [],
        clips: []
      };
      if (out.timeUnderPlayhead !== null) {
        out.timeUnderPlayheadVsScroll = num(out.timeUnderPlayhead - sc.scrollLeft / pps);
      }
      if (ruler) {
        Array.prototype.forEach.call(ruler.children, function (el) {
          var r = el.getBoundingClientRect();
          if (el.className !== 'tl-tick' && el.className !== 'tl-dot') return;
          if (r.left < scR.left - 40 || r.left > scR.right + 40) return;
          out.ticks.push({
            cls: el.className, txt: (el.textContent || '').trim(),
            x: num(r.left + r.width / 2),
            impliedT: num((r.left + r.width / 2 - cR.left) / pps)
          });
        });
      }
      if (rows) {
        Array.prototype.forEach.call(rows.querySelectorAll('.tl-key'), function (el) {
          var r = el.getBoundingClientRect();
          out.keys.push({
            t: num(parseFloat(el.getAttribute('data-tl-key-t')) || 0),
            cssLeft: el.style.left,
            x: num(r.left + r.width / 2),
            impliedT: num((r.left + r.width / 2 - cR.left) / pps)
          });
        });
        Array.prototype.forEach.call(rows.querySelectorAll('.tl-clip'), function (el) {
          var r = el.getBoundingClientRect();
          out.clips.push({
            start: num(parseFloat(el.getAttribute('data-range-start')) || 0),
            end: num(parseFloat(el.getAttribute('data-range-end')) || 0),
            cssLeft: el.style.left,
            x0: num(r.left)
          });
        });
      }
      return enrich(out);
    } catch (e) { return { tag: 'kf', error: String(e) }; }
  }
  function post(tl, tag) {
    var payload;
    try {
      payload = snap(tl || {}, tag);
    } catch (e) {
      payload = { tag: tag, snapError: String(e) };
    }
    try {
      fetch('http://127.0.0.1:4180/kf', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(function () {});
    } catch (e) { /* ignore */ }
  }
  function tl() { try { return window.__toon && window.__toon.timeline ? window.__toon.timeline() : null; } catch (e) { return null; } }
  function start() {
    post(null, 'kf-boot');
    var n = 0;
    var tick = setInterval(function () {
      post(tl(), 'auto-' + (n++));
      if (n > 40) clearInterval(tick);
    }, 700);
    ['pointerdown', 'pointerup'].forEach(function (ev) {
      document.addEventListener(ev, function (e) {
        if (e.target && e.target.closest && e.target.closest('#tl-btn-add-key')) post(tl(), 'pre-addkey');
        if (e.target && e.target.closest && e.target.closest('#tl-ruler')) post(tl(), 'ruler-' + ev);
      }, true);
    });
    var sc = document.getElementById('tl-scroller');
    if (sc) sc.addEventListener('scroll', function () { post(tl(), 'scroll'); }, { passive: true });
    autoProbe();
  }

  /* ?kf=1 only: switch to Animate, park the playhead at 1.30s by scrolling,
     add a keyframe and report where the yellow line and the new diamond each
     ended up. This is the reproduction of the reported bug, measured. */
  function autoProbe() {
    var step = 0;
    function send(tag, extra) {
      try {
        var s = snap(tl() || {}, tag);
        Object.keys(extra || {}).forEach(function (k) { s[k] = extra[k]; });
        fetch('http://127.0.0.1:4180/kf', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(s)
        }).catch(function () {});
      } catch (e) {
        fetch('http://127.0.0.1:4180/kf', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tag: tag, error: String(e) })
        }).catch(function () {});
      }
    }
    function click(tab) {
      var b = document.querySelector('#sh [data-main-tab="' + tab + '"]') ||
              document.querySelector('[data-main-tab="' + tab + '"]');
      if (b) b.click();
    }
    function run() {
      var s = tl();
      if (!s) { if (step++ < 20) setTimeout(run, 400); else send('probe-no-timeline'); return; }
      var store = window.__toon.scene();
      if (store && store.objects.length === 0 && window.__toon.sceneStore && window.__toon.sceneStore.addPrimitive) {
        try { window.__toon.sceneStore.addPrimitive('cube', [0, 0.5, 0]); } catch (e) {}
        store = window.__toon.scene();
      }
      var objs = store ? store.objects.length : -1;
      click('Animate');
      setTimeout(function () {
        try {
          var s2 = window.__toon.scene();
          var first = s2 && s2.objects && s2.objects[0];
          if (first && s2.selectedId !== first.id && window.__toon.sceneStore) window.__toon.sceneStore.selectObject(first.id);
        } catch (e) {}
        var sc = document.getElementById('tl-scroller');
        var pps = s.pxPerSecond;
        /* Reproduce: scroll so the playhead reads 1.30s (F39 @30fps). */
        var targetT = 1.3;
        if (sc) { sc.scrollLeft = targetT * pps; }
        setTimeout(function () {
          send('probe-scrolled', {
            targetT: targetT,
            objCount: objs,
            scrollLeftAfter: sc ? sc.scrollLeft : -1,
            inScroll: sc ? Math.round(sc.scrollLeft) : -1
          });
          var before = document.querySelectorAll('.tl-key').length;
          try {
            if (window.__animEngine && window.__animEngine.insertSmartKeyframe) {
              window.__animEngine.insertSmartKeyframe();
            }
          } catch (e) {
            send('probe-insert-error', { err: String(e) });
          }
          setTimeout(function () {
            var s2 = tl();
            var after = document.querySelectorAll('.tl-key').length;
            var snap2 = snap(s2 || {}, 'probe-after-insert');
            snap2.keysBefore = before;
            snap2.keysAfter = after;
            snap2.targetT = targetT;
            snap2.objCount = objs;
            try {
              fetch('http://127.0.0.1:4180/kf', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(snap2)
              }).catch(function () {});
            } catch (e) { /* ignore */ }
          }, 700);
        }, 600);
      }, 900);
    }
    setTimeout(function () { run(); setTimeout(scenarios, 4200); }, 2500);
  }

  /* ?kf=1 only: after the plain insert check, exercise zoom, ruler scrub and a
     frame-rate change so a formula divergence shows up as a non-zero keyDelta
     or tAtPh mismatch instead of needing a screenshot. */
  function scenarios() {
    var step = 0;
    function post2(tag, extra) {
      var payload;
      try { payload = snap(tl() || {}, tag); } catch (e) { payload = { tag: tag, error: String(e) }; }
      Object.keys(extra || {}).forEach(function (k) { payload[k] = extra[k]; });
      try {
        fetch('http://127.0.0.1:4180/kf', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).catch(function () {});
      } catch (e) { /* ignore */ }
    }
    function nudgeScroll() {
      var sc = document.getElementById('tl-scroller');
      if (sc) sc.scrollLeft = sc.scrollLeft + 0.01;
    }
    function chain() {
      var s = tl();
      if (!s) return;
      var sc = document.getElementById('tl-scroller');
      if (step === 0) {
        step = 1;
        var zi = document.getElementById('tl-btn-zoom-in');
        if (zi) { zi.click(); zi.click(); zi.click(); }
        setTimeout(function () {
          if (sc) sc.scrollLeft = 1.3 * s.pxPerSecond;
          setTimeout(function () {
            var b = document.getElementById('tl-btn-add-key');
            if (b) b.click();
            setTimeout(function () {
              post2('sc-zoom', { ppsNow: s.pxPerSecond, zoomedIn: 3 });
              chain();
            }, 500);
          }, 350);
        }, 350);
      } else if (step === 1) {
        step = 2;
        /* drag the ruler sideways by 80px and check header vs centre line */
        var ruler = document.getElementById('tl-ruler');
        var body = document.getElementById('tl-body');
        var ph = document.getElementById('tl-playhead');
        var x0 = ph ? ph.getBoundingClientRect().left + 30 : 200;
        var y0 = ruler ? ruler.getBoundingClientRect().top + 8 : 80;
        if (ruler && body) {
          ruler.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x0, clientY: y0, pointerId: 7, isPrimary: true, pointerType: 'touch' }));
          window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x0 + 80, clientY: y0, pointerId: 7, isPrimary: true, pointerType: 'touch' }));
          window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x0 + 80, clientY: y0, pointerId: 7, isPrimary: true, pointerType: 'touch' }));
        }
        setTimeout(function () { post2('sc-ruler-drag', { draggedPx: 80 }); chain(); }, 500);
      } else if (step === 2 || step === 3) {
        var fps = step === 2 ? 60 : 24;
        step = step + 1;
        try { s.setFrameRate(fps); } catch (e) { post2('sc-fps-error', { err: String(e), fps: fps }); }
        nudgeScroll();
        setTimeout(function () {
          post2('sc-fps-' + fps, { fps: s.frameRate, headerTxt: (document.getElementById('tt') || {}).textContent });
          if (step < 4) chain();
        }, 350);
      } else if (step === 4) {
        step = 5;
        var chip = document.querySelector('[data-main-tab="Animate"]');
        if (chip) chip.click();
        setTimeout(function () {
          var scene = window.__toon && window.__toon.scene ? window.__toon.scene() : null;
          var obj = scene && scene.objects ? scene.objects[0] : null;
          if (obj && scene.selectObject) scene.selectObject(obj.id);
          var before = document.querySelectorAll('.tl-key').length;
          var fb = document.getElementById('tl-act-freeze');
          if (fb) fb.click();
          setTimeout(function () {
            post2('sc-freeze', {
              beforeKeys: before,
              afterKeys: document.querySelectorAll('.tl-key').length,
              freezeApplying: Boolean(window.__freezeApplying)
            });
          }, 500);
        }, 500);
      }
    }
    setTimeout(chain, 400);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
} catch (e) { console.error('[override]', e); }

/* Remember the active main tab on the dock so CSS can keep each tab's own
   panel without touching the bundle. The bottom chip strip is the source of
   truth; it is rebuilt by the app whenever the tab changes. */
try {
(function () {
  'use strict';
  function sync() {
    var dock = document.getElementById('dock');
    var sh = document.getElementById('sh');
    if (!dock || !sh) return;
    var chip = sh.querySelector('.chip.on[data-main-tab]') || sh.querySelector('[data-main-tab].on');
    var tab = chip ? chip.getAttribute('data-main-tab') : '';
    if (dock.getAttribute('data-sec') !== tab) dock.setAttribute('data-sec', tab);
  }
  function start() {
    sync();
    var sh = document.getElementById('sh');
    if (!sh || !window.MutationObserver) return;
    new MutationObserver(sync).observe(sh, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
} catch (e) { console.error('[override]', e); }

/* CONTENT-FIT DOCK RESIZE.
 *
 * The bundle clamps its own drag to 46vh and Jo()/Wt() re-render fresh inline
 * max-heights. More importantly, forcing a fixed height on #dock made its flex
 * children grow past their content, leaving a black band under the buttons.
 * This capture-phase handler owns the #dock-resize gesture and writes only a
 * max-height to the INNER scroll region: the action panel on normal tabs, the
 * timeline tracks in Animate. #dock itself stays height:auto, so it always
 * hugs its content. #tl-resize keeps the bundle handler. */
try {
(function () {
  'use strict';
  var root = document.documentElement;
  var raf = 0;
  var drag = null;

  function el(id) { return document.getElementById(id); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function scheduleDockHeight() {
    if (!raf) raf = requestAnimationFrame(syncDockHeight);
  }
  function syncDockHeight() {
    raf = 0;
    var dock = el('dock');
    var app = el('app');
    if (!dock) return;
    var h = Math.max(40, Math.round(dock.getBoundingClientRect().height));
    try {
      if (app) app.style.setProperty('--dh', h + 'px');
      root.style.setProperty('--dh', h + 'px');
    } catch (e) { /* ignore */ }
  }

  /* Which inner element grows/shrinks with the grabber. */
  function region() {
    var slot = el('timelineSlot');
    if (slot && slot.classList.contains('open')) return slot;
    return el('action-panel');
  }

  function applyMax(v) {
    var value = Math.round(v) + 'px';
    root.style.setProperty('--dock-scroll-max', value);
    root.classList.add('dock-custom-sized');
    window.__dockCustomHeight = Math.round(v);
    scheduleDockHeight();
  }

  function clearMax() {
    root.classList.remove('dock-custom-sized');
    root.style.removeProperty('--dock-scroll-max');
    window.__dockCustomHeight = null;
    scheduleDockHeight();
  }

  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var v = clamp(drag.startMax + drag.y - e.clientY, drag.min, drag.max);
    if (v === drag.last) return;
    drag.last = v;
    applyMax(v);
  }

  function end(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    try { drag.grab.releasePointerCapture(drag.id); } catch (err) { /* ignore */ }
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', end, true);
    var finalMax = drag.last;
    drag = null;
    root.classList.remove('dock-resizing');
    if (finalMax != null) applyMax(finalMax);
    if (raf) { cancelAnimationFrame(raf); syncDockHeight(); }
  }

  function begin(e) {
    var grab = el('dock-resize');
    if (!grab || !e.target || !e.target.closest || !e.target.closest('#dock-resize')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    var dock = el('dock');
    if (!dock || dock.classList.contains('collapsed') ||
        dock.classList.contains('agent-fullscreen-active')) return;

    e.preventDefault();
    e.stopImmediatePropagation(); // bundle's clamped handler must not run
    try { grab.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }

    var target = region();
    var stored = parseFloat(root.style.getPropertyValue('--dock-scroll-max'));
    var startMax = isFinite(stored)
      ? stored
      : (target ? Math.round(target.getBoundingClientRect().height) : 120);
    /* Leave room for topbar 26 + strip 46 + tabs 44 + safe area; the dock's
       own 62vh cap is the final guard against covering the top bar / PiP. */
    var min = 40;
    var max = Math.max(min, Math.round(window.innerHeight * 0.62) - 130);
    drag = {
      id: e.pointerId,
      grab: grab,
      y: e.clientY,
      startMax: startMax,
      last: startMax,
      min: min,
      max: max
    };
    root.classList.add('dock-resizing');
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  }

  /* #tl-resize belongs to the bundle; just drop expensive effects for it. */
  function lightDown(e) {
    if (e.target && e.target.closest && e.target.closest('#tl-resize')) {
      root.classList.add('dock-resizing');
    }
  }
  function lightUp() { if (!drag) root.classList.remove('dock-resizing'); }

  document.addEventListener('pointerdown', begin, true);
  document.addEventListener('pointerdown', lightDown, true);
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
    document.addEventListener(type, lightUp, true);
  });
  window.addEventListener('blur', function () { end(null); lightUp(); });

  /* The chevron is the explicit opt-out: collapse/expand drops the lock. */
  var chevron = el('dock-btn-collapse');
  if (chevron) chevron.addEventListener('click', clearMax, true);
  window.__clearDockCustomHeight = clearMax;
})();
} catch (e) { console.error('[override]', e); }

/* ===========================================================================
   ANIMATE DOPE-SHEET WATCHDOG
   Symptom it guards against: the Animate tab is open, #tl-body paints its black
   background and the yellow centre playhead, but #tl-rows is empty because the
   bundle renderer bailed out (closed timeline flag, a stuck scrub flag, or an
   exception thrown while drawing the ruler). Nothing here touches a healthy
   timeline: it only acts when the row list has no [data-row-obj] child.
   ========================================================================= */
try {
(function () {
  'use strict';
  var lastSig = '';
  function rowsEl() { return document.getElementById('tl-rows'); }
  function hasRows() {
    var r = rowsEl();
    return !!(r && r.querySelector('[data-row-obj]'));
  }
  function tlStore() { try { return window.__toon.timeline(); } catch (e) { return null; } }
  function scStore() { try { return window.__toon.scene(); } catch (e) { return null; } }

  /* "Some row exists" is not enough: the selected 3D object must own a track
     even while its keyframes array is still empty (the first-key home). */
  function selectedRow() {
    var r = rowsEl(), sc = scStore();
    if (!r || !sc || !sc.selectedId) return null;
    var found = r.querySelectorAll('[data-row-obj]');
    for (var i = 0; i < found.length; i++) {
      if (found[i].getAttribute('data-row-obj') === sc.selectedId) return found[i];
    }
    return null;
  }

  /* One scale everywhere: (keyTime - clipStart) * pxPerSecond. The key layer
     is anchored to the clip's left edge, so no label/trim/row offset can
     shift a diamond. Re-apply after every render so keys stay on the rod. */
  function keyLeft(t, clipStart, tl) {
    return ((Number(t) || 0) - (Number(clipStart) || 0)) * (Number(tl.pxPerSecond) || 48);
  }
  function alignKeys() {
    var tl = tlStore(), rows = rowsEl();
    if (!tl || !rows) return;
    rows.querySelectorAll('[data-tl-key-obj]').forEach(function (el) {
      var t = Number(el.getAttribute('data-tl-key-t'));
      var start = Number(el.getAttribute('data-tl-key-start') || 0);
      if (!isFinite(t)) return;
      var left = keyLeft(t, start, tl) + 'px';
      /* No-op writes force a style recalc every watchdog tick, which shows up
         as jank while panning on a phone. Only touch the DOM when it moved. */
      if (el.style.left !== left) el.style.left = left;
    });
  }

  /* The yellow rod is fixed at the centre of #tl-scroller. Give #tl-inner an
     explicit half-viewport gutter so frame 0 starts on that rod at scrollLeft
     0, and frame f lands at viewportWidth/2 + f*ppf - scrollLeft. 50% CSS
     padding is kept as the no-JS fallback; the px value is authoritative and
     tracks resize immediately. */
  var lastGutterW = -1;
  function syncCentreGutter() {
    var sc = document.getElementById('tl-scroller'), inner = document.getElementById('tl-inner');
    if (!sc || !inner) return;
    var w = sc.clientWidth || window.innerWidth || 0;
    if (!w) return;
    /* clientWidth forces a layout; only re-read when the width can have
       changed, otherwise the watchdog makes the whole app feel laggy. */
    if (w === lastGutterW && inner.style.paddingLeft) return;
    lastGutterW = w;
    var half = (Math.round((w / 2) * 100) / 100) + 'px';
    if (inner.style.paddingLeft !== half) inner.style.paddingLeft = half;
    if (inner.style.paddingRight !== half) inner.style.paddingRight = half;
  }

  /* #tl-rows is horizontally scrollable on mobile (overflow-x:auto). If a
     swipe scrolls it instead of the shared #tl-scroller, the diamonds would
     move left of the ruler ticks. Fold that delta into the scroller so both
     stay on exactly the same scrollLeft. */
  var rowsScrollSynced = false;
  function attachScrollSync() {
    var rows = rowsEl(), sc = document.getElementById('tl-scroller');
    if (!rows || !sc || rowsScrollSynced) return;
    rowsScrollSynced = true;
    rows.addEventListener('scroll', function () {
      var d = rows.scrollLeft;
      if (!d) return;
      sc.scrollLeft += d;
      rows.scrollLeft = 0;
    }, { passive: true });
  }

  /* Last-resort renderer: same coordinate space as the ruler, i.e. a key is
     placed at `(keyTime - clipStart) * pxPerSecond` inside a clip-anchored
     key layer. */
  function fallback() {
    var rows = rowsEl(), tl = tlStore(), sc = scStore();
    if (!rows || !tl || !sc || !sc.objects || !sc.objects.length) return false;
    var pps = Number(tl.pxPerSecond) || 48;
    var dur = Number(tl.duration) || 15;
    var objs = sc.objects.slice().sort(function (a, b) {
      return (b.id === sc.selectedId ? 1 : 0) - (a.id === sc.selectedId ? 1 : 0);
    });
    var sig = objs.map(function (o) { return o.id + ':' + o.name; }).join('|') + '::' + pps + '::' + sc.selectedId;
    if (sig === lastSig && hasRows()) return true;
    lastSig = sig;
    rows.innerHTML = objs.map(function (o) {
      var keys = (tl.keyframes && tl.keyframes.get && tl.keyframes.get(o.id)) || [];
      var clip = (tl.clips && tl.clips.get && tl.clips.get(o.id)) || null;
      var start = clip ? clip.start : 0;
      var end = clip ? clip.end : Math.min(dur, 15);
      var isSel = o.id === sc.selectedId;
      var diamonds = keys.map(function (k) {
        var kind = /^(loc|rot|scale)$/.test(k.channelKind || '') ? k.channelKind : '';
        return '<button type="button" class="tl-key' + (kind ? ' kf-' + kind : '') + '"' +
          ' data-tl-key-obj="' + o.id + '" data-tl-key-t="' + k.time +
          '" data-tl-key-start="' + start +
          '" style="left:' + keyLeft(k.time, start, tl) + 'px" data-testid="timeline-key"></button>';
      }).join('');
      return '<div class="tl-row ' + (isSel ? 'row-sel' : '') + '" data-row-obj="' + o.id +
        '" data-testid="timeline-row">' +
        '<div class="tl-clip ' + (isSel ? 'selected' : '') + '" data-clip-obj="' + o.id +
        '" data-range-start="' + start + '" data-range-end="' + end +
        '" style="left:' + (start * pps) + 'px;width:' + Math.max(36, (end - start) * pps) + 'px">' +
        '<span class="tl-clip-name">' + (o.name || o.type || 'Layer') + '</span>' +
        '</div>' +
        '<div class="tl-key-layer" data-key-layer-obj="' + o.id +
        '" data-key-layer-start="' + start + '" data-key-layer-end="' + end +
        '" style="left:' + (start * pps) + 'px;width:' + Math.max(36, (end - start) * pps) + 'px">' +
        diamonds + '</div></div>';
    }).join('');
    return true;
  }

  /* Drag-to-retime that survives every re-render. The bundle binds pointerdown
     directly on each diamond, so a fallback redraw (or any innerHTML swap)
     leaves those diamonds inert — exactly the "keyframe layer doesn't move"
     feel. Capture phase here runs first, so one implementation always wins. */
  var keyDrag = null;
  function clampT(t, tl) {
    var dur = Number(tl.duration) || 0;
    return Math.min(dur, Math.max(0, t));
  }
  function onKeyDown(ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest('.tl-key[data-tl-key-obj]') : null;
    if (!el) return;
    var tl = tlStore();
    if (!tl || typeof tl.moveKeyframe !== 'function') return;
    var objId = el.getAttribute('data-tl-key-obj');
    var t0 = Number(el.getAttribute('data-tl-key-t'));
    if (!objId || !isFinite(t0)) return;
    ev.stopPropagation();
    ev.preventDefault();
    try {
      var ss = window.__toon && window.__toon.sceneStore;
      if (ss && ss.selectObject) ss.selectObject(objId);
      if (tl.selectKeyframe) tl.selectKeyframe(objId, t0, false);
    } catch (e) { /* selection is optional */ }
    keyDrag = { el: el, objId: objId, x0: ev.clientX, t0: t0, last: t0, moved: false };
    window.addEventListener('pointermove', onKeyMove, { passive: false });
    window.addEventListener('pointerup', onKeyUp);
    window.addEventListener('pointercancel', onKeyUp);
  }
  function onKeyMove(ev) {
    var d = keyDrag;
    if (!d) return;
    var tl = tlStore();
    if (!tl) return;
    var dx = ev.clientX - d.x0;
    if (!d.moved && Math.abs(dx) < 4) return;
    d.moved = true;
    var pps = Number(tl.pxPerSecond) || 48;
    var raw = d.t0 + dx / pps;
    var next = clampT(typeof tl.snapTime === 'function' ? tl.snapTime(raw) : raw, tl);
    if (Math.abs(next - d.last) < 1e-4) return;
    try {
      if ((tl.selectedKeys || []).length > 1 && typeof tl.moveSelectedKeyframes === 'function') {
        tl.moveSelectedKeyframes(next - d.last);
      } else {
        tl.moveKeyframe(d.objId, d.last, next);
      }
    } catch (e) { return; }
    d.last = next;
    d.el.setAttribute('data-tl-key-t', String(next));
    d.el.style.left = keyLeft(next, Number(d.el.getAttribute('data-tl-key-start') || 0), tl) + 'px';
  }
  function onKeyUp() {
    var d = keyDrag;
    keyDrag = null;
    window.removeEventListener('pointermove', onKeyMove);
    window.removeEventListener('pointerup', onKeyUp);
    window.removeEventListener('pointercancel', onKeyUp);
    if (d && d.moved) {
      try { window.__animWatchdog && window.__animWatchdog(); } catch (e) { /* ignore */ }
    }
  }

  /* Pointer-busy gate: while a finger is down the bundle defers its heavy
     topbar / outliner / dope-sheet rebuilds, then flushes once on release.
     The 3D transform still updates every frame through the render loop. */
  var __busyTimer = 0;
  function flushRebuild() {
    try {
      if (window.__tlFlushUi) window.__tlFlushUi();
      else if (window.__tlFlushRebuild) window.__tlFlushRebuild();
    } catch (e) { /* ignore */ }
  }
  function setBusy(on) {
    window.__pointerBusy = Boolean(on);
    clearTimeout(__busyTimer);
    if (on) {
      __busyTimer = setTimeout(function () {
        window.__pointerBusy = false;
        flushRebuild();
      }, 1500);
    } else {
      flushRebuild();
    }
  }
  document.addEventListener('pointerdown', function () { setBusy(true); }, true);
  document.addEventListener('pointerup', function () { setBusy(false); }, true);
  document.addEventListener('pointercancel', function () { setBusy(false); }, true);

  /* The ruler must never stay an empty 24px strip: if the bundle's tick pass
     bailed out, draw plain second labels in the same coordinate space. */
  function rulerFallback() {
    var ruler = document.getElementById('tl-ruler'), tl = tlStore();
    if (!ruler || !tl) return;
    if (ruler.querySelector('.tl-tick')) return;
    var pps = Number(tl.pxPerSecond) || 48;
    var dur = Number(tl.duration) || 60;
    var step = pps >= 40 ? 1 : pps >= 16 ? 2 : 5;
    var out = '';
    for (var t = 0; t <= Math.min(dur, 600); t += step) {
      out += '<span class="tl-tick" style="left:' + (t * pps) + 'px">' + t + 's</span>';
    }
    ruler.innerHTML = out;
  }

  function tick() {
    var slot = document.getElementById('timelineSlot');
    if (!slot || String(slot.className).indexOf('open') < 0) return;
    var sc = scStore();
    var needSelected = !!(sc && sc.selectedId);
    syncCentreGutter();
    rulerFallback();
    attachScrollSync();
    if (hasRows() && (!needSelected || selectedRow())) {
      alignKeys();
      return;
    }
    /* A bailed-out bundle render is the usual cause; force one redraw first. */
    var eng = window.__animEngine;
    if (eng && typeof eng.renderTracks === 'function') {
      try { eng.renderTracks(true); } catch (e) { /* fall through */ }
    }
    if (!hasRows() || (needSelected && !selectedRow())) {
      try { fallback(); } catch (e) { /* ignore */ }
    }
    alignKeys();
  }

  window.__animWatchdog = tick;
  document.addEventListener('pointerdown', onKeyDown, { capture: true, passive: false });
  setInterval(function () {
    if (document.hidden) return;
    tick();
  }, 900);
  window.addEventListener('resize', tick, { passive: true });
  document.addEventListener('click', function (ev) {
    var chip = ev.target && ev.target.closest ? ev.target.closest('[data-main-tab]') : null;
    if (chip) setTimeout(tick, 150);
  }, true);
})();
} catch (e) { console.error('[override]', e); }

/* Local-only runtime error + delete-key probe for ?diag=1. Posts uncaught
   errors and the real keyframe/playhead state to the 4180 listener so the
   "Et is not defined" / "diamond not deleted" reports can be measured
   instead of guessed. Never runs in normal use. */
try {
(function () {
  'use strict';
  if (!/[?&]diag=1/.test(location.search || '')) return;
  var URL = 'http://127.0.0.1:4180/err';
  function post(kind, data) {
    try {
      fetch(URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ kind: kind, t: Date.now() }, data || {}))
      }).catch(function () {});
    } catch (_) {}
  }
  window.addEventListener('error', function (ev) {
    post('error', {
      message: String(ev.message || ''),
      source: String(ev.filename || ''),
      line: ev.lineno || 0, col: ev.colno || 0,
      stack: String((ev.error && ev.error.stack) || '')
    });
  }, true);
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev.reason;
    post('rejection', { message: String((r && r.message) || r), stack: String((r && r.stack) || '') });
  });
  function snap() {
    var b = document.getElementById('tl-btn-del-key');
    var sc = document.getElementById('tl-scroller');
    var tl = null;
    try { tl = window.__toon && window.__toon.timeline ? window.__toon.timeline() : null; } catch (_) {}
    return {
      hasBtn: !!b,
      hasTT: !!document.getElementById('tt'),
      diamonds: document.querySelectorAll('[data-testid="timeline-key"]').length,
      scrollLeft: sc ? Math.round(sc.scrollLeft) : null,
      currentTime: tl ? Number(tl.currentTime) : null,
      selectedId: tl ? (tl.selectedId || null) : null,
      pps: tl ? Number(tl.pxPerSecond) : null,
      ticks: document.querySelectorAll('#tl-ruler .tl-tick').length,
      near: document.querySelectorAll('.tl-key.kf-near').length,
      delFn: typeof window.__tlDeleteKeyAtPlayhead,
      readout: (document.getElementById('tt') || {}).textContent || ''
    };
  }
  function boot() {
    post('state', snap());
    setTimeout(function () { post('state', snap()); }, 2500);
    document.addEventListener('pointerdown', function (ev) {
      var b = ev.target && ev.target.closest && ev.target.closest('#tl-btn-del-key');
      if (!b) return;
      post('del-tap', snap());
      setTimeout(function () { post('del-after', snap()); }, 350);
    }, true);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
} catch (e) { console.error('[override]', e); }

/* -------------------------------------------------------------------------
   CapCut / VN timeline extras that must live outside the bundle:
   the gold "will be deleted" diamond stays in sync even when nothing
   scrolls (frame step, playhead buttons, rebuilds), and 2-finger pinch is
   force-attached to the scroller + ruler as a belt-and-braces path.
   ------------------------------------------------------------------------- */
try {
(function () {
  'use strict';

  /* 1. keep the smart-key highlight alive (~8 Hz, only when the dock is open) */
  if (!window.__tlSmartHighlightLoop) {
    window.__tlSmartHighlightLoop = true;
    var last = 0;
    (function tick() {
      requestAnimationFrame(tick);
      var now = performance.now();
      if (now - last < 120) return;
      last = now;
      var slot = document.getElementById('timelineSlot');
      if (!slot || !slot.classList.contains('open')) return;
      try { if (window.__tlSyncSmartKey) window.__tlSyncSmartKey(); } catch (_) {}
    })();
  }

  /* 2. pinch on the scroller and the ruler itself (bundle already listens on
        #timelineSlot, this covers a replaced node after a hot rebuild). */
  function attachPinch(el) {
    if (!el || el.__tlPinchBound) return;
    el.__tlPinchBound = true;
    var startDist = 0, startPps = 0, anchorTime = 0;
    function dist(t) {
      return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    }
    el.addEventListener('touchstart', function (ev) {
      if (ev.touches.length !== 2) { startDist = 0; return; }
      ev.preventDefault();
      var tl = window.__toon && window.__toon.timeline ? window.__toon.timeline() : null;
      var sc = document.getElementById('tl-scroller');
      startDist = Math.max(12, dist(ev.touches));
      /* absolute reference, so the bundle's own handler (which runs first on
         the ancestor) can never compound the ratio twice */
      startPps = tl ? Number(tl.pxPerSecond) || 48 : 48;
      anchorTime = (tl && sc && tl.pxPerSecond > 0) ? sc.scrollLeft / tl.pxPerSecond : (tl ? tl.currentTime : 0);
    }, { passive: false, capture: true });
    el.addEventListener('touchmove', function (ev) {
      if (ev.touches.length !== 2 || !startDist) return;
      ev.preventDefault();
      var d = Math.max(12, dist(ev.touches));
      var tl = window.__toon && window.__toon.timeline ? window.__toon.timeline() : null;
      var sc = document.getElementById('tl-scroller');
      if (!tl || !sc) return;
      var pps = Math.max(20, Math.min(900, startPps * (d / startDist)));
      try { tl.setPxPerSecond(pps); } catch (_) { return; }
      /* keep the timestamp under the rod pinned while the strip resizes */
      sc.scrollLeft = anchorTime * pps;
      if (window.__tlSyncSmartKey) { try { window.__tlSyncSmartKey(); } catch (_) {} }
    }, { passive: false, capture: true });
    el.addEventListener('touchend', function (ev) {
      if (!ev.touches || ev.touches.length < 2) startDist = 0;
    }, { capture: true });
    el.addEventListener('touchcancel', function () { startDist = 0; }, { capture: true });
  }
  function bindPinch() {
    attachPinch(document.getElementById('tl-scroller'));
    attachPinch(document.getElementById('tl-ruler'));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindPinch, { once: true });
  else bindPinch();
  setInterval(bindPinch, 3000);

  /* 3. 60fps scroll: one rAF-throttled ruler + readout repaint, never a
        track rebuild. The bundle's own scroll handler already syncs time;
        this only guarantees the ruler is repainted on a replaced node. */
  var sc = document.getElementById('tl-scroller');
  if (sc && !sc.__tlRulerRaf) {
    sc.__tlRulerRaf = true;
    var queued = false;
    sc.addEventListener('scroll', function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function () {
        queued = false;
        if (window.__tlSyncSmartKey) { try { window.__tlSyncSmartKey(); } catch (_) {} }
      });
    }, { passive: true });
  }
})();
} catch (e) { console.error('[override]', e); }

/* -------------------------------------------------------------------------
   ?tlcheck=1 — non-destructive live check of the CapCut/VN ruler + smart
   key. Never adds or removes a keyframe: it only moves pxPerSecond and
   scrollLeft, measures the DOM, then restores both. Results go to the local
   4180 listener so the zoom regimes can be verified with real numbers.
   ------------------------------------------------------------------------- */
try {
(function () {
  'use strict';
  if (!/[?&]tlcheck=1/.test(location.search || '')) return;
  var URL = 'http://127.0.0.1:4180/tlcheck';
  function post(kind, data) {
    try {
      fetch(URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ kind: kind, t: Date.now() }, data || {}))
      }).catch(function () {});
    } catch (_) {}
  }
  function labels() {
    var out = [];
    document.querySelectorAll('#tl-ruler .tl-tick').forEach(function (el) {
      if (out.length < 8) out.push(el.textContent);
    });
    return out;
  }
  function snap() {
    var tl = window.__toon && window.__toon.timeline ? window.__toon.timeline() : null;
    var sc = document.getElementById('tl-scroller');
    var hit = null;
    try { hit = window.__tlKeyAtPlayhead ? window.__tlKeyAtPlayhead() : null; } catch (_) {}
    return {
      pps: tl ? Number(tl.pxPerSecond) : null,
      scrollLeft: sc ? Math.round(sc.scrollLeft) : null,
      ticks: document.querySelectorAll('#tl-ruler .tl-tick').length,
      dots: document.querySelectorAll('#tl-ruler .tl-dot').length,
      labels: labels(),
      diamonds: document.querySelectorAll('[data-testid="timeline-key"]').length,
      near: document.querySelectorAll('.tl-key.kf-near').length,
      keyAtRod: hit,
      rod: (function () {
        var p = document.getElementById('tl-playhead');
        var b = document.getElementById('tl-body');
        if (!p || !b) return null;
        var pr = p.getBoundingClientRect(), br = b.getBoundingClientRect();
        return { width: +pr.width.toFixed(2), centreOffset: +(pr.left + pr.width / 2 - (br.left + br.width / 2)).toFixed(2), top: +(pr.top - br.top).toFixed(2) };
      })()
    };
  }
  function run() {
    var tl = window.__toon && window.__toon.timeline ? window.__toon.timeline() : null;
    var sc = document.getElementById('tl-scroller');
    if (!tl || !sc) { post('no-store', {}); return; }
    tl.setShow(true);
    var pps0 = Number(tl.pxPerSecond) || 48;
    var sl0 = sc.scrollLeft;
    var steps = [40, 150, 500];
    var results = [];
    var i = 0;
    (function next() {
      if (i >= steps.length) {
        tl.setPxPerSecond(pps0);
        setTimeout(function () {
          sc.scrollLeft = sl0;
          setTimeout(function () { post('done', { results: results, restored: snap() }); }, 300);
        }, 300);
        return;
      }
      var pps = steps[i++];
      tl.setPxPerSecond(pps);
      sc.scrollLeft = pps * 4;
      setTimeout(function () { results.push(snap()); next(); }, 350);
    })();
  }
  function boot() { setTimeout(run, 1200); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
} catch (e) { console.error('[override]', e); }
