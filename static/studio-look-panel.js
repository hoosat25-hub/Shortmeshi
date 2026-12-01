/* Toon Studio — Look panel layout (material + texture sheets)
 *
 * The shipped bundle renders every Look section as dense horizontally
 * scrolling rows. On a phone those rows overflow, the presets get clipped and
 * the dock grows until the 3D preview is a strip.
 *
 * This module re-groups the SAME nodes the bundle already rendered into a
 * compact sheet:
 *
 *   Material : preview + slot, colour, Metal/Rough, presets
 *   Texture  : channel chips, Upload Image + procedural chips, UV behind "…"
 *
 * Nothing is re-created, so every listener the bundle bound (slot change,
 * swatches, sliders, presets, upload, channel chips) keeps working. Rarely
 * used controls move into a collapsed <details> so the sheet stays short and
 * the viewport keeps real space.
 *
 * No bundle edits. Re-runs after every re-render of #action-panel.
 */
(function () {
  'use strict';
  if (window.__lookPanelLayout) return;
  window.__lookPanelLayout = true;

  var panel = null;
  var dock = null;
  var frame = 0;
  var collapsed = false;

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      decorate();
    });
  }

  function upper(hex) {
    return String(hex || '#ffffff').toUpperCase();
  }

  /* Pull the leading text node of a <label class="arange">Metal<input><span>0%</span>`
     into its own element so the field can be laid out as a card. The bundle's
     slider handler writes to `label.querySelector("span")`, so the value span
     must stay the only span in the label. */
  function labelText(label) {
    var first = label.firstChild;
    if (first && first.nodeType === 3) {
      var b = document.createElement('b');
      b.className = 'lk-lab';
      b.textContent = first.textContent.trim();
      label.replaceChild(b, first);
    }
  }

  /* The details summary is visually hidden; this button is the only control. */
  function moreButton(details) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pa lk-more-btn';
    btn.title = 'More controls';
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
      '<circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>';
    btn.addEventListener('click', function () {
      details.open = !details.open;
      btn.setAttribute('aria-expanded', String(details.open));
      btn.classList.toggle('on', details.open);
    });
    return btn;
  }

  function morePanel(summaryHtml) {
    var details = document.createElement('details');
    details.className = 'lk-more';
    var summary = document.createElement('summary');
    summary.innerHTML = summaryHtml;
    details.appendChild(summary);
    var body = document.createElement('div');
    body.className = 'lk-more-body';
    details.appendChild(body);
    return { details: details, body: body };
  }

  /* Collapse the whole sheet down to the tab strip so the 3D preview gets
     the space back. The control is sticky inside the scrolling tab row, so
     it stays reachable no matter which tab is active. */
  function applyCollapsed() {
    if (!panel) return;
    panel.setAttribute('data-lk-collapsed', collapsed ? '1' : '0');
    var btn = document.getElementById('lk-collapse');
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.classList.toggle('on', collapsed);
    btn.title = collapsed ? 'Expand panel' : 'Collapse panel — more 3D preview';
  }

  function collapseButton(nav) {
    if (!nav || nav.querySelector('.lk-collapse-btn')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'lk-collapse';
    btn.className = 'lk-collapse-btn';
    btn.title = 'Collapse panel — more 3D preview';
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
    btn.addEventListener('click', function () {
      collapsed = !collapsed;
      applyCollapsed();
    });
    nav.appendChild(btn);
  }

  function scaffold(anchor, extraClass) {    panel.setAttribute('data-look-sheet', '1');
    if (dock) dock.classList.add('look-sheet-open');

    var body = document.createElement('div');
    body.className = 'lk-body';
    anchor.parentNode.insertBefore(body, anchor);

    var sheet = document.createElement('div');
    sheet.className = 'lk-sheet' + (extraClass ? ' ' + extraClass : '');
    body.appendChild(sheet);
    return sheet;
  }

  /* ---------------------------------------------------------------------
     Material tab
     --------------------------------------------------------------------- */
  function decorateMaterial(header, library) {
    if (header.dataset.lkSheet === '1') return;
    header.dataset.lkSheet = '1';

    var sheet = scaffold(header, 'lk-mat');
    var controls = panel.querySelector('[data-testid="look-material-controls"]');

    /* row 1: preview sphere, slot, New Mat, Assign */
    header.classList.add('lk-main');
    sheet.appendChild(header);

    /* row 2: swatches + hex readout */
    var colorRow = document.createElement('div');
    colorRow.className = 'lk-color-row';

    var swatchRow = controls && controls.querySelector('.look-swatch-row');
    if (swatchRow) colorRow.appendChild(swatchRow);

    var colorInput = controls && controls.querySelector('[data-look-base-color]');
    /* A <label> wrapping the colour input: tapping the hex readout opens the
       native picker with no extra JS, and the input keeps the bundle's
       [data-look-base-color] listener. */
    var hex = document.createElement('label');
    hex.className = 'lk-hex';
    hex.title = 'Base colour — tap to pick';
    if (colorInput) {
      colorInput.classList.add('lk-hex-chip');
      hex.appendChild(colorInput);
    }
    var hexVal = document.createElement('span');
    hexVal.className = 'lk-hex-val';
    hexVal.textContent = upper(colorInput && colorInput.value);
    hex.appendChild(hexVal);
    colorRow.appendChild(hex);
    sheet.appendChild(colorRow);

    /* row 3: Metal / Rough cards */
    var pbrRow = document.createElement('div');
    pbrRow.className = 'lk-pbr-row';
    ['[data-look-metal]', '[data-look-rough]'].forEach(function (sel) {
      var input = controls && controls.querySelector(sel);
      var label = input && input.closest('label');
      if (!label) return;
      labelText(label);
      label.classList.add('lk-field');
      pbrRow.appendChild(label);
    });
    if (pbrRow.children.length) sheet.appendChild(pbrRow);

    /* advanced controls (collapsed) */
    var more = morePanel('<span>Advanced</span><i>Specular · Emit · Alpha · Normal · Blend</i>');
    var advanced = more.details;
    var advancedBody = more.body;

    if (controls) {
      Array.prototype.slice.call(controls.children).forEach(function (child) {
        if (child === swatchRow || child === colorInput) return;
        if (child.classList.contains('studio-sep')) {
          child.remove();
          return;
        }
        if (child.querySelector && child.querySelector('[data-look-metal],[data-look-rough]')) return;
        advancedBody.appendChild(child);
      });
    }

    /* Blend select lives in the header; move it in with the rest. */
    var blendSelect = header.querySelector('[data-look-blend-mode]');
    var blendLabel = null;
    Array.prototype.slice.call(header.children).forEach(function (child) {
      if (child.tagName === 'SPAN' && /blend/i.test(child.textContent || '')) blendLabel = child;
    });
    if (blendSelect) {
      var blend = document.createElement('label');
      blend.className = 'lk-field lk-field-wide';
      var blendName = document.createElement('b');
      blendName.className = 'lk-lab';
      blendName.textContent = 'Blend';
      blend.appendChild(blendName);
      blend.appendChild(blendSelect);
      advancedBody.appendChild(blend);
    }
    if (blendLabel) blendLabel.remove();

    if (advancedBody.children.length) {
      sheet.appendChild(advanced);
      header.appendChild(moreButton(advanced));
    }

    /* presets */
    library.style.height = 'auto';
    library.style.removeProperty('max-height');
    sheet.appendChild(library);

    var title = library.querySelector('.ml-title');
    if (title) {
      var count = /\(([^)]+)\)/.exec(title.textContent || '');
      title.innerHTML =
        '<span>Presets</span>' +
        (count ? '<span class="lk-count">' + count[1].replace(/\s*PBR\s*$/i, ' PBR') + '</span>' : '');
    }

    /* The bundle's header render replaced our wrappers? Clean the leftover
       control strip so it does not leave an empty band. */
    if (controls && !controls.children.length) controls.remove();

    report('material');
  }

  /* ---------------------------------------------------------------------
     Texture tab ("Upload Image" panel)
     --------------------------------------------------------------------- */
  function decorateTexture(header) {
    if (panel.querySelector('.lk-tex')) return;

    var sheet = scaffold(header, 'lk-tex');

    /* row 1: channel chips (Base Color / Roughness / …) */
    var chips = header.querySelector('.asg');
    if (chips) {
      chips.classList.add('lk-tex-chips');
      sheet.appendChild(chips);
    }

    /* row 2: Upload Image / Clear Texture + "…"
       row 3: procedural texture cards (own scroller, so Upload stays put) */
    var sources = panel.querySelector('[data-testid="look-texture-sources"]');
    var actRow = document.createElement('div');
    actRow.className = 'lk-tex-act';
    var procRow = document.createElement('div');
    procRow.className = 'lk-tex-proc';
    if (sources) {
      Array.prototype.slice.call(sources.children).forEach(function (child) {
        if (child.classList && child.classList.contains('studio-sep')) {
          child.remove();
          return;
        }
        if (child.hasAttribute && child.hasAttribute('data-proc-tex')) procRow.appendChild(child);
        else actRow.appendChild(child);
      });
      sources.remove();
    }
    sheet.appendChild(actRow);
    if (procRow.children.length) sheet.appendChild(procRow);

    /* collapsed: mapping + UV transform sliders */
    var more = morePanel('<span>UV</span><i>Mapping · Scale · Offset · Rotation</i>');
    var advanced = more.details;
    var advBody = more.body;
    advBody.classList.add('lk-tex-uv');

    var mapSelect = header.querySelector('[data-tex-mapping]');
    if (mapSelect) {
      var mapField = document.createElement('label');
      mapField.className = 'lk-field lk-field-wide';
      var mapLab = document.createElement('b');
      mapLab.className = 'lk-lab';
      mapLab.textContent = 'Mapping';
      mapField.appendChild(mapLab);
      mapField.appendChild(mapSelect);
      advBody.appendChild(mapField);
    }

    var transforms = panel.querySelector('[data-testid="look-texture-transforms"]');
    if (transforms) {
      Array.prototype.slice.call(transforms.children).forEach(function (child) {
        if (child.matches && child.matches('.arange')) {
          labelText(child);
          child.classList.add('lk-field');
        }
        advBody.appendChild(child);
      });
      transforms.remove();
    }

    if (advBody.children.length) {
      sheet.appendChild(advanced);
      actRow.appendChild(moreButton(advanced));
    }

    header.remove();
    report('texture');
  }

  function decorate() {
    panel = document.getElementById('action-panel');
    if (!panel) return;
    dock = document.getElementById('dock');

    var matHeader = panel.querySelector('[data-testid="look-material-header"]');
    var texHeader = panel.querySelector('[data-testid="look-texture-header"]');
    var library = panel.querySelector('.ml');

    var nav = panel.querySelector('.look-sub-nav');
    if (nav) collapseButton(nav);
    applyCollapsed();

    if (matHeader && library) {
      decorateMaterial(matHeader, library);
      return;
    }
    if (texHeader) {
      decorateTexture(texHeader);
      return;
    }
    /* The texture sheet already owns the panel; its header is gone by design. */
    if (panel.querySelector('.lk-tex')) return;

    panel.removeAttribute('data-look-sheet');
    if (dock) dock.classList.remove('look-sheet-open');
  }

  /* Local measurement only (?diag=1): posts the real dock / sheet / viewport
     heights to the debug listener on 4180 so layout can be checked without a
     screenshot. */
  function report(tab) {
    if (!/[?&]diag=1/.test(location.search || '')) return;
    setTimeout(function () {
      try {
        var p = document.getElementById('action-panel');
        var d = document.getElementById('dock');
        var c = document.getElementById('cv');
        var sh = p && p.querySelector('.lk-sheet');
        var box = function (el) {
          return el ? Math.round(el.getBoundingClientRect().height) : 0;
        };
        var cs = getComputedStyle(document.documentElement);
        fetch('http://127.0.0.1:4180/look', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tab: tab,
            ih: window.innerHeight,
            iw: window.innerWidth,
            dh: cs.getPropertyValue('--dh').trim(),
            dock: box(d),
            panel: box(p),
            sheet: box(sh),
            cv: box(c),
            pct: Math.round((box(d) / window.innerHeight) * 100)
          })
        }).catch(function () {});
      } catch (e) {
        /* ignore */
      }
    }, 80);
  }

  function watch() {
    panel = document.getElementById('action-panel');
    if (!panel) {
      setTimeout(watch, 80);
      return;
    }

    panel.addEventListener(
      'input',
      function (ev) {
        var t = ev.target;
        if (!t || !t.matches || !t.matches('[data-look-base-color]')) return;
        var val = panel.querySelector('.lk-hex-val');
        if (val) val.textContent = upper(t.value);
      },
      true
    );

    new MutationObserver(schedule).observe(panel, { childList: true });
    schedule();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watch, { once: true });
  } else {
    watch();
  }
})();
