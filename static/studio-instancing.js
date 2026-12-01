/* Shortmeshi / Toon Studio 3D — GPU instancing for duplicate meshes.
 *
 * The stock renderer draws every object with its own non-indexed drawArrays
 * call, even when several objects share byte-for-byte identical geometry.
 * This bridge detects those duplicates, builds ONE indexed VAO/VBO/EBO for the
 * group, packs a per-instance model/normal/color matrix buffer and submits the
 * whole group with gl.drawElementsInstanced.
 *
 * It is additive: with no duplicates the original render path runs untouched,
 * and any error falls back to drawing every object the normal way.
 */
(function () {
  'use strict';

  if (typeof window.__require !== 'function') return;
  if (window.__toonInstancing) return;

  var glMod, glmath;
  try {
    glMod = window.__require('lib/gl');
    glmath = window.__require('lib/glmath');
  } catch (err) {
    return;
  }
  if (!glMod || !glMod.GLRenderer || !glmath || !glmath.mat4Multiply) return;

  var GLRenderer = glMod.GLRenderer;
  var origRender = GLRenderer.prototype.render;
  if (typeof origRender !== 'function') return;

  var INST_VS = [
    '#version 300 es',
    'in vec3 aPosition;',
    'in vec3 aNormal;',
    'in float aSelect;',
    'in vec3 aColor;',
    'in vec2 aUV;',
    'in mat4 aInstanceModel;',
    'in mat3 aInstanceNormal;',
    'in vec3 aInstanceColor;',
    'uniform mat4 uViewProj;',
    'uniform mat4 uModel;',
    'uniform mat3 uNormalMat;',
    'uniform int uInstanced;',
    'uniform int uOutline;',
    'uniform float uOutlinePx;',
    'uniform vec2 uViewport;',
    'uniform vec3 uLightDir;',
    'out vec3 vNormal;',
    'out vec3 vWorld;',
    'out vec3 vLocal;',
    'out float vSelect;',
    'out vec3 vColor;',
    'out vec2 vUV;',
    'void main() {',
    '  mat4 model = uInstanced == 1 ? aInstanceModel : uModel;',
    '  mat3 nmat = uInstanced == 1 ? aInstanceNormal : uNormalMat;',
    '  vec4 world = model * vec4(aPosition, 1.0);',
    '  vLocal = aPosition;',
    '  if (uOutline == 2) {',
    '    vec2 shShift = uLightDir.xz / max(0.32, abs(uLightDir.y));',
    '    float h = max(0.0, world.y);',
    '    world.xz -= shShift * h * 0.65;',
    '    world.y = 0.004;',
    '    gl_Position = uViewProj * world;',
    '    return;',
    '  }',
    '  vWorld = world.xyz;',
    '  vNormal = nmat * aNormal;',
    '  vSelect = aSelect;',
    '  vColor = uInstanced == 1 ? aInstanceColor : aColor;',
    '  vUV = aUV;',
    '  vec4 clip = uViewProj * world;',
    '  if (uOutline == 1) {',
    '    vec3 radial = length(aPosition) > 0.0001 ? normalize(nmat * aPosition) : normalize(vNormal);',
    '    vec3 expandN = normalize(mix(normalize(vNormal), radial, 0.45));',
    '    vec4 clipN = uViewProj * vec4(expandN, 0.0);',
    '    float len = length(clipN.xy);',
    '    vec2 dir = len > 0.0001 ? clipN.xy / len : vec2(0.0);',
    '    clip.xy += dir * (uOutlinePx * 2.0 / uViewport) * clip.w;',
    '    clip.z += 0.0035 * clip.w;',
    '  }',
    '  gl_Position = clip;',
    '}',
  ].join('\n');

  var UNIFORMS = [
    'uViewProj', 'uModel', 'uNormalMat', 'uInstanced', 'uOutline', 'uOutlinePx',
    'uViewport', 'uLightDir', 'uShading', 'uUseVertexColor', 'uUseTexture',
    'uUseRoughMap', 'uUseBumpMap', 'uTexture', 'uRoughMap', 'uBumpMap',
    'uBaseColor', 'uEmissive', 'uTexTint', 'uUVRepeat', 'uUVOffset', 'uUVRotation',
    'uTexMapping', 'uTexStrength', 'uSpecular', 'uNormalStrength', 'uAlphaMode',
    'uAO', 'uBloom', 'uOutlineColor', 'uSelectColor', 'uLightColor', 'uEye',
    'uAmbient', 'uOpacity', 'uMetalness', 'uRoughness',
  ];

  var INST_LOC = { model: 6, normal: 10, color: 13 };

  function normalFromModel(model, out) {
    // Inverse-transpose of the upper-left 3x3 (column-major mat4).
    var a00 = model[0], a01 = model[1], a02 = model[2];
    var a10 = model[4], a11 = model[5], a12 = model[6];
    var a20 = model[8], a21 = model[9], a22 = model[10];
    var b01 = a22 * a11 - a12 * a21;
    var b11 = -a22 * a10 + a12 * a20;
    var b21 = a21 * a10 - a11 * a20;
    var det = a00 * b01 + a01 * b11 + a02 * b21;
    if (Math.abs(det) < 1e-8) {
      out[0] = out[4] = out[8] = 1;
      out[1] = out[2] = out[3] = out[5] = out[6] = out[7] = 0;
      return out;
    }
    var inv = 1 / det;
    out[0] = b01 * inv;
    out[1] = (-a22 * a01 + a02 * a21) * inv;
    out[2] = (a12 * a01 - a02 * a11) * inv;
    out[3] = b11 * inv;
    out[4] = (a22 * a00 - a02 * a20) * inv;
    out[5] = (-a12 * a00 + a02 * a10) * inv;
    out[6] = b21 * inv;
    out[7] = (-a21 * a00 + a01 * a20) * inv;
    out[8] = (a11 * a00 - a01 * a10) * inv;
    return out;
  }

  function geometryKey(mesh, version) {
    var vertices = mesh.vertices || [];
    var faces = mesh.faces || [];
    if (mesh.__instanceKey && mesh.__instanceKeyVersion === version) return mesh.__instanceKey;
    // FNV-1a over every coordinate and face index: cheap, collision-resistant,
    // and recomputed only when the object's geometryVersion actually changes.
    var h = 2166136261;
    function mix(n) {
      h ^= Math.round(n * 10000) | 0;
      h = Math.imul(h, 16777619);
    }
    for (var i = 0; i < vertices.length; i++) {
      var p = vertices[i];
      mix(p ? p[0] : 0);
      mix(p ? p[1] : 0);
      mix(p ? p[2] : 0);
    }
    for (var j = 0; j < faces.length; j++) {
      var f = faces[j];
      mix(f[0]);
      mix(f[1]);
      mix(f[2]);
    }
    mix(vertices.length);
    mix(faces.length);
    var key = (h >>> 0).toString(36) + ':' + vertices.length + ':' + faces.length;
    mesh.__instanceKey = key;
    mesh.__instanceKeyVersion = version;
    return key;
  }

  function buildProgram(renderer) {
    var gl = renderer.gl;
    var old = renderer.meshProgram;
    var attached = gl.getAttachedShaders ? gl.getAttachedShaders(old.program) : [];
    var fs = null;
    for (var i = 0; i < attached.length; i++) {
      if (gl.getShaderParameter(attached[i], gl.SHADER_TYPE) === gl.FRAGMENT_SHADER) {
        fs = attached[i];
        break;
      }
    }
    if (!fs) return null;
    var vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, INST_VS);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      console.warn('[instancing] vertex shader:', gl.getShaderInfoLog(vs));
      gl.deleteShader(vs);
      return null;
    }
    var program = gl.createProgram();
    var a = old.attribs || {};
    gl.bindAttribLocation(program, a.aPosition || 0, 'aPosition');
    gl.bindAttribLocation(program, a.aNormal || 1, 'aNormal');
    gl.bindAttribLocation(program, a.aSelect || 2, 'aSelect');
    gl.bindAttribLocation(program, a.aColor || 3, 'aColor');
    gl.bindAttribLocation(program, a.aUV || 4, 'aUV');
    // Place instance attributes after the highest location used by the stock
    // program so the VAOs built by buildGpuMesh stay valid for both shaders.
    var maxLoc = 4;
    Object.keys(a).forEach(function (name) {
      var v = a[name];
      if (typeof v === 'number' && v > maxLoc) maxLoc = v;
    });
    INST_LOC.model = maxLoc + 1;
    INST_LOC.normal = INST_LOC.model + 4;
    INST_LOC.color = INST_LOC.normal + 3;
    gl.bindAttribLocation(program, INST_LOC.model, 'aInstanceModel');
    gl.bindAttribLocation(program, INST_LOC.normal, 'aInstanceNormal');
    gl.bindAttribLocation(program, INST_LOC.color, 'aInstanceColor');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('[instancing] link:', gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }
    var u = {};
    for (var k = 0; k < UNIFORMS.length; k++) {
      var name = UNIFORMS[k];
      u[name] = gl.getUniformLocation(program, name);
    }
    return { program: program, uniforms: u, fs: fs };
  }

  function applyInstanceAttribs(gl, group) {
    var stride = group.stride;
    function attrib(loc, size, offsetFloats) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offsetFloats * 4);
      gl.vertexAttribDivisor(loc, 1);
    }
    attrib(INST_LOC.model + 0, 4, 0);
    attrib(INST_LOC.model + 1, 4, 4);
    attrib(INST_LOC.model + 2, 4, 8);
    attrib(INST_LOC.model + 3, 4, 12);
    attrib(INST_LOC.normal + 0, 3, 16);
    attrib(INST_LOC.normal + 1, 3, 19);
    attrib(INST_LOC.normal + 2, 3, 22);
    attrib(INST_LOC.color, 3, 25);
  }

  function ensureGroup(renderer, info, mesh, key, version) {
    var gl = renderer.gl;
    var cached = renderer.__instGroups.get(key);
    if (cached && cached.version === version) return cached;

    if (cached && cached.vao) {
      gl.deleteVertexArray(cached.vao);
      gl.deleteBuffer(cached.ebo);
      gl.deleteBuffer(cached.instanceBuf);
      if (cached.gpu) renderer.disposeGpuMesh(cached.gpu);
    }

    var fake = {
      id: '__inst:' + key.length + ':' + (mesh.__instanceKey || '').length,
      mesh: mesh,
      geometryVersion: 0,
    };
    var gpu = renderer.buildGpuMesh(fake);
    var vao = gpu.vaoTri;
    var indices = new Uint32Array(gpu.triCount * 3);
    for (var i = 0; i < indices.length; i++) indices[i] = i;
    var ebo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    var instanceBuf = gl.createBuffer();
    var stride = 16 + 9 + 3; // mat4 + mat3 + vec3, in floats
    var capacity = stride * 4 * 256;
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, capacity, gl.DYNAMIC_DRAW);

    var group = {
      key: key,
      version: version,
      gpu: gpu,
      vao: vao,
      ebo: ebo,
      instanceBuf: instanceBuf,
      count: gpu.triCount * 3,
      stride: stride,
      instanceCapacity: capacity,
    };
    applyInstanceAttribs(gl, group);
    gl.bindVertexArray(null);
    renderer.__instGroups.set(key, group);
    return group;
  }

  function setSharedUniforms(gl, info, renderer, camera, options, objects, width, height) {
    var u = info.uniforms;
    var aspect = width / Math.max(height, 1);
    var view = glmath.mat4LookAt(
      camera.eye,
      [camera.eye[0] + camera.forward[0], camera.eye[1] + camera.forward[1], camera.eye[2] + camera.forward[2]],
      camera.up,
    );
    var proj = glmath.mat4Perspective(camera.fov, aspect, camera.near, camera.far);
    var viewProj = glmath.mat4Multiply(proj, view);
    var sceneLight = null;
    for (var i = 0; i < objects.length; i++) {
      if (objects[i].special === 'light') { sceneLight = objects[i]; break; }
    }
    var lx = sceneLight ? sceneLight.position[0] : -0.45;
    var ly = sceneLight ? sceneLight.position[1] : 0.86;
    var lz = sceneLight ? sceneLight.position[2] : 0.52;
    var len = Math.hypot(lx, ly, lz) || 1;
    gl.uniformMatrix4fv(u.uViewProj, false, viewProj);
    gl.uniform3f(u.uLightDir, lx / len, ly / len, lz / len);
    gl.uniform3f(u.uLightColor, sceneLight && sceneLight.color ? sceneLight.color[0] : 1,
      sceneLight && sceneLight.color ? sceneLight.color[1] : 1,
      sceneLight && sceneLight.color ? sceneLight.color[2] : 1);
    gl.uniform3f(u.uEye, camera.eye[0], camera.eye[1], camera.eye[2]);
    gl.uniform1f(u.uAmbient, options.ambient == null ? 0.45 : options.ambient);
    gl.uniform1i(u.uOutline, 0);
    var shading = { solid: 0, material: 1, rendered: 2, toon: 3, wireframe: 1 }[options.shading];
    gl.uniform1i(u.uShading, shading == null ? 1 : shading);
    var sel = window.__toonInstancing.selectColor || [0.16, 0.78, 0.98];
    gl.uniform3f(u.uSelectColor, sel[0], sel[1], sel[2]);
    gl.uniform3f(u.uOutlineColor, 0.03, 0.04, 0.07);
    gl.uniform3f(u.uBaseColor, 1, 1, 1);
    gl.uniform3f(u.uEmissive, 0, 0, 0);
    gl.uniform3f(u.uTexTint, 1, 1, 1);
    gl.uniform2f(u.uUVRepeat, 1, 1);
    gl.uniform2f(u.uUVOffset, 0, 0);
    gl.uniform1f(u.uUVRotation, 0);
    gl.uniform1i(u.uTexMapping, 0);
    gl.uniform1f(u.uTexStrength, 1);
    gl.uniform1f(u.uSpecular, 1);
    gl.uniform1f(u.uNormalStrength, 1);
    gl.uniform1i(u.uAlphaMode, 0);
    gl.uniform1f(u.uAO, 0);
    gl.uniform1f(u.uBloom, 0);
    gl.uniform1i(u.uUseTexture, 0);
    gl.uniform1i(u.uUseRoughMap, 0);
    gl.uniform1i(u.uUseBumpMap, 0);
    gl.uniform1i(u.uUseVertexColor, 1);
    gl.uniform1i(u.uTexture, 0);
    gl.uniform1i(u.uRoughMap, 1);
    gl.uniform1i(u.uBumpMap, 2);
    gl.uniform2f(u.uViewport, width, height);
    gl.uniform1f(u.uOutlinePx, 1.5);
  }

  function packInstances(renderer, group, members) {
    var gl = renderer.gl;
    var values = new Float32Array(members.length * group.stride);
    var normal = new Float32Array(9);
    var color = [1, 1, 1];
    for (var i = 0; i < members.length; i++) {
      var object = members[i];
      var model = renderer.modelFor(object);
      normalFromModel(model, normal);
      var slot = object.slots && object.slots[0];
      color = slot && slot.color ? slot.color : (object.color || [1, 1, 1]);
      var base = i * group.stride;
      values.set(model, base);
      values.set(normal, base + 16);
      values[base + 25] = color[0];
      values[base + 26] = color[1];
      values[base + 27] = color[2];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, group.instanceBuf);
    var needed = values.byteLength;
    if (needed > group.instanceCapacity) {
      gl.bufferData(gl.ARRAY_BUFFER, Math.max(needed, group.instanceCapacity * 2), gl.DYNAMIC_DRAW);
      applyInstanceAttribs(gl, group);
      group.instanceCapacity = Math.max(needed, group.instanceCapacity * 2);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, values);
    return members.length;
  }

  GLRenderer.prototype.render = function (width, height, objects, camera, options) {
    var renderer = this;
    if (!renderer.__instGroups) renderer.__instGroups = new Map();
    var groups = null;

    try {
      var visible = [];
      for (var i = 0; i < objects.length; i++) {
        var o = objects[i];
        if (!o.special && o.visible !== false && o.mesh && o.mesh.vertices && o.mesh.vertices.length) {
          visible.push(o);
        }
      }
      var byGeometry = new Map();
      for (var j = 0; j < visible.length; j++) {
        var obj = visible[j];
        var version = obj.geometryVersion | 0;
        var key = geometryKey(obj.mesh, version) + '#' + version;
        var list = byGeometry.get(key);
        if (!list) byGeometry.set(key, (list = []));
        list.push(obj);
      }
      groups = [];
      byGeometry.forEach(function (list) { if (list.length > 1) groups.push(list); });
    } catch (err) {
      groups = null;
    }

    if (!groups || !groups.length) {
      origRender.call(renderer, width, height, objects, camera, options);
      return;
    }

    /* Keep the FULL object list for the stock renderer: it prunes its GPU mesh
     * cache against this list, so passing a filtered list would dispose and
     * rebuild the very meshes we are about to instance. Marking `special`
     * makes its draw loop skip them without affecting cache bookkeeping. */
    var hidden = [];
    for (var g = 0; g < groups.length; g++) {
      for (var m = 0; m < groups[g].length; m++) {
        var member = groups[g][m];
        hidden.push({ object: member, special: member.special });
        member.special = '__toonInstanced';
      }
    }
    function restore() {
      for (var r = 0; r < hidden.length; r++) hidden[r].object.special = hidden[r].special;
    }

    try {
      origRender.call(renderer, width, height, objects, camera, options);
      var gl = renderer.gl;
      if (!renderer.__instProgram) renderer.__instProgram = buildProgram(renderer);
      if (!renderer.__instProgram) throw new Error('instanced program unavailable');

      var info = renderer.__instProgram;
      gl.useProgram(info.program);
      setSharedUniforms(gl, info, renderer, camera, options, objects, width, height);
      gl.uniform1i(info.uniforms.uInstanced, 1);
      gl.uniformMatrix4fv(info.uniforms.uModel, false, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);

      var total = 0;
      for (var k = 0; k < groups.length; k++) {
        var members = groups[k];
        var group = ensureGroup(renderer, info, members[0].mesh, members[0].mesh.__instanceKey,
          members[0].geometryVersion | 0);
        var count = packInstances(renderer, group, members);
        gl.bindVertexArray(group.vao);
        gl.drawElementsInstanced(gl.TRIANGLES, group.count, gl.UNSIGNED_INT, 0, count);
        renderer.calls = (renderer.calls || 0) + 1;
        total += count;
      }
      gl.bindVertexArray(null);
      gl.uniform1i(info.uniforms.uInstanced, 0);
      window.__toonInstancing.lastBatch = total;
      restore();
    } catch (err) {
      // Never let instancing break the viewport: redraw everything the old way.
      restore();
      console.warn('[instancing] fallback:', err && err.message ? err.message : err);
      window.__toonInstancing.lastBatch = 0;
      origRender.call(renderer, width, height, objects, camera, options);
    }
  };

  window.__toonInstancing = {
    version: 1,
    groups: function (renderer) { return renderer && renderer.__instGroups ? renderer.__instGroups.size : 0; },
    lastBatch: 0,
  };
})();
