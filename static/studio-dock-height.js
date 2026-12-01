/* Toon Studio — keep the 3D viewport clear of the dock
 *
 * #cv is pinned with `bottom: var(--dh)`. The bundle only recomputes --dh on
 * resize and on dock-drag, so whenever a panel re-renders taller (Look sheet,
 * texture sheet, timeline) --dh stays at its old value and the dock covers the
 * bottom slice of the canvas — the preview looks "eaten".
 *
 * This watches the real dock height and writes --dh from it, with a hard floor
 * so the canvas always keeps at least 168px.
 */
(function () {
  'use strict';
  if (window.__dockHeightSync) return;
  window.__dockHeightSync = true;

  var dock = null;
  var last = -1;
  var frame = 0;
  var MIN_CANVAS = 168;
  var TOP = 44;

  function apply() {
    frame = 0;
    if (!dock) return;
    var h = Math.round(dock.getBoundingClientRect().height);
    if (!h) return;
    var max = Math.max(120, window.innerHeight - TOP - MIN_CANVAS);
    if (h > max) h = max;
    if (Math.abs(h - last) < 2) return;
    last = h;
    document.documentElement.style.setProperty('--dh', h + 'px');
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(apply);
  }

  function start() {
    dock = document.getElementById('dock');
    if (!dock) {
      setTimeout(start, 80);
      return;
    }
    if (window.ResizeObserver) {
      new ResizeObserver(schedule).observe(dock);
    }
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    schedule();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
