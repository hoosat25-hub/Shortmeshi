/* Shortmeshi / Toon Studio 3D — performance governor.
 *
 * Two real causes of "hang" on a phone:
 *   1. Every extra Chrome tab keeps its own WebGL render loop alive. Opening the
 *      app repeatedly (as happens during development) leaves many loops running.
 *   2. Even a single tab renders far more frames than a phone needs.
 *
 * This module:
 *   - elects exactly ONE active tab via a localStorage heartbeat.
 *   - caps the render loop at ~30 fps on low-end/coarse-pointer devices.
 *   - caps devicePixelRatio to 1 and turns off heavy overlays there.
 *
 * IMPORTANT: the app's render loop is a self-rescheduling rAF chain (the next
 * frame is requested from inside the current frame). Dropping a scheduled
 * callback therefore kills the loop permanently — that was the cause of the
 * frozen / blank viewport after switching apps or tabs. This version never
 * drops the chain: while paused it parks the pending callbacks and resume()
 * restarts them, plus a watchdog revives a chain that somehow went quiet.
 *
 * Loaded before studio-pro-bundle.js so the bundle captures this rAF.
 */
(function () {
  'use strict';

  var lowEnd = false;
  try {
    lowEnd = (navigator.hardwareConcurrency || 8) <= 4 ||
             (navigator.deviceMemory || 8) <= 4 ||
             !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  } catch (e) { lowEnd = true; }
  var lite = lowEnd || /[?&]turbo=1/.test(location.search || '');

  var KEY = 'shortmeshi_leader_v1';
  var myId = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
  var leader = false, paused = false, lastFrame = 0;
  var minFrame = lite ? 33 : 0;
  var realRAF = window.requestAnimationFrame.bind(window);
  var realCAF = window.cancelAnimationFrame.bind(window);

  /* Callbacks that were scheduled but could not run because the tab paused.
     They are re-armed on resume, which is what keeps the render loop alive. */
  var parked = [];
  var lastRun = null;   // last callback wrapper that actually ran
  var inflight = 0;     // callbacks currently scheduled with the real rAF
  var frameErrors = 0;  // runtime errors caught inside the render loop
  var frames = 0;       // frame callbacks actually executed
  var draws = 0;        // WebGL clear/draw calls seen (renderer activity)
  var lastDrawAt = 0;
  var kickTries = 0;
  var DIAG = /[?&]diag=1/.test(location.search || '');
  /* Local debugging only: report scene/pixel snapshots to a listener on 4180
     so the exact state can be read from the terminal (no screenshots). */
  var REPORT = DIAG || /^(127\.0\.0\.1|localhost)$/.test(location.hostname || '');
  var sample = null;          // last WebGL pixel read (diag only)
  var lastSampleAt = 0;
  var lastSampleDraws = -1;
  var lastPostAt = 0;

  function readLeader() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); }
    catch (e) { return null; }
  }
  function writeLeader(gen) {
    var v = { id: myId, ts: Date.now(), gen: gen || 1 };
    try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (e) {}
    return v;
  }
  function claim(force) {
    var cur = readLeader();
    if (force || !cur || Date.now() - cur.ts > 2500 || cur.id === myId) {
      writeLeader((cur && cur.gen || 0) + (force && cur && cur.id !== myId ? 1 : 0));
      leader = true;
    } else {
      leader = false;
    }
    return leader;
  }
  function resume() {
    if (!paused) return;
    paused = false;
    removeBanner();
    var runs = parked;
    parked = [];
    for (var i = 0; i < runs.length; i++) {
      try { arm(runs[i]); }
      catch (e) { /* keep the rest */ }
    }
    /* Coming back from background, Android may have dropped the canvas'
       compositor layer. The loop is idle (dirty flag false), so re-arming it
       alone never redraws -> permanent black viewport. Ask for a real frame. */
    kickSoon();
  }
  function pause() {
    if (paused) return;
    paused = true;
    showBanner();
  }
  function showBanner() {
    if (document.getElementById('px-perf-banner')) return;
    var b = document.createElement('div');
    b.id = 'px-perf-banner';
    b.setAttribute('data-testid', 'perf-duplicate-tab');
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:900;display:flex;align-items:center;gap:8px;padding:10px 12px;background:#151a21;color:#dfe6ef;font:13px system-ui;border-top:1px solid #33404d;';
    var t = document.createElement('span');
    t.textContent = 'Doosra tab active hai — ye tab pause hai (speed ke liye).';
    var btn = document.createElement('button');
    btn.textContent = 'Take over';
    btn.style.cssText = 'margin-left:auto;height:32px;padding:0 12px;border:0;border-radius:8px;background:#3dd9a8;color:#08110e;font-weight:800;';
    btn.addEventListener('click', function () {
      claim(true);
      if (leader) resume();
    });
    b.appendChild(t); b.appendChild(btn);
    document.body.appendChild(b);
  }
  function removeBanner() {
    var b = document.getElementById('px-perf-banner');
    if (b) b.remove();
  }

  /* ---------------------------------------------------------- GPU recovery */
  var glLost = false;
  function showGlReset(msg) {
    if (document.getElementById('px-gl-reset')) return;
    var b = document.createElement('div');
    b.id = 'px-gl-reset';
    b.setAttribute('data-testid', 'gl-context-lost');
    b.style.cssText = 'position:fixed;left:8px;right:8px;top:64px;z-index:1200;display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:#3a1216;color:#ffd9d9;font:13px/1.35 system-ui;border:1px solid #7a2a33;box-shadow:0 8px 26px rgba(0,0,0,.55);';
    var t = document.createElement('span');
    t.textContent = msg;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Reload';
    btn.style.cssText = 'margin-left:auto;flex:none;height:34px;padding:0 14px;border:0;border-radius:9px;background:#ff6b6b;color:#2a0505;font-weight:800;';
    btn.addEventListener('click', function () { location.reload(); });
    b.appendChild(t); b.appendChild(btn);
    document.body.appendChild(b);
  }
  function showFrameError(err) {
    try {
      if (document.getElementById('px-frame-err')) return;
      var b = document.createElement('div');
      b.id = 'px-frame-err';
      b.setAttribute('data-testid', 'frame-error');
      b.style.cssText = 'position:fixed;left:8px;right:8px;top:64px;z-index:1199;display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:12px;background:#3a2c10;color:#ffe9b8;font:12px/1.4 ui-monospace,monospace;border:1px solid #7a5a1c;';
      var t = document.createElement('span');
      var msg = (err && err.message ? err.message : String(err || 'unknown error'));
      t.textContent = '3D error: ' + msg + ' — app chalta rahega.';
      var x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.style.cssText = 'margin-left:auto;flex:none;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:#ffe9b8;font-size:18px;';
      x.addEventListener('click', function () { b.remove(); });
      b.appendChild(t); b.appendChild(x);
      (document.body || document.documentElement).appendChild(b);
    } catch (_) { /* never throw from error boundary */ }
  }
  /* Android drops the WebGL context under GPU pressure / too many open tabs.
     The bundle never listens for it, so the canvas stays black for good.
     Catch it and tell the user to reload instead of looking "frozen". */
  function watchGlContext() {
    var cv = document.getElementById('viewport-canvas');
    if (!cv || !cv.addEventListener) return;
    cv.addEventListener('webglcontextlost', function (ev) {
      glLost = true;
      try { ev.preventDefault(); } catch (e) {}
      showGlReset('3D GPU context reset ho gaya. Purane tabs band karo, phir Reload dabao.');
    }, false);
    cv.addEventListener('webglcontextrestored', function () {
      showGlReset('GPU context restore hua, par engine ko reload chahiye. Reload dabao.');
    }, false);
  }
  watchGlContext();

  /* Throttled rAF: one active tab only, ~30fps on low-end.
   * Never drop a callback without remembering it — see the note above. */
  var ids = new Map();     // real rAF id -> wrapper (so cancel can settle it)

  /* Track whether the renderer is actually touching the canvas. Android can
     drop the compositor layer of a WebGL canvas after the app is backgrounded;
     with preserveDrawingBuffer:false the canvas then comes back pure black even
     though the loop is healthy, until something requests a new frame. */
  function noteDraw() {
    draws++;
    lastDrawAt = performance.now();
    kickTries = 0;
  }
  function patchDraws() {
    try {
      var P = window.WebGL2RenderingContext && window.WebGL2RenderingContext.prototype;
      if (!P) return;
      ['clear', 'drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'].forEach(function (m) {
        var orig = P[m];
        if (typeof orig !== 'function' || orig.__pxCounted) return;
        var wrapped = function () { noteDraw(); return orig.apply(this, arguments); };
        wrapped.__pxCounted = true;
        P[m] = wrapped;
      });
    } catch (e) {}
  }
  patchDraws();
  lastDrawAt = performance.now();

  function canvasArea() {
    var cv = document.getElementById('viewport-canvas');
    if (!cv || !cv.getBoundingClientRect) return 0;
    var r = cv.getBoundingClientRect();
    return (r.width || 0) * (r.height || 0);
  }
  function kickRedraw() {
    var cv = document.getElementById('viewport-canvas');
    if (!cv || !cv.dispatchEvent) return;
    try {
      /* The wheel handler only calls _e() (request a frame); deltaY 0 leaves
         the camera exactly where it is. _e() sets the dirty flag, so the next
         idle frame actually calls the renderer instead of skipping it. */
      cv.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 0, bubbles: true, cancelable: true }));
      return true;
    } catch (e) { return false; }
  }
  /* After a resume the layout/first frame may not be ready yet; retry a few
     times instead of waiting for the 2s watchdog. */
  var kickTimers = [];
  function kickSoon() {
    for (var i = 0; i < kickTimers.length; i++) clearTimeout(kickTimers[i]);
    kickTimers = [];
    [0, 250, 900, 2000].forEach(function (ms) {
      kickTimers.push(setTimeout(function () { kickRedraw(); }, ms));
    });
  }
  /* If the canvas has CSS size but a 0-sized drawing buffer, the renderer is
     drawing into nothing. Nudging the CSS size makes the bundle's
     ResizeObserver run Ve(), which restores the buffer. */
  function nudgeCanvasSize(cv) {
    try {
      var prev = cv.style.width;
      cv.style.width = 'calc(100% - 1px)';
      setTimeout(function () { cv.style.width = prev || ''; }, 80);
    } catch (e) {}
  }

  function arm(run) {
    var id = realRAF(run);
    ids.set(id, run);
    run._id = id;
    inflight++;
    return id;
  }
  function disarm(run) {
    if (!run._id) return;
    ids.delete(run._id);
    run._id = 0;
    inflight--;
  }

  window.requestAnimationFrame = function (cb) {
    function run(ts) {
      disarm(run);
      if (paused) {
        if (parked.indexOf(run) < 0) parked.push(run);
        return;                              // resume() re-arms this callback
      }
      lastRun = run;
      if (minFrame && lastFrame && ts - lastFrame < minFrame) {
        arm(run);                            // try the next vsync
        return;
      }
      lastFrame = ts;
      frames++;
      /* One thrown frame must not stop the whole app. The loop reschedules
         itself from inside this callback, so a throw would kill it forever
         (frozen viewport). Keep the chain alive and log the first error. */
      try {
        if (typeof cb === "function") cb(ts);
      } catch (err) {
        frameErrors++;
        if (frameErrors === 1) {
          console.error('[perf] frame error (loop kept alive):', err);
          showFrameError(err);
        }
        if (inflight === 0) arm(run);        // callback died before rescheduling
      }
      /* Same frame, after the renderer ran: the drawing buffer is still
         intact here (preserveDrawingBuffer is false). */
      if (REPORT && draws !== lastSampleDraws) maybeSample();
    }
    return arm(run);
  };
  window.cancelAnimationFrame = function (id) {
    var run = ids.get(id);
    if (run) {
      ids.delete(id);
      if (run._id === id) { run._id = 0; inflight--; }
    }
    return realCAF(id);
  };

  function isVisible() {
    return document.visibilityState !== 'hidden' && !document.hidden;
  }
  function syncVisibility() {
    // The tab the user is actually looking at ALWAYS runs. A background tab
    // may sleep, but a visible tab must never be paused (that caused blank UI).
    if (isVisible()) {
      if (!leader) claim(true);
      resume();
    } else {
      pause();
    }
  }

  claim(isVisible());
  syncVisibility();
  document.addEventListener('visibilitychange', syncVisibility);
  /* Android/Chrome can restore a page from the back-forward cache or fire focus
     without a visibilitychange. Both need a redraw, not just a resumed loop. */
  window.addEventListener('pageshow', function () { claim(true); resume(); kickSoon(); });
  window.addEventListener('focus', function () {
    if (!paused) kickRedraw();
    else { claim(true); resume(); }
  });
  // Any real tap on a paused tab immediately wakes it.
  document.addEventListener('pointerdown', function () {
    if (paused) { claim(true); resume(); }
  }, true);

  setInterval(function () {
    if (!isVisible()) { pause(); return; }
    if (paused) { claim(true); resume(); }
    var cur = readLeader();
    if (!leader || !cur || cur.id !== myId) {
      claim(true);
      resume();
    } else if (Date.now() - cur.ts > 1500) {
      writeLeader(cur.gen || 1);
    }
    /* Watchdog: if the visible tab has not rendered a frame for 2.5s and no
       frame is scheduled at all, the chain died somehow — re-arm the last
       callback instead of staying blank. The inflight guard prevents ever
       running a second loop in parallel with a live one. */
    if (lastRun && inflight === 0 && lastFrame && performance.now() - lastFrame > 2500) {
      arm(lastRun);
    }
    /* Redraw watchdog: visible canvas with real area but no clear/draw for
       2.5s means the compositor layer was dropped or a redraw was missed.
       Ask for one frame; if that keeps failing, tell the user to reload. */
    var cv = document.getElementById('viewport-canvas');
    if (cv && canvasArea() > 100) {
      if ((cv.width || 0) < 2 || (cv.height || 0) < 2) nudgeCanvasSize(cv);
      if (performance.now() - lastDrawAt > 2500) {
        if (kickTries < 3) {
          kickTries++;
          kickRedraw();
        } else if (!glLost) {
          showGlReset('3D view draw nahi ho raha. Pehle Save karo, phir Reload dabao.');
        }
      }
    }
  }, 2000);

  /* Low-end specifics: cap the pixel ratio ONLY.
     Do NOT change shading or switch overlays (grid/axes) off: doing that made
     the viewport look blank and removed the grid the user expects to see. */
  if (lite) {
    try {
      Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
    } catch (e) {}
  }

  window.__perf = {
    pause: pause, resume: resume, takeover: function () { claim(true); resume(); },
    state: function () {
      return { leader: leader, paused: paused, lowEnd: lowEnd, lite: lite,
               minFrame: minFrame, parked: parked.length, inflight: inflight,
               frameErrors: frameErrors, glLost: glLost,
               frames: frames, draws: draws,
               frameAge: lastFrame ? performance.now() - lastFrame : null,
               leaderInfo: readLeader() };
    },
    version: 'perf-13'
  };
  /* Optional on-screen diagnostics: open the app with ?diag=1.
     Also POSTs a snapshot to a local debug listener (port 4180) so the exact
     scene/camera-independent state can be inspected without screenshots. */
  function readScene() {
    try {
      var t = window.__toon;
      if (!t || !t.sceneStore) return null;
      var st;
      var un = t.sceneStore.subscribe(function (v) { st = v; });
      un();
      return st;
    } catch (e) { return null; }
  }
  function samplePixels() {
    var cv = document.getElementById('viewport-canvas');
    if (!cv) return { err: 'no canvas' };
    try {
      var gl = cv.getContext('webgl2');
      if (!gl) return { err: 'no gl' };
      var w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      if (!w || !h) return { w: w, h: h, px: [] };
      var pts = [], p = new Uint8Array(4);
      for (var gy = 0; gy < 5; gy++) {
        for (var gx = 0; gx < 5; gx++) {
          gl.readPixels(Math.min(w - 1, Math.floor(w * (gx + 0.5) / 5)),
                        Math.min(h - 1, Math.floor(h * (gy + 0.5) / 5)),
                        1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
          pts.push([p[0], p[1], p[2]]);
        }
      }
      return { w: w, h: h, px: pts };
    } catch (e) { return { err: String(e) }; }
  }
  function maybeSample() {
    if (performance.now() - lastSampleAt < 800) return;
    lastSampleAt = performance.now();
    lastSampleDraws = draws;
    sample = samplePixels();
  }
  function nonBackground(s) {
    s = s || sample;
    if (!s || !s.px) return -1;
    var n = 0;
    for (var i = 0; i < s.px.length; i++) {
      var c = s.px[i];
      if (Math.abs(c[0] - 14) + Math.abs(c[1] - 15) + Math.abs(c[2] - 20) > 40) n++;
    }
    return n;
  }
  function snapshot() {
    var st = readScene();
    var objs = (st && st.objects) || [];
    return {
      v: window.__perf.version,
      perf: window.__perf.state(),
      url: location.href,
      canvas: (function () {
        var cv = document.getElementById('viewport-canvas');
        if (!cv) return null;
        var r = cv.getBoundingClientRect ? cv.getBoundingClientRect() : null;
        return { cssW: r && r.width, cssH: r && r.height, bufW: cv.width, bufH: cv.height };
      })(),
      layout: layout(),
      pxNonBg: nonBackground(),
      px: sample,
      selectedId: st && st.selectedId,
      objects: objs.map(function (o) {
        return { id: o.id, type: o.type, pos: o.position, scale: o.scale,
                 visible: o.visible, hidden: !!o.timelineHidden,
                 opacity: o.material && o.material.opacity };
      })
    };
  }
  var diagEl = null;
  function diagTick() {
    /* Headless: never draw an overlay on the canvas. Snapshot goes to the local
       listener on port 4180 only, so the viewport stays clean. */
    var now = performance.now();
    if (now - lastPostAt > 1500) {
      lastPostAt = now;
      postSnapshot();
    }
    setTimeout(diagTick, 1000);
  }
  function postSnapshot() {
    try {
      var body = JSON.stringify(snapshot());
      if (window.fetch) {
        window.fetch('http://127.0.0.1:4180/diag', { method: 'POST', body: body,
          headers: { 'Content-Type': 'application/json' } }).catch(function () {});
      }
    } catch (e) {}
  }
  function describeEl(el) {
    if (!el) return '?';
    var tag = (el.tagName || '?').toLowerCase();
    var id = el.id ? '#' + el.id : '';
    var cls = '';
    try {
      if (typeof el.className === 'string' && el.className.trim()) {
        cls = '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.');
      }
    } catch (e) {}
    var txt = '';
    try { txt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 28); } catch (e) {}
    return tag + id + cls + (txt ? ' "' + txt + '"' : '');
  }
  /* What is painted on top of the viewport right now? If something opaque
     covers the canvas the renderer can be perfectly healthy and the screen
     still looks black. */
  function coverProbe() {
    var cv = document.getElementById('viewport-canvas');
    if (!cv || !cv.getBoundingClientRect) return null;
    var r = cv.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    var cx = Math.round(r.left + r.width / 2);
    var cy = Math.round(r.top + r.height / 2);
    var top = null;
    try { top = document.elementFromPoint(cx, cy); } catch (e) {}
    var cs = null;
    try { cs = cv.ownerDocument.defaultView.getComputedStyle(cv); } catch (e) {}
    return {
      top: describeEl(top),
      topIsCanvas: top === cv,
      cvOpacity: cs && cs.opacity,
      cvVisibility: cs && cs.visibility,
      cvDisplay: cs && cs.display
    };
  }
  function rectOf(id) {
    var el = document.getElementById(id);
    if (!el || !el.getBoundingClientRect) return null;
    var r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height),
             t: Math.round(r.top), b: Math.round(r.bottom) };
  }
  /* Layout state: the viewport collapses to height 0 when --dh (dock height)
     grows past the screen, which is what makes the screen look black. */
  function layout() {
    var root = document.documentElement;
    var cs = null;
    try { cs = getComputedStyle(root); } catch (e) {}
    var dock = document.getElementById('dock');
    return {
      ih: window.innerHeight,
      iw: window.innerWidth,
      vvh: window.visualViewport ? Math.round(window.visualViewport.height) : null,
      dh: cs ? cs.getPropertyValue('--dh').trim() : null,
      cvBottom: (function () {
        try { var c = getComputedStyle(document.getElementById('cv')); return c.bottom + '/' + c.top; } catch (e) { return null; }
      })(),
      app: rectOf('app'),
      cv: rectOf('cv'),
      dock: rectOf('dock'),
      bodyCls: (document.body.className || '').slice(0, 120),
      dockCls: dock ? (dock.className || '').slice(0, 120) : null
    };
  }
  function clickSnap(tag, target, f0, s) {
    try {
      var snap = snapshot();
      snap.evt = tag;
      snap.target = target;
      snap.framesBefore = f0;
      snap.framesAfter = frames;
      snap.pxClick = s;
      snap.pxNonBgClick = nonBackground(s);
      snap.cover = coverProbe();
      snap.layout = layout();
      if (window.fetch) {
        window.fetch('http://127.0.0.1:4180/diag', { method: 'POST',
          body: JSON.stringify(snap),
          headers: { 'Content-Type': 'application/json' } }).catch(function () {});
      }
    } catch (e) {}
  }
  /* Click diagnostics: capture the state right after a UI interaction so
     "click -> black screen" can be told apart from "buffer cleared". */
  function onPointer(e) {
    var target = describeEl(e.target);
    var f0 = frames;
    setTimeout(function () { clickSnap('down+80ms', target, f0, samplePixels()); }, 80);
    setTimeout(function () { clickSnap('down+800ms', target, f0, samplePixels()); }, 800);
  }
  if (DIAG) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', diagTick);
    else diagTick();
    window.addEventListener('pointerdown', onPointer, true);
  } else if (REPORT) {
    [2000, 4500, 7500].forEach(function (ms) {
      setTimeout(function () { postSnapshot(); }, ms);
    });
    /* Keep a low-rate heartbeat while the tab is visible, so a "black screen"
       report always has the layout numbers that explain it. */
    setInterval(function () {
      if (document.visibilityState === 'hidden') return;
      postSnapshot();
    }, 3000);
    window.addEventListener('pointerdown', onPointer, true);
  }

  console.log('[perf] ready —', lite ? 'lite mode, 30fps cap' : 'full mode',
              leader ? 'leader' : 'follower (paused)');
})();
