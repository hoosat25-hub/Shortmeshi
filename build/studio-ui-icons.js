/* Toon Studio — professional icon set
 *
 * The bundle ships mixed fill/stroke glyphs (filled blobs with low-opacity
 * shapes) for the bottom section chips, the Look sub-tabs and the Look action
 * buttons. This module swaps only the inner <svg> of those buttons for a
 * consistent 24-grid, 1.75px stroke, round-cap icon set, so every glyph reads
 * the same weight at 15–20px.
 *
 * Nothing else is touched: button nodes, labels, classes, data-* hooks and
 * listeners all stay exactly where the bundle put them.
 */
(function () {
  'use strict';
  if (window.__toonIconSet) return;
  window.__toonIconSet = true;

  /* --- bottom section chips --------------------------------------------- */
  var TAB_ICONS = {
    Edit:
      '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>' +
      '<path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
    Sculpt:
      '<path d="m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08"/>' +
      '<path d="M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z"/>',
    Rig:
      '<path d="M17 10c.7-.7 1.69 0 2.5 0a2.5 2.5 0 1 0 0-5 .5.5 0 0 1-.5-.5 2.5 2.5 0 1 0-5 0c0 .81.7 1.8 0 2.5l-7 7c-.7.7-1.69 0-2.5 0a2.5 2.5 0 0 0 0 5c.28 0 .5.22.5.5a2.5 2.5 0 1 0 5 0c0-.81-.7-1.8 0-2.5Z"/>',
    Animate:
      '<path d="M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z"/>' +
      '<path d="m6.2 5.3 3.1 3.9"/><path d="m12.4 3.4 3.1 4"/>' +
      '<path d="M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
    Look:
      '<circle cx="13.5" cy="6.5" r=".6" fill="currentColor" stroke="none"/>' +
      '<circle cx="17.5" cy="10.5" r=".6" fill="currentColor" stroke="none"/>' +
      '<circle cx="8.5" cy="7.5" r=".6" fill="currentColor" stroke="none"/>' +
      '<circle cx="6.5" cy="12.5" r=".6" fill="currentColor" stroke="none"/>' +
      '<path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
    Agent:
      '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>' +
      '<path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>'
  };

  /* --- Look sub-tabs ----------------------------------------------------- */
  var LOOK_TAB_ICONS = {
    material:
      '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
    texture:
      '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 12h18M12 3v18"/>',
    lighting:
      '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    camera:
      '<path d="m22 8-6 4 6 4V8Z"/><rect width="14" height="12" x="2" y="6" rx="2"/>',
    render:
      '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8M12 17v4"/>'
  };

  /* --- Look action buttons ---------------------------------------------- */
  var ACT_ICONS = {
    'new-mat-slot':
      '<rect x="8" y="8" width="13" height="13" rx="2"/>' +
      '<path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>' +
      '<path d="M14.5 14.5h4M16.5 12.5v4"/>',
    'assign-mat-slot':
      '<path d="M10 13a5 5 0 0 0 7.07.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>' +
      '<path d="M14 11a5 5 0 0 0-7.07-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    'upload-tex-image':
      '<path d="M10.3 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6"/>' +
      '<circle cx="9" cy="9" r="2"/>' +
      '<path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L9 18"/>' +
      '<path d="m14 19.5 3-3 3 3"/><path d="M17 22v-5.5"/>',
    'clear-tex-channel':
      '<path d="M3 6h18"/>' +
      '<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>' +
      '<path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>' +
      '<path d="M10 11v6M14 11v6"/>'
  };

  var MORE_ICON =
    '<path d="M20 7h-9"/><path d="M14 17H5"/>' +
    '<circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>';

  function svg(paths, size, sw) {
    return (
      '<svg class="tw-ico" viewBox="0 0 24 24" width="' + size + '" height="' + size +
      '" fill="none" stroke="currentColor" stroke-width="' + sw +
      '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      paths +
      '</svg>'
    );
  }

  function swap(btn, paths, size, sw) {
    if (!btn || btn.dataset.twIcon === '1') return;
    var old = btn.querySelector('svg');
    if (!old) return;
    old.outerHTML = svg(paths, size, sw);
    btn.dataset.twIcon = '1';
  }

  function decorate() {
    var chips = document.querySelectorAll('#sh .chip[data-main-tab]');
    for (var i = 0; i < chips.length; i++) {
      var name = chips[i].getAttribute('data-main-tab');
      if (TAB_ICONS[name]) swap(chips[i], TAB_ICONS[name], 20, 1.7);
    }

    var tabs = document.querySelectorAll('[data-look-tab]');
    for (var j = 0; j < tabs.length; j++) {
      var tab = tabs[j].getAttribute('data-look-tab');
      if (LOOK_TAB_ICONS[tab]) swap(tabs[j], LOOK_TAB_ICONS[tab], 15, 1.9);
    }

    var acts = document.querySelectorAll('#action-panel [data-look-act]');
    for (var k = 0; k < acts.length; k++) {
      var act = acts[k].getAttribute('data-look-act');
      if (ACT_ICONS[act]) swap(acts[k], ACT_ICONS[act], 16, 1.8);
    }

    var mores = document.querySelectorAll('#action-panel .lk-more-btn');
    for (var m = 0; m < mores.length; m++) swap(mores[m], MORE_ICON, 16, 1.8);
  }

  var frame = 0;
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      decorate();
    });
  }

  function watch() {
    decorate();
    var sh = document.getElementById('sh');
    var panel = document.getElementById('action-panel');
    if (sh) new MutationObserver(schedule).observe(sh, { childList: true, subtree: true });
    if (panel) new MutationObserver(schedule).observe(panel, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watch, { once: true });
  } else {
    watch();
  }
})();
