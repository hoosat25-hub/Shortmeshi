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

  /* Throttled rAF: one active tab only, ~30fps on low-end.
   * Never drop a callback without remembering it — see the note above. */
  var ids = new Map();     // real rAF id -> wrapper (so cancel can settle it)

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
      cb(ts);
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
  }, 2000);

  /* Low-end specifics: 1x DPR + no overlay clutter. */
  if (lite) {
    try {
      Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
    } catch (e) {}
    setTimeout(function () {
      try { window.dispatchEvent(new window.Event('resize')); } catch (e) {}
      try {
        var t = window.__toon;
        if (!t || !t.viewportStore) return;
        var vp = t.viewportStore;
        var state;
        var un = vp.subscribe(function (v) { state = v; });
        un();
        if (state && state.shadingMode !== 'solid' && vp.setShadingMode) vp.setShadingMode('solid');
        if (state && state.overlays) {
          ['grid', 'axes', 'bounds', 'normals'].forEach(function (k) {
            if (state.overlays[k] && vp.toggleOverlay) vp.toggleOverlay(k);
          });
        }
      } catch (e) {}
    }, 200);
  }

  window.__perf = {
    pause: pause, resume: resume, takeover: function () { claim(true); resume(); },
    state: function () {
      return { leader: leader, paused: paused, lowEnd: lowEnd, lite: lite,
               minFrame: minFrame, parked: parked.length, inflight: inflight,
               frameAge: lastFrame ? performance.now() - lastFrame : null,
               leaderInfo: readLeader() };
    },
    version: 'perf-4'
  };
  console.log('[perf] ready —', lite ? 'lite mode, 30fps cap' : 'full mode',
              leader ? 'leader' : 'follower (paused)');
})();
