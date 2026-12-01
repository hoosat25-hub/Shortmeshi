/* Shortmeshi / Toon Studio 3D — WASM sculpt bridge.
 *
 * Loaded right after studio-pro-bundle.js. It upgrades the sculpt hot path from
 * "loop over every vertex + recompute every normal + rebuild every GPU buffer on
 * every pointermove" to:
 *
 *   pointermove -> coalesced to one step per animation frame
 *               -> spatial BVH sphere query + brush kernel inside the Rust/WASM
 *                  engine (only touched vertices are read or written)
 *               -> dirty GPU span uploaded with gl.bufferSubData
 *
 * The public scene API is untouched: applyBrush/endTransform keep their
 * signature, the undo history still records sparse vertex deltas, and objects
 * that are not sculpted keep the original code path.
 */
(function () {
  'use strict';

  if (typeof window.__require !== 'function') return;
  if (window.__toonSculpt) return;

  var store, glMod, getStore, origApplyBrush, origEndTransform, origGetGpuMesh;
  try {
    var svelteStore = window.__require('svelte/store');
    getStore = svelteStore.get;
    store = window.__require('stores/scene').sceneStore;
    glMod = window.__require('lib/gl');
  } catch (err) {
    return;
  }
  if (!store || !glMod || !glMod.GLRenderer) return;

  origApplyBrush = store.applyBrush;
  origEndTransform = store.endTransform;
  origGetGpuMesh = glMod.GLRenderer.prototype.getGpuMesh;
  if (typeof origApplyBrush !== 'function' || typeof origGetGpuMesh !== 'function') return;

  var NONE = 0xffffffff;
  var KIND = {
    draw: 0, clay: 1, smooth: 2, inflate: 3, grab: 4, snake_hook: 5,
    pinch: 6, crease: 7, flatten: 8, fill: 9, mask: 10, simplify: 11
  };
  var FALLOFF = { smooth: 0, linear: 1, hard: 2 };

  /* ---------------------------------------------------------------------- */
  /* Engine handle                                                          */
  /* ---------------------------------------------------------------------- */

  var ex = null;
  function engineExports() {
    if (ex && ex.toon_mesh_sculpt) return ex;
    var engine = window.__toonEngine;
    var candidate = engine && engine.exports;
    if (candidate && typeof candidate.toon_mesh_sculpt === 'function') {
      ex = candidate;
      return ex;
    }
    return null;
  }

  function wasmFloats(pointer, length) {
    return new Float32Array(ex.memory.buffer, pointer, length);
  }

  /* ---------------------------------------------------------------------- */
  /* WASM mirror per JS mesh                                                */
  /* ---------------------------------------------------------------------- */

  function faceTriangleCount(faces) {
    var total = 0;
    for (var i = 0; i < faces.length; i++) total += Math.max(0, faces[i].length - 2);
    return total;
  }

  function uploadTyped(array) {
    var bytes = array.byteLength;
    var pointer = ex.toon_alloc(bytes);
    if (!pointer) return 0;
    if (array instanceof Float32Array) {
      new Float32Array(ex.memory.buffer, pointer, array.length).set(array);
    } else {
      new Uint32Array(ex.memory.buffer, pointer, array.length).set(array);
    }
    return pointer;
  }

  function createMirror(mesh) {
    var triCount = faceTriangleCount(mesh.faces);
    var vertices = new Float32Array(mesh.vertices.length * 3);
    for (var v = 0; v < mesh.vertices.length; v++) {
      var p = mesh.vertices[v];
      vertices[v * 3] = p[0];
      vertices[v * 3 + 1] = p[1];
      vertices[v * 3 + 2] = p[2];
    }
    var triangles = new Uint32Array(triCount * 3);
    var triFace = new Uint32Array(triCount);
    var at = 0;
    var faceIndex = 0;
    for (var f = 0; f < mesh.faces.length; f++) {
      var face = mesh.faces[f];
      for (var k = 1; k < face.length - 1; k++) {
        triangles[at * 3] = face[0];
        triangles[at * 3 + 1] = face[k];
        triangles[at * 3 + 2] = face[k + 1];
        triFace[at] = faceIndex;
        at++;
      }
      faceIndex++;
    }

    var vp = uploadTyped(vertices);
    var tp = uploadTyped(triangles);
    var fp = uploadTyped(triFace);
    var handle = 0;
    try {
      if (vp && tp && fp) {
        handle = ex.toon_mesh_new_ex(vp, vertices.length / 3, tp, triangles.length / 3, fp);
      }
    } finally {
      if (vp) ex.toon_free(vp, vertices.byteLength);
      if (tp) ex.toon_free(tp, triangles.byteLength);
      if (fp) ex.toon_free(fp, triFace.byteLength);
    }
    if (!handle) return null;

    ex.toon_mesh_set_smooth(handle, mesh.smooth ? 1 : 0);
    if (mesh.mask && mesh.mask.length) {
      var mask = new Float32Array(mesh.vertices.length);
      for (var m = 0; m < mask.length; m++) mask[m] = mesh.mask[m] || 0;
      var mp = uploadTyped(mask);
      if (mp) {
        ex.toon_mesh_set_mask(handle, mp, mask.length);
        ex.toon_free(mp, mask.byteLength);
      }
    }

    var mirror = {
      handle: handle,
      vcount: mesh.vertices.length,
      triCount: triCount,
      faces: mesh.faces,
      smooth: !!mesh.smooth
    };
    mesh.__wasm = mirror;
    return mirror;
  }

  function uploadMask(mesh, mirror) {
    if (!mesh.mask || !mesh.mask.length) return;
    var mask = new Float32Array(mesh.vertices.length);
    for (var i = 0; i < mask.length; i++) mask[i] = mesh.mask[i] || 0;
    var pointer = uploadTyped(mask);
    if (!pointer) return;
    ex.toon_mesh_set_mask(mirror.handle, pointer, mask.length);
    ex.toon_free(pointer, mask.byteLength);
    mesh.__maskDirty = false;
  }

  function ensureMirror(mesh) {
    var mirror = mesh.__wasm;
    if (mirror && mirror.faces === mesh.faces && mirror.vcount === mesh.vertices.length) return mirror;
    if (mirror && mirror.handle) ex.toon_mesh_free(mirror.handle);
    mesh.__wasm = null;
    return createMirror(mesh);
  }

  /* Re-sync the wasm mirror after a JS-side geometry change that did not go
   * through the sculpt kernel (scene restore, primitive edit, full mesh op). */
  function syncMirrorFromMesh(mesh, handle) {
    var count = mesh.vertices.length;
    var values = new Float32Array(count * 3);
    for (var i = 0; i < count; i++) {
      var p = mesh.vertices[i];
      values[i * 3] = p ? p[0] || 0 : 0;
      values[i * 3 + 1] = p ? p[1] || 0 : 0;
      values[i * 3 + 2] = p ? p[2] || 0 : 0;
    }
    var pointer = uploadTyped(values);
    if (!pointer) return false;
    try {
      if (!ex.toon_mesh_refit(handle, pointer)) return false;
    } finally {
      ex.toon_free(pointer, values.byteLength);
    }
    var gpuMax = ex.toon_mesh_gpu_triangles(handle) * 3 - 1;
    mesh.__gpuDirty = gpuMax >= 0 ? { min: 0, max: gpuMax } : null;
    // A full refit rewrites every vertex, so any delta recorded before it no
    // longer describes the current mesh. Drop the JS-side id stacks.
    mesh.__rustDeltas = [];
    mesh.__rustRedone = [];
    return true;
  }

  /* Apply one compact Rust delta and mark the exact GPU span it touched. */
  function applyRustDelta(mesh, handle, id, forward) {
    var count = ex.toon_delta_apply(handle, id, forward ? 1 : 0);
    if (!count) return false;
    var span = { min: NONE, max: 0, gpuMin: undefined, gpuMax: undefined };
    copyBack(mesh, mesh.__wasm, span);
    var gpuMin = ex.toon_mesh_gpu_dirty_min(handle);
    var gpuMax = ex.toon_mesh_gpu_dirty_max(handle);
    if (gpuMin !== NONE && gpuMax >= gpuMin) {
      span.gpuMin = gpuMin;
      span.gpuMax = gpuMax;
    }
    mesh.normals = undefined;
    mesh.__gpuDirty = span.gpuMin === undefined ? null : { min: span.gpuMin, max: span.gpuMax };
    return true;
  }

  function selectedMesh() {
    var state = getStore(store);
    var object = state.selectedId ? state.objects.find(function (o) { return o.id === state.selectedId; }) : null;
    return object && object.geometry ? { object: object, mesh: object.geometry } : null;
  }

  /* ---------------------------------------------------------------------- */
  /* Dirty range copy-back (wasm -> JS mesh)                                */
  /* ---------------------------------------------------------------------- */

  function copyBack(mesh, mirror, span) {
    var min = ex.toon_mesh_dirty_min(mirror.handle);
    var max = ex.toon_mesh_dirty_max(mirror.handle);
    if (min === NONE || max <= min) return;
    var pointer = ex.toon_mesh_vertices_ptr(mirror.handle);
    if (!pointer) return;
    var view = wasmFloats(pointer, max - min + 1);
    var first = Math.floor(min / 3);
    var last = Math.ceil((max + 1) / 3);
    if (last > mesh.vertices.length) last = mesh.vertices.length;
    for (var v = first; v < last; v++) {
      var target = mesh.vertices[v];
      if (!target) continue;
      var base = v * 3 - min;
      target[0] = view[base];
      target[1] = view[base + 1];
      target[2] = view[base + 2];
    }
    if (min < span.min) span.min = min;
    if (max > span.max) span.max = max;
  }

  /* ---------------------------------------------------------------------- */
  /* Coalesced brush scheduling                                             */
  /* ---------------------------------------------------------------------- */

  var pending = null;
  var raf = 0;
  var STROKE_BRUSH = { grab: 1, snake_hook: 1, draw: 1, inflate: 1, clay: 1, crease: 1 };

  function schedule(job) {
    if (pending) {
      pending.radius = job.radius;
      pending.strength = Math.max(pending.strength, job.strength);
      pending.center = job.center;
      pending.opts = job.opts;
      pending.symmetry = job.symmetry;
      if (STROKE_BRUSH[job.kind]) {
        var a = pending.stroke;
        var b = job.stroke;
        pending.stroke = [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
      } else {
        pending.stroke = job.stroke;
      }
    } else {
      pending = job;
      raf = window.requestAnimationFrame(flush);
    }
    return true;
  }

  function flush() {
    raf = 0;
    var job = pending;
    pending = null;
    if (job) applyNow(job);
  }

  function flushSync() {
    if (raf) {
      window.cancelAnimationFrame(raf);
      raf = 0;
    }
    flush();
  }

  function symmetryCenters(center, symmetry) {
    var list = [[center[0], center[1], center[2], 1, 1, 1]];
    if (!symmetry) return list;
    var x = !!symmetry.x;
    var y = !!symmetry.y;
    var z = !!symmetry.z;
    if (x) list.push([-center[0], center[1], center[2], -1, 1, 1]);
    if (y) list.push([center[0], -center[1], center[2], 1, -1, 1]);
    if (z) list.push([center[0], center[1], -center[2], 1, 1, -1]);
    if (x && y) list.push([-center[0], -center[1], center[2], -1, -1, 1]);
    if (x && z) list.push([-center[0], center[1], -center[2], -1, 1, -1]);
    if (y && z) list.push([center[0], -center[1], -center[2], 1, -1, -1]);
    if (x && y && z) list.push([-center[0], -center[1], -center[2], -1, -1, -1]);
    return list;
  }

  function applyNow(job) {
    if (!engineExports()) return fallback(job);
    var state = getStore(store);
    var object = state.selectedId ? state.objects.find(function (o) { return o.id === state.selectedId; }) : null;
    if (!object || object.type === 'light' || object.type === 'camera') return;
    var mesh = object.geometry;
    if (!mesh || !mesh.faces || !mesh.vertices || !mesh.faces.length) return fallback(job);

    var opts = job.opts || {};
    var kind = KIND[job.kind];
    if (kind === undefined) return fallback(job);
    var inverted = opts.inverted ? 1 : 0;
    var falloff = FALLOFF[opts.falloff] || 0;
    var hardness = typeof opts.hardness === 'number' ? opts.hardness : 0.5;
    var pressure = typeof opts.pressure === 'number' ? opts.pressure : 1;
    var stroke = job.stroke || [0, 0, 0];
    var normal = opts.hitNormal || null;
    var hasNormal = normal && normal.length === 3 ? 1 : 0;

    var mirror = ensureMirror(mesh);
    if (!mirror) return fallback(job);
    if (mesh.mask && mesh.__maskDirty) uploadMask(mesh, mirror);
    // One compact delta per stroke; every brush tick records its before-values
    // into this builder inside Rust (no JS objects are cloned per pointermove).
    if (!mirror.__deltaId) mirror.__deltaId = ex.toon_delta_begin(mirror.handle);

    var span = { min: NONE, max: 0 };
    var changed = 0;
    var centers = symmetryCenters(job.center, job.symmetry);
    for (var i = 0; i < centers.length; i++) {
      var c = centers[i];
      var steps = ex.toon_mesh_sculpt(
        mirror.handle,
        kind,
        c[0], c[1], c[2],
        job.radius,
        job.strength,
        hardness,
        inverted,
        falloff,
        pressure,
        stroke[0] * c[3], stroke[1] * c[4], stroke[2] * c[5],
        job.stroke ? 1 : 0,
        hasNormal ? normal[0] * c[3] : 0,
        hasNormal ? normal[1] * c[4] : 0,
        hasNormal ? normal[2] * c[5] : 0,
        hasNormal
      );
      if (steps) {
        changed += steps;
        copyBack(mesh, mirror, span);
        var gpuMin = ex.toon_mesh_gpu_dirty_min(mirror.handle);
        var gpuMax = ex.toon_mesh_gpu_dirty_max(mirror.handle);
        if (gpuMin !== NONE && gpuMax >= gpuMin) {
          if (span.gpuMin === undefined || gpuMin < span.gpuMin) span.gpuMin = gpuMin;
          if (span.gpuMax === undefined || gpuMax > span.gpuMax) span.gpuMax = gpuMax;
        }
      }
    }

    if (!changed) return;

    mesh.normals = undefined;
    mesh.__gpuDirty = span.gpuMin === undefined ? null : { min: span.gpuMin, max: span.gpuMax };
    mirror.__lastGpuDirty = mesh.__gpuDirty;
    object.geometryVersion = (object.geometryVersion | 0) + 1;
    mesh.__mirrorVersion = object.geometryVersion;
    if (!raf) mesh.radius = Math.max(mesh.radius || 0, job.radius);
  }

  function fallback(job) {
    if (origApplyBrush) {
      origApplyBrush(
        job.kind, job.center, job.radius, job.strength, job.symmetry,
        job.stroke, job.record, job.opts
      );
    }
  }

  /* Replace the store method: coalesce to at most one WASM step per frame. */
  store.applyBrush = function (kind, center, radius, strength, symmetry, stroke, record, opts) {
    if (kind === 'mask' || kind === 'simplify') {
      flushSync();
      var state = getStore(store);
      var object = state.selectedId ? state.objects.find(function (o) { return o.id === state.selectedId; }) : null;
      if (object && object.geometry) {
        object.geometry.__maskDirty = true;
        if (kind === 'simplify') object.geometry.__wasm = null;
      }
      return origApplyBrush.apply(store, arguments);
    }
    if (!engineExports()) return origApplyBrush.apply(store, arguments);
    return schedule({
      kind: kind,
      center: [center[0], center[1], center[2]],
      radius: radius,
      strength: strength,
      symmetry: symmetry,
      stroke: stroke ? [stroke[0] || 0, stroke[1] || 0, stroke[2] || 0] : [0, 0, 0],
      record: record,
      opts: opts
    });
  };

  /* The stroke commit diffs the mesh; make sure the last step landed first. */
  store.endTransform = function () {
    flushSync();
    var ctx = selectedMesh();
    var mirror = ctx && ctx.mesh.__wasm;
    var deltaId = mirror ? mirror.__deltaId : 0;
    if (mirror) mirror.__deltaId = 0;
    if (deltaId && engineExports()) {
      var committed = ex.toon_delta_commit(mirror.handle, deltaId);
      if (committed) {
        if (!ctx.mesh.__rustDeltas) ctx.mesh.__rustDeltas = [];
        ctx.mesh.__rustDeltas.push(deltaId);
        if (ctx.mesh.__rustDeltas.length > 96) ctx.mesh.__rustDeltas.shift();
        if (ctx.mesh.__rustRedone) ctx.mesh.__rustRedone.length = 0;
      }
    }
    if (origEndTransform) origEndTransform.apply(store, arguments);
    if (ctx && mirror) {
      // The commit rewrote no vertices: re-upload only the span the last frame
      // already touched instead of rebuilding every GPU buffer.
      mesh__restoreGpuDirty(ctx.mesh, mirror);
      mirror.__lastGpuDirty = null;
      ctx.mesh.__mirrorVersion = ctx.object.geometryVersion;
    }
  };

  function mesh__restoreGpuDirty(mesh, mirror) {
    mesh.__gpuDirty = mirror.__lastGpuDirty || null;
  }

  /* ---------------------------------------------------------------------- */
  /* Undo / redo — compact Rust deltas keep the mirror and GPU span in sync */
  /* ---------------------------------------------------------------------- */

  var origUndo = store.undo;
  var origRedo = store.redo;

  function historyStep(direction) {
    var ctx = selectedMesh();
    var versionBefore = ctx ? ctx.object.geometryVersion | 0 : -1;
    var original = direction ? origRedo : origUndo;
    if (original) original.apply(store, arguments);
    if (!ctx || !ctx.mesh.__wasm || !engineExports()) return;
    var versionAfter = ctx.object.geometryVersion | 0;
    if (versionAfter === versionBefore) return; // transform-only step

    var mesh = ctx.mesh;
    var mirror = mesh.__wasm;
    var stack = direction ? mesh.__rustRedone : mesh.__rustDeltas;
    if (stack && stack.length) {
      var id = stack.pop();
      if (applyRustDelta(mesh, mirror.handle, id, direction)) {
        var other = direction ? mesh.__rustDeltas : mesh.__rustRedone;
        if (!other) other = direction ? (mesh.__rustDeltas = []) : (mesh.__rustRedone = []);
        other.push(id);
        mesh.__mirrorVersion = versionAfter;
        return;
      }
    }
    // Scene snapshot or topology edit: no delta for this entry, so do one
    // full refit (still far cheaper than rebuilding the renderer's VAOs).
    if (syncMirrorFromMesh(mesh, mirror.handle)) mesh.__mirrorVersion = versionAfter;
  }

  store.undo = function () { historyStep(false); };
  store.redo = function () { historyStep(true); };

  /* ---------------------------------------------------------------------- */
  /* Incremental GPU upload                                                 */
  /* ---------------------------------------------------------------------- */

  function updateEdges(renderer, entry, mesh) {
    var gl = renderer.gl;
    var edges = mesh.edges;
    if (!edges || !entry.vaoEdge) return;
    var array = entry.__edgeScratch;
    var needed = edges.length * 6;
    if (!array || array.length !== needed) {
      array = new Float32Array(needed);
      entry.__edgeScratch = array;
    }
    var vertices = mesh.vertices;
    var at = 0;
    for (var i = 0; i < edges.length; i++) {
      var edge = edges[i];
      var a = vertices[edge[0]];
      var b = vertices[edge[1]];
      if (!a || !b) {
        array[at] = array[at + 1] = array[at + 2] = 0;
        array[at + 3] = array[at + 4] = array[at + 5] = 0;
      } else {
        array[at] = a[0]; array[at + 1] = a[1]; array[at + 2] = a[2];
        array[at + 3] = b[0]; array[at + 4] = b[1]; array[at + 5] = b[2];
      }
      at += 6;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.edgePos);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, array);
  }

  function updatePoints(renderer, entry, mesh) {
    var gl = renderer.gl;
    if (!entry.vaoPoint) return;
    var array = entry.__pointScratch;
    var needed = mesh.vertices.length * 3;
    if (!array || array.length !== needed) {
      array = new Float32Array(needed);
      entry.__pointScratch = array;
    }
    var vertices = mesh.vertices;
    for (var i = 0; i < vertices.length; i++) {
      var p = vertices[i];
      array[i * 3] = p[0];
      array[i * 3 + 1] = p[1];
      array[i * 3 + 2] = p[2];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.pointPos);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, array);
  }

  glMod.GLRenderer.prototype.getGpuMesh = function (object) {
    var mesh = object.mesh;
    var entry = this.meshCache.get(object.id);
    var engine = engineExports();

    if (!entry || !engine || !mesh) {
      if (entry && mesh && !mesh.__wasm) delete mesh.__gpuDirty;
      return origGetGpuMesh.call(this, object);
    }

    var mirror = mesh.__wasm;
    if (!mirror || mirror.faces !== mesh.faces || mirror.vcount !== mesh.vertices.length) {
      if (mirror && mirror.handle) engine.toon_mesh_free(mirror.handle);
      mesh.__wasm = null;
      mesh.__mirrorVersion = undefined;
      return origGetGpuMesh.call(this, object);
    }

    if (entry.geometryVersion === object.geometryVersion) return entry;

    // Geometry changed somewhere else (undo, mesh op, topology edit): the wasm
    // mirror is stale, so fall back to a full rebuild once.
    if (mesh.__mirrorVersion !== object.geometryVersion) {
      engine.toon_mesh_free(mirror.handle);
      mesh.__wasm = null;
      mesh.__gpuDirty = null;
      return origGetGpuMesh.call(this, object);
    }

    var gl = this.gl;
    var triangles = engine.toon_mesh_gpu_triangles(mirror.handle);
    var dirty = mesh.__gpuDirty;
    var firstCorner = 0;
    var lastCorner = triangles * 3 - 1;
    if (dirty && dirty.min !== NONE && dirty.max >= dirty.min) {
      firstCorner = geometricClamp(dirty.min, 0, triangles * 3 - 1);
      lastCorner = geometricClamp(dirty.max, firstCorner, triangles * 3 - 1);
    }
    if (lastCorner >= firstCorner && triangles > 0) {
      var posPointer = engine.toon_mesh_gpu_positions_ptr(mirror.handle);
      var normPointer = engine.toon_mesh_gpu_normals_ptr(mirror.handle);
      if (posPointer && normPointer) {
        var floatOffset = firstCorner * 3;
        var floatLength = (lastCorner - firstCorner + 1) * 3;
        var positions = new Float32Array(engine.memory.buffer, posPointer + floatOffset * 4, floatLength);
        var normals = new Float32Array(engine.memory.buffer, normPointer + floatOffset * 4, floatLength);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.triPos);
        gl.bufferSubData(gl.ARRAY_BUFFER, floatOffset * 4, positions);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.triNorm);
        gl.bufferSubData(gl.ARRAY_BUFFER, floatOffset * 4, normals);
      }
    }

    // Wireframe and vertex overlays are cheap to refresh and only matter in the
    // edit viewports, so they get one contiguous upload instead of a rebuild.
    updateEdges(this, entry, mesh);
    updatePoints(this, entry, mesh);

    entry.geometryVersion = object.geometryVersion;
    entry.pointSource = mesh.vertices.length;
    mesh.__gpuDirty = null;
    return entry;
  };

  function geometricClamp(value, min, max) {
    if (!(value >= min)) return min;
    if (value > max) return max;
    return value | 0;
  }

  ['clearMask', 'invertMask', 'blurMask'].forEach(function (name) {
    var original = store[name];
    if (typeof original !== 'function') return;
    store[name] = function () {
      var state = getStore(store);
      var id = arguments[0] || state.selectedId;
      var object = id ? state.objects.find(function (o) { return o.id === id; }) : null;
      if (object && object.geometry) object.geometry.__maskDirty = true;
      return original.apply(store, arguments);
    };
  });

  window.__toonSculpt = {
    engine: engineExports,
    version: 1,
    pending: function () { return pending ? 1 : 0; },
    flush: flushSync,
    debug: function () {
      var state = getStore(store);
      var object = state.selectedId ? state.objects.find(function (o) { return o.id === state.selectedId; }) : null;
      return {
        object: object ? object.id : null,
        geometryVersion: object ? object.geometryVersion : 0,
        mirror: object && object.geometry && object.geometry.__wasm ? object.geometry.__wasm.handle : 0,
        vertices: object && object.geometry ? object.geometry.vertices.length : 0,
        triangles: object && object.geometry ? faceTriangleCount(object.geometry.faces) : 0
      };
    }
  };

  // Recover pending work if the tab was hidden mid-stroke.
  window.addEventListener('pointerup', function () { if (pending) flushSync(); }, true);
  window.addEventListener('pointercancel', function () { if (pending) flushSync(); }, true);
  window.addEventListener('blur', function () { if (pending) flushSync(); }, true);

  /* Sculpt APIs are only useful once the module has been instantiated; keep a
     tiny hook so the console can tell whether the upgraded path is live. */
  window.addEventListener('DOMContentLoaded', function () {
    if (!engineExports()) {
      console.warn('[toon-engine] wasm sculpt engine not loaded; falling back to JS sculpting');
    }
  });
})();
