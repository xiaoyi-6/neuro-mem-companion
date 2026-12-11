/**
 * Web Client half of @local/neuro-mem.
 *
 * Two seats:
 *   - `sidebar.footer.action`  the brain glyph beside Settings (the plugin icon area)
 *   - `shell.overlay`          the fullscreen living-brain surface
 *
 * The renderer is self-contained WebGL2: a translucent cortical shell, six
 * organ volumes, fiber tracts and travelling pulses. No 3D library, no iframe,
 * no network — every byte of data arrives from the package's own Host half at
 * `/neuro-mem/*`.
 */

window.__ModuleLoader__.load({
  id: '@local/neuro-mem-companion',
  factory: function (require) {
    'use strict'

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef
    var useCallback = React.useCallback
    var useMemo = React.useMemo

    // Four lanes, because "what happened", "how it felt", "what the rules are"
    // and "what was promised" are remembered differently and must not be lost
    // in one undifferentiated pile.
    var LANES = [
      { key: 'event', short: '事件', label: '发生过的事' },
      { key: 'mood', short: '心情', label: '当时的心情' },
      { key: 'rule', short: '规矩', label: '你定的规矩' },
      { key: 'promise', short: '承诺', label: '答应过的事' },
    ]

    var API = '/neuro-mem-companion'
    var PHASES = ['encode', 'retrieve', 'reconsolidate', 'offline', 'forget', 'wander', 'prospect']
    var PHASE_LABEL = {
      encode: '编码',
      retrieve: '提取',
      reconsolidate: '再巩固',
      offline: '离线',
      forget: '主动遗忘',
      wander: '自发漫游',
      prospect: '前瞻模拟',
    }
    var PULSE_COLOR = {
      content: [0.36, 0.86, 1.0],
      affect: [1.0, 0.56, 0.3],
      modulator: [0.76, 0.5, 1.0],
      broadcast: [1.0, 1.0, 1.0],
    }

    // ---------------------------------------------------------------------
    // Shared open state (launcher and overlay live in different slots)
    // ---------------------------------------------------------------------

    var brain = { open: false, focusNode: null, listeners: [] }

    function setOpen(value) {
      brain.open = value
      for (var i = 0; i < brain.listeners.length; i += 1) brain.listeners[i](value)
    }

    var AUTO_OPEN_KEY = 'neuromem.auto-open'

    function readAutoOpen() {
      try {
        return window.localStorage.getItem(AUTO_OPEN_KEY) === '1'
      } catch (failure) {
        return false
      }
    }

    function writeAutoOpen(value) {
      try {
        window.localStorage.setItem(AUTO_OPEN_KEY, value === true ? '1' : '0')
      } catch (failure) {
        /* storage disabled: the switch still works for this page */
      }
    }

    function useOpenState() {
      var pair = useState(brain.open)
      var value = pair[0]
      var setValue = pair[1]
      useEffect(function () {
        function listener(next) {
          setValue(next)
        }
        brain.listeners.push(listener)
        return function () {
          var at = brain.listeners.indexOf(listener)
          if (at >= 0) brain.listeners.splice(at, 1)
        }
      }, [])
      return value
    }

    // ---------------------------------------------------------------------
    // Math: mat4 / vec3
    // ---------------------------------------------------------------------

    function mat4Identity(out) {
      out[0] = 1; out[1] = 0; out[2] = 0; out[3] = 0
      out[4] = 0; out[5] = 1; out[6] = 0; out[7] = 0
      out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0
      out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1
      return out
    }

    function mat4Perspective(out, fovy, aspect, near, far) {
      var f = 1 / Math.tan(fovy / 2)
      var nf = 1 / (near - far)
      out[0] = f / aspect; out[1] = 0; out[2] = 0; out[3] = 0
      out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0
      out[8] = 0; out[9] = 0; out[10] = (far + near) * nf; out[11] = -1
      out[12] = 0; out[13] = 0; out[14] = 2 * far * near * nf; out[15] = 0
      return out
    }

    function vec3Sub(a, b) {
      return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
    }

    function vec3Cross(a, b) {
      return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
      ]
    }

    function vec3Dot(a, b) {
      return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    }

    function vec3Norm(a) {
      var len = Math.hypot(a[0], a[1], a[2]) || 1
      return [a[0] / len, a[1] / len, a[2] / len]
    }

    function mat4LookAt(out, eye, center, up) {
      var z = vec3Norm(vec3Sub(eye, center))
      var x = vec3Norm(vec3Cross(up, z))
      var y = vec3Cross(z, x)
      out[0] = x[0]; out[1] = y[0]; out[2] = z[0]; out[3] = 0
      out[4] = x[1]; out[5] = y[1]; out[6] = z[1]; out[7] = 0
      out[8] = x[2]; out[9] = y[2]; out[10] = z[2]; out[11] = 0
      out[12] = -vec3Dot(x, eye); out[13] = -vec3Dot(y, eye); out[14] = -vec3Dot(z, eye); out[15] = 1
      return out
    }

    function mat4Multiply(out, a, b) {
      for (var c = 0; c < 4; c += 1) {
        for (var r = 0; r < 4; r += 1) {
          out[c * 4 + r] =
            a[0 * 4 + r] * b[c * 4 + 0] +
            a[1 * 4 + r] * b[c * 4 + 1] +
            a[2 * 4 + r] * b[c * 4 + 2] +
            a[3 * 4 + r] * b[c * 4 + 3]
        }
      }
      return out
    }

    // ---------------------------------------------------------------------
    // Geometry: icosphere for the cortical shell
    // ---------------------------------------------------------------------

    function icosphere(subdiv) {
      var t = (1 + Math.sqrt(5)) / 2
      var verts = [
        [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
        [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
        [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
      ].map(vec3Norm)
      var faces = [
        [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
        [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
        [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
        [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
      ]

      for (var s = 0; s < subdiv; s += 1) {
        var next = []
        var cache = {}
        function midpoint(a, b) {
          var key = a < b ? a + '_' + b : b + '_' + a
          if (cache[key] !== undefined) return cache[key]
          var va = verts[a]
          var vb = verts[b]
          var mid = vec3Norm([(va[0] + vb[0]) / 2, (va[1] + vb[1]) / 2, (va[2] + vb[2]) / 2])
          verts.push(mid)
          cache[key] = verts.length - 1
          return cache[key]
        }
        for (var f = 0; f < faces.length; f += 1) {
          var face = faces[f]
          var a = midpoint(face[0], face[1])
          var b = midpoint(face[1], face[2])
          var c = midpoint(face[2], face[0])
          next.push([face[0], a, c], [face[1], b, a], [face[2], c, b], [a, b, c])
        }
        faces = next
      }

      var positions = new Float32Array(verts.length * 3)
      var normals = new Float32Array(verts.length * 3)
      for (var i = 0; i < verts.length; i += 1) {
        positions[i * 3] = verts[i][0]
        positions[i * 3 + 1] = verts[i][1]
        positions[i * 3 + 2] = verts[i][2]
        normals[i * 3] = verts[i][0]
        normals[i * 3 + 1] = verts[i][1]
        normals[i * 3 + 2] = verts[i][2]
      }
      var indices = new Uint16Array(faces.length * 3)
      for (var j = 0; j < faces.length; j += 1) {
        indices[j * 3] = faces[j][0]
        indices[j * 3 + 1] = faces[j][1]
        indices[j * 3 + 2] = faces[j][2]
      }
      return { positions: positions, normals: normals, indices: indices }
    }

    // ---------------------------------------------------------------------
    // Shaders
    // ---------------------------------------------------------------------

    var VERT_SHELL = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 aPos;',
      'in vec3 aNormal;',
      'uniform mat4 uProj;',
      'uniform mat4 uView;',
      'uniform mat4 uModel;',
      'out vec3 vNormal;',
      'out vec3 vWorld;',
      'void main() {',
      '  vec4 world = uModel * vec4(aPos, 1.0);',
      '  vWorld = world.xyz;',
      '  vNormal = mat3(uModel) * aNormal;',
      '  gl_Position = uProj * uView * world;',
      '}',
    ].join('\n')

    var FRAG_SHELL = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 vNormal;',
      'in vec3 vWorld;',
      'uniform vec3 uCamera;',
      'uniform vec3 uTint;',
      'uniform float uOpacity;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'void main() {',
      '  vec3 n = normalize(vNormal);',
      '  vec3 v = normalize(uCamera - vWorld);',
      '  float facing = abs(dot(n, v));',
      '  float fresnel = pow(1.0 - facing, 2.6);',
      '  float rim = pow(1.0 - facing, 6.0);',
      '  float alpha = uOpacity * (0.13 + fresnel * 1.15 + rim * 0.55);',
      '  vec3 color = uTint * (1.00 + fresnel * 1.55 + rim * 0.95);',
      '  color += vec3(0.30, 0.52, 0.90) * pow(facing, 3.0) * 0.45;',
      '  outColor = vec4(tonemap(color), clamp(alpha, 0.0, 1.0));',
      '}',
    ].join('\n')

    var VERT_ORGAN = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 aPos;',
      'in vec3 aNormal;',
      'uniform mat4 uProj;',
      'uniform mat4 uView;',
      'uniform vec3 uCenter;',
      'uniform float uRadius;',
      'out vec3 vNormal;',
      'out vec3 vWorld;',
      'void main() {',
      '  vec3 world = uCenter + aPos * uRadius;',
      '  vWorld = world;',
      '  vNormal = aNormal;',
      '  gl_Position = uProj * uView * vec4(world, 1.0);',
      '}',
    ].join('\n')

    var FRAG_ORGAN = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 vNormal;',
      'in vec3 vWorld;',
      'uniform vec3 uCamera;',
      'uniform vec3 uColor;',
      'uniform float uIntensity;',
      'uniform float uSelected;',
      'uniform vec4 uClipA;',
      'uniform vec4 uClipB;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'void main() {',
      '  if (dot(vWorld, uClipA.xyz) > uClipA.w) discard;',
      '  if (dot(vWorld, uClipB.xyz) > uClipB.w) discard;',
      '  vec3 n = normalize(vNormal);',
      '  vec3 v = normalize(uCamera - vWorld);',
      '  float facing = abs(dot(n, v));',
      '  float core = pow(facing, 2.2);',
      '  float rim = pow(1.0 - facing, 2.0);',
      '  float alpha = (core * 0.14 + rim * 0.98) * uIntensity;',
      '  vec3 color = uColor * (0.95 + core * 1.10) + vec3(uSelected * 0.55);',
      '  outColor = vec4(tonemap(color), clamp(alpha, 0.0, 1.0));',
      '}',
    ].join('\n')

    var VERT_STRUCT = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 aPos;',
      'in vec3 aNormal;',
      'in vec3 aColor;',
      'in float aAlpha;',
      'uniform mat4 uProj;',
      'uniform mat4 uView;',
      'uniform mat4 uModel;',
      'out vec3 vNormal;',
      'out vec3 vWorld;',
      'out vec3 vColor;',
      'out float vAlpha;',
      'void main() {',
      '  vec4 world = uModel * vec4(aPos, 1.0);',
      '  vWorld = world.xyz;',
      '  vNormal = mat3(uModel) * aNormal;',
      '  vColor = aColor;',
      '  vAlpha = aAlpha;',
      '  gl_Position = uProj * uView * world;',
      '}',
    ].join('\n')

    var FRAG_STRUCT = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 vNormal;',
      'in vec3 vWorld;',
      'in vec3 vColor;',
      'in float vAlpha;',
      'uniform vec3 uCamera;',
      'uniform vec4 uClipA;',
      'uniform vec4 uClipB;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'void main() {',
      '  if (dot(vWorld, uClipA.xyz) > uClipA.w) discard;',
      '  if (dot(vWorld, uClipB.xyz) > uClipB.w) discard;',
      '  vec3 n = normalize(vNormal);',
      '  vec3 v = normalize(uCamera - vWorld);',
      '  float facing = abs(dot(n, v));',
      '  float rim = pow(1.0 - facing, 2.4);',
      '  float body = 0.10 + pow(facing, 1.4) * 0.34 + rim * 0.86;',
      '  vec3 color = vColor * (0.88 + rim * 0.72);',
      '  outColor = vec4(tonemap(color), clamp(vAlpha * body, 0.0, 1.0));',
      '}',
    ].join('\n')

    var VERT_POINT = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 aPos;',
      'in vec3 aColor;',
      'in float aSize;',
      'uniform mat4 uProj;',
      'uniform mat4 uView;',
      'uniform float uScale;',
      'out vec3 vColor;',
      'out vec3 vWorld;',
      'void main() {',
      '  vWorld = aPos;',
      '  vec4 view = uView * vec4(aPos, 1.0);',
      '  gl_Position = uProj * view;',
      '  float depth = max(0.15, -view.z);',
      '  gl_PointSize = clamp(aSize * uScale / depth, 1.0, 48.0);',
      '  vColor = aColor;',
      '}',
    ].join('\n')

    var FRAG_POINT = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 vColor;',
      'in vec3 vWorld;',
      'uniform float uCore;',
      'uniform float uSoft;',
      'uniform float uAlpha;',
      'uniform vec4 uClipA;',
      'uniform vec4 uClipB;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'void main() {',
      '  vec2 d = gl_PointCoord - vec2(0.5);',
      '  float r = length(d) * 2.0;',
      '  if (r > 1.0) discard;',
      '  if (dot(vWorld, uClipA.xyz) > uClipA.w) discard;',
      '  if (dot(vWorld, uClipB.xyz) > uClipB.w) discard;',
      '  float core = pow(max(0.0, 1.0 - r), uCore);',
      '  float halo = pow(max(0.0, 1.0 - r), uSoft);',
      '  // A glassy bead instead of a flat disc: the very centre lifts toward',
      '  // white while the body keeps the organ hue, so dense regions stay',
      '  // readable instead of turning into one grey blob.',
      '  vec3 tint = mix(vColor, vec3(1.0), core * 0.30);',
      '  tint *= 1.02 + core * 1.35 + halo * 0.22;',
      '  float a = clamp(core * 1.08 + halo * 0.17, 0.0, 1.0) * uAlpha;',
      '  outColor = vec4(tonemap(tint), a);',
      '}',
    ].join('\n')

    var VERT_LINE = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 aPos;',
      'in vec3 aColor;',
      'in float aAlpha;',
      'uniform mat4 uProj;',
      'uniform mat4 uView;',
      'out vec3 vColor;',
      'out float vAlpha;',
      'void main() {',
      '  gl_Position = uProj * uView * vec4(aPos, 1.0);',
      '  vColor = aColor;',
      '  vAlpha = aAlpha;',
      '}',
    ].join('\n')

    var FRAG_LINE = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 vColor;',
      'in float vAlpha;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'void main() {',
      '  // Weight rides on alpha, so a strong tract should also read brighter',
      '  // than a faint one; otherwise every fibre looks equally important.',
      '  vec3 tinted = vColor * (0.94 + vAlpha * 1.10);',
      '  outColor = vec4(tonemap(tinted), clamp(vAlpha * 1.15, 0.0, 1.0));',
      '}',
    ].join('\n')

    // --- memory circuit overlay -------------------------------------------
    // Four named pathways are drawn as polylines with a travelling band, so a
    // circuit reads as traffic along a route rather than as a static label.
    var VERT_CIRCUIT = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 aPos;',
      'in vec3 aColor;',
      'in float aFlow;',
      'uniform mat4 uProj;',
      'uniform mat4 uView;',
      'out vec3 vColor;',
      'out float vFlow;',
      'void main() {',
      '  gl_Position = uProj * uView * vec4(aPos, 1.0);',
      '  vColor = aColor;',
      '  vFlow = aFlow;',
      '}',
    ].join('\n')

    var FRAG_CIRCUIT = [
      '#version 300 es',
      'precision highp float;',
      'in vec3 vColor;',
      'in float vFlow;',
      'uniform float uTime;',
      'uniform float uRepeat;',
      'uniform float uSpeed;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'void main() {',
      '  // A moving window along the route. The base alpha keeps the whole',
      '  // pathway readable, the band makes direction obvious.',
      '  float phase = fract(vFlow * uRepeat - uTime * uSpeed);',
      '  float band = smoothstep(0.0, 0.30, phase) * (1.0 - smoothstep(0.30, 0.70, phase));',
      '  float a = 0.16 + band * 0.84;',
      '  outColor = vec4(tonemap(vColor * (0.92 + band * 1.45)), a);',
      '}',
    ].join('\n')

    // --- full-screen pass shaders (background, bloom chain, composite) ---

    var VERT_QUAD = [
      '#version 300 es',
      'precision highp float;',
      'in vec2 aQuad;',
      'out vec2 vUv;',
      'void main() {',
      '  vUv = aQuad * 0.5 + 0.5;',
      '  gl_Position = vec4(aQuad, 0.0, 1.0);',
      '}',
    ].join('\n')

    var FRAG_BG = [
      '#version 300 es',
      'precision highp float;',
      'in vec2 vUv;',
      'uniform vec2 uRes;',
      'uniform float uTime;',
      'uniform vec3 uPhaseColor;',
      'out vec4 outColor;',
      'float tone(float x) { return pow(x / (x + 0.72), 0.92); }',
      'vec3 tonemap(vec3 c) { c = max(c, 0.0) * 1.18; return vec3(tone(c.r), tone(c.g), tone(c.b)); }',
      'float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }',
      'float noise(vec2 p) {',
      '  vec2 i = floor(p);',
      '  vec2 f = fract(p);',
      '  vec2 u = f * f * (3.0 - 2.0 * f);',
      '  float a = hash(i);',
      '  float b = hash(i + vec2(1.0, 0.0));',
      '  float c = hash(i + vec2(0.0, 1.0));',
      '  float d = hash(i + vec2(1.0, 1.0));',
      '  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);',
      '}',
      'float fbm(vec2 p) {',
      '  float v = 0.0;',
      '  float a = 0.5;',
      '  for (int i = 0; i < 5; i++) {',
      '    v += a * noise(p);',
      '    p *= 2.03;',
      '    a *= 0.5;',
      '  }',
      '  return v;',
      '}',
      'void main() {',
      '  vec2 uv = vUv;',
      '  vec2 p = (uv - 0.5) * vec2(uRes.x / max(1.0, uRes.y), 1.0);',
      '  float r = length(p);',
      '  float t = uTime * 0.00004;',
      '  float neb = fbm(p * 2.4 + vec2(t, -t * 0.7));',
      '  float neb2 = fbm(p * 5.1 - vec2(t * 1.6, t));',
      '  vec3 col = vec3(0.070, 0.022, 0.024);',
      '  col += uPhaseColor * pow(neb, 2.2) * 0.34 * smoothstep(1.15, 0.05, r);',
      '  col += uPhaseColor * pow(neb2, 3.0) * 0.22;',
      '  vec2 gp = uv * uRes / 3.0;',
      '  float s1 = hash(floor(gp));',
      '  float s2 = hash(floor(gp) + 17.0);',
      '  float tw = 0.5 + 0.5 * sin(uTime * 0.0016 + s1 * 43.0);',
      '  col += vec3(1.00, 0.94, 0.86) * step(0.9975, s1) * tw * 0.85;',
      '  col += vec3(0.95, 0.72, 0.66) * step(0.9955, s2) * (0.30 + tw * 0.35);',
      '  // Deep-blue halo behind the brain: without it the silhouette sits on',
      '  // flat darkness and the whole scene reads as underexposed.',
      '  col += vec3(0.42, 0.09, 0.09) * pow(smoothstep(0.95, 0.0, r), 2.4) * 0.40;',
      '  col *= 1.0 - smoothstep(0.55, 1.35, r) * 0.5;',
      '  outColor = vec4(tonemap(col), 1.0);',
      '}',
    ].join('\n')

    var FRAG_DOWN = [
      '#version 300 es',
      'precision highp float;',
      'in vec2 vUv;',
      'uniform sampler2D uTex;',
      'uniform vec2 uTexel;',
      'out vec4 outColor;',
      'void main() {',
      '  vec3 c = texture(uTex, vUv).rgb * 0.25;',
      '  c += texture(uTex, vUv + vec2(uTexel.x, 0.0)).rgb * 0.1875;',
      '  c += texture(uTex, vUv - vec2(uTexel.x, 0.0)).rgb * 0.1875;',
      '  c += texture(uTex, vUv + vec2(0.0, uTexel.y)).rgb * 0.1875;',
      '  c += texture(uTex, vUv - vec2(0.0, uTexel.y)).rgb * 0.1875;',
      '  outColor = vec4(c, 1.0);',
      '}',
    ].join('\n')

    var FRAG_BLUR = [
      '#version 300 es',
      'precision highp float;',
      'in vec2 vUv;',
      'uniform sampler2D uTex;',
      'uniform vec2 uDir;',
      'out vec4 outColor;',
      'void main() {',
      '  vec3 sum = texture(uTex, vUv).rgb * 0.227027;',
      '  sum += texture(uTex, vUv + uDir * 1.3846).rgb * 0.316216;',
      '  sum += texture(uTex, vUv - uDir * 1.3846).rgb * 0.316216;',
      '  sum += texture(uTex, vUv + uDir * 3.2308).rgb * 0.070270;',
      '  sum += texture(uTex, vUv - uDir * 3.2308).rgb * 0.070270;',
      '  outColor = vec4(sum, 1.0);',
      '}',
    ].join('\n')

    var FRAG_COMPOSITE = [
      '#version 300 es',
      'precision highp float;',
      'in vec2 vUv;',
      'uniform sampler2D uScene;',
      'uniform sampler2D uBloom;',
      'uniform float uBloomStrength;',
      'uniform float uVignette;',
      'uniform float uExposure;',
      'out vec4 outColor;',
      'void main() {',
      '  vec3 scene = texture(uScene, vUv).rgb;',
      '  vec3 bloom = texture(uBloom, vUv).rgb;',
      '  vec3 col = scene + bloom * uBloomStrength;',
      '  col *= uExposure;',
      '  col = col / (col + vec3(0.72));',
      '  col = pow(max(col, vec3(0.0)), vec3(0.92));',
      '  vec2 d = vUv - vec2(0.5);',
      '  float vig = 1.0 - dot(d, d) * uVignette;',
      '  col *= clamp(vig, 0.0, 1.0);',
      '  outColor = vec4(col, 1.0);',
      '}',
    ].join('\n')

    var PHASE_TINT = {
      encode: [0.92, 0.32, 0.26],
      consolidate: [0.98, 0.72, 0.44],
      reconsolidate: [0.86, 0.42, 0.36],
      offline: [0.52, 0.26, 0.28],
      forget: [0.62, 0.30, 0.34],
      wander: [0.95, 0.68, 0.46],
      prospect: [0.99, 0.84, 0.62],
    }

    /**
     * The eight stages of the reference document, mapped onto the seven phases
     * that already exist. Nothing new is invented on the Host side: this table
     * only decides how an existing phase is drawn.
     *
     * `floor` is the darkest the backdrop may get. It exists because a stage
     * that can drive the frame to black is not an effect, it is a bug that
     * looks like one.
     */
    var STAGE_FX = {
      encode: { label: '短期保持 · 编码', accent: [0.92, 0.36, 0.30], floor: 0.055, glow: 0.55, wave: 0 },
      retrieve: { label: '提取', accent: [0.98, 0.52, 0.42], floor: 0.055, glow: 0.70, wave: 0 },
      consolidate: { label: '巩固', accent: [0.98, 0.76, 0.48], floor: 0.040, glow: 0.85, wave: 1 },
      offline: { label: '巩固 · 睡眠', accent: [0.90, 0.70, 0.44], floor: 0.028, glow: 0.95, wave: 1 },
      reconsolidate: { label: '再巩固', accent: [0.88, 0.46, 0.40], floor: 0.048, glow: 0.60, wave: 0.45 },
      forget: { label: '遗忘', accent: [0.56, 0.30, 0.34], floor: 0.032, glow: 0.90, wave: 0.25 },
      wander: { label: '自发漫游', accent: [0.95, 0.68, 0.46], floor: 0.052, glow: 0.40, wave: 0 },
      prospect: { label: '前瞻模拟', accent: [0.99, 0.86, 0.64], floor: 0.055, glow: 0.50, wave: 0 },
      encodeRaw: { label: '感知输入', accent: [0.96, 0.60, 0.50], floor: 0.055, glow: 0.65, wave: 0 },
    }

    var STAGE_FX_FADE_MS = 2600

    /** Live envelope for the current stage. Presentation only. */
    var stageFx = { phase: '', since: 0, glow: 0 }

    // ---------------------------------------------------------------------
    // Renderer
    // ---------------------------------------------------------------------

    function compile(gl, type, source) {
      var shader = gl.createShader(type)
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        var info = gl.getShaderInfoLog(shader)
        gl.deleteShader(shader)
        throw new Error('shader compile failed: ' + info)
      }
      return shader
    }

    function program(gl, vertSrc, fragSrc) {
      var vs = compile(gl, gl.VERTEX_SHADER, vertSrc)
      var fs = compile(gl, gl.FRAGMENT_SHADER, fragSrc)
      var prog = gl.createProgram()
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('program link failed: ' + gl.getProgramInfoLog(prog))
      }
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      return prog
    }

    function createRenderer(canvas) {
      // Opaque backbuffer on purpose: with alpha:true a failed/empty frame
      // composites to whatever CSS sits behind the canvas, which is exactly
      // how the earlier "black screen" bug hid itself. An opaque context can
      // only ever show the colour this renderer clears to.
      //
      // desynchronized MUST stay off. It requests a low-latency canvas that
      // bypasses the normal compositor path; on Windows/Electron that can
      // present an empty surface even though readPixels() reports a perfectly
      // drawn frame — which is precisely the "probe says fine, screen is
      // black" trap this renderer kept falling into.
      var gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        premultipliedAlpha: false,
        depth: true,
        stencil: false,
        powerPreference: 'default',
        desynchronized: false,
        preserveDrawingBuffer: true,
      })
      if (gl === null) return null

      var shellProg = program(gl, VERT_SHELL, FRAG_SHELL)
      var organProg = program(gl, VERT_ORGAN, FRAG_ORGAN)
      var pointProg = program(gl, VERT_POINT, FRAG_POINT)
      var lineProg = program(gl, VERT_LINE, FRAG_LINE)
      var circuitProg = program(gl, VERT_CIRCUIT, FRAG_CIRCUIT)
      var bgProg = program(gl, VERT_QUAD, FRAG_BG)
      var structProg = program(gl, VERT_STRUCT, FRAG_STRUCT)

      var quadBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

      function bindQuad(prog) {
        var loc = gl.getAttribLocation(prog, 'aQuad')
        if (loc < 0) return
        gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
        gl.enableVertexAttribArray(loc)
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }

      // --- static geometry ---
      var shell = icosphere(5)
      var shellPos = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, shellPos)
      gl.bufferData(gl.ARRAY_BUFFER, shell.positions, gl.STATIC_DRAW)
      var shellNrm = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, shellNrm)
      gl.bufferData(gl.ARRAY_BUFFER, shell.normals, gl.STATIC_DRAW)
      var shellIdx = gl.createBuffer()
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shellIdx)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, shell.indices, gl.STATIC_DRAW)
      var shellCount = shell.indices.length

      var ball = icosphere(4)
      var ballPos = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, ballPos)
      gl.bufferData(gl.ARRAY_BUFFER, ball.positions, gl.STATIC_DRAW)
      var ballNrm = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, ballNrm)
      gl.bufferData(gl.ARRAY_BUFFER, ball.normals, gl.STATIC_DRAW)
      var ballIdx = gl.createBuffer()
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ballIdx)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ball.indices, gl.STATIC_DRAW)
      var ballCount = ball.indices.length

      // The anatomical atlas is static geometry: one merged bucket per depth
      // level, built once from /atlas and reused for the life of the page.
      var unitIco = icosphere(2)
      var anatBatches = []

      // P3: a node inherits the colour of the structure it sits in, so the
      // atlas stays the single source of truth for anatomy and for node tint.
      var structColorById = {}
      var structKindById = {}
      var highlightKind = null

      // --- dynamic buffers ---
      var nodePos = gl.createBuffer()
      var nodeColor = gl.createBuffer()
      var nodeSize = gl.createBuffer()
      var linePos = gl.createBuffer()
      var lineColor = gl.createBuffer()
      var lineAlpha = gl.createBuffer()
      var pulsePos = gl.createBuffer()
      var pulseColor = gl.createBuffer()
      var pulseSize = gl.createBuffer()
      var circuitPos = gl.createBuffer()
      var circuitColor = gl.createBuffer()
      var circuitFlow = gl.createBuffer()
      var circuitCount = 0

      var state = {
        nodes: [],
        edges: [],
        organs: [],
        pulses: [],
        phase: 'encode',
        index: new Map(),
        nodeCount: 0,
        lineCount: 0,
        pulseCount: 0,
        maxDegree: 1,
      }

      var camera = {
        yaw: 0.62,
        pitch: 0.26,
        distance: 2.9,
        target: [0, 0.02, 0],
      }

      // Six fixed viewpoints. Interactive drag still works; a preset is
      // just a destination, not a mode.
      var CAMERA_PRESETS = {
        V1: { yaw: 0.62, pitch: 0.26, distance: 2.9, target: [0, 0.02, 0] },
        V2: { yaw: 1.92, pitch: 0.08, distance: 2.7, target: [0, 0.02, 0] },
        V3: { yaw: 3.14, pitch: 0.24, distance: 2.8, target: [0, 0.02, 0] },
        V4: { yaw: -0.62, pitch: -0.16, distance: 2.65, target: [0, 0.0, 0] },
        V5: { yaw: 0.62, pitch: 1.28, distance: 2.6, target: [0, 0.02, 0] },
        V6: { yaw: 0.62, pitch: 0.02, distance: 1.65, target: [0, 0.10, 0] },
      }
      var camAnim = null
      var clipMode = 'off'
      var clipPos = 0
      var levelMode = 2

      // Circuit control points are world coordinates (atlas bu * SCENE_SCALE).
      // They are literal on purpose: a pathway is anatomy, not a layout
      // decision, so it must not move when the graph grows.
      var CIRCUITS = [
        {
          id: 'trisynaptic',
          label: '\u4e09\u7a81\u89e6\u56de\u8def',
          color: [0.42, 0.86, 0.62],
          paths: [[
            [-0.48, -0.03, 0.09], [-0.45, -0.075, -0.06], [-0.42, -0.105, -0.165],
            [-0.4125, -0.108, -0.195], [-0.423, -0.1125, -0.1875], [-0.432, -0.117, -0.177],
            [-0.435, -0.123, -0.162], [-0.429, -0.1275, -0.15],
          ]],
        },
        {
          id: 'papez',
          label: 'Papez \u73af',
          color: [0.96, 0.78, 0.36],
          paths: [[
            [-0.42, -0.12, -0.18], [-0.33, -0.03, 0.03], [-0.18, 0.03, 0.12],
            [-0.045, -0.03, 0.09], [-0.033, -0.18, 0.06], [-0.033, -0.222, 0.045],
            [-0.063, -0.03, -0.03], [0.0, 0.16, 0.20], [-0.20, 0.20, 0.10],
            [-0.36, -0.02, 0.02], [-0.42, -0.12, -0.18],
          ]],
        },
        {
          id: 'gating',
          label: '\u4e18\u8111\u76ae\u5c42\u95e8\u63a7',
          color: [0.56, 0.72, 1.0],
          paths: [[
            [-0.063, -0.03, -0.03], [-0.15, 0.12, 0.06], [-0.285, 0.33, 0.24],
            [-0.32, 0.36, 0.05], [-0.20, 0.12, -0.04], [-0.063, -0.03, -0.03],
          ]],
        },
        {
          id: 'basal',
          label: '\u57fa\u5e95\u8d1f\u4e09\u901a\u8def',
          color: [0.92, 0.52, 0.72],
          paths: [
            [[-0.285, 0.33, 0.24], [-0.15, 0.03, 0.03], [-0.247, -0.053, 0.015], [-0.063, -0.03, -0.03]],
            [[-0.285, 0.33, 0.24], [-0.30, -0.03, 0.03], [-0.247, -0.053, 0.015], [-0.12, -0.18, -0.03], [-0.075, -0.195, -0.045], [-0.063, -0.03, -0.03]],
            [[-0.285, 0.33, 0.24], [-0.16, 0.10, 0.02], [-0.12, -0.18, -0.03], [-0.075, -0.195, -0.045], [-0.063, -0.03, -0.03]],
          ],
        },
      ]
      var circuitOnLocal = { trisynaptic: false, papez: false, gating: false, basal: false }
      var colorMode = 'structure'
      var colorFrom = 'structure'
      var colorFade = 1
      var colorFadeStart = 0
      var COLOR_FADE_MS = 400


      var view = new Float32Array(16)
      var proj = new Float32Array(16)
      var model = new Float32Array(16)
      mat4Identity(model)

      var selected = null
      var hovered = null
      var showShell = true
      var showAnatomy = true
      var pureMode = false
      var autoRotate = false
      var quality = 2 // 0 low · 1 mid · 2 high
      var dprCap = 2.5

      var Q = [
        { edges: 2200, seg: 2, dpr: 1.3, halo: 1.35 },
        { edges: 6000, seg: 4, dpr: 1.9, halo: 1.65 },
        { edges: 20000, seg: 6, dpr: 2.75, halo: 2.0 },
      ]

      function pushEllipsoid(bucket, structure) {
        if (!structure.world || !structure.worldRadii) return
        var w = structure.world
        var r = structure.worldRadii
        var col = structure.color ?? [0.6, 0.7, 0.9]
        var base = bucket.pos.length / 3
        var p = unitIco.positions
        for (var i = 0; i < p.length; i += 3) {
          var px = p[i]
          var py = p[i + 1]
          var pz = p[i + 2]
          bucket.pos.push(w[0] + px * r[0], w[1] + py * r[1], w[2] + pz * r[2])
          // Gradient normal of an ellipsoid, so lighting follows the squash
          // rather than the sphere it was built from.
          var nx = px / Math.max(1e-6, r[0])
          var ny = py / Math.max(1e-6, r[1])
          var nz = pz / Math.max(1e-6, r[2])
          var len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1
          bucket.nrm.push(nx / len, ny / len, nz / len)
          bucket.col.push(col[0], col[1], col[2])
          bucket.alp.push(structure.opacity)
        }
        var idx = unitIco.indices
        for (var k = 0; k < idx.length; k += 1) bucket.idx.push(base + idx[k])
      }

      function pushQuad(bucket, a, b, side, w, col, alpha) {
        var o = [side[0] * w, side[1] * w, side[2] * w]
        var a0 = [a[0] - o[0], a[1] - o[1], a[2] - o[2]]
        var a1 = [a[0] + o[0], a[1] + o[1], a[2] + o[2]]
        var b0 = [b[0] - o[0], b[1] - o[1], b[2] - o[2]]
        var b1 = [b[0] + o[0], b[1] + o[1], b[2] + o[2]]
        var base = bucket.pos.length / 3
        var verts = [a0, a1, b1, a0, b1, b0]
        for (var i = 0; i < verts.length; i += 1) {
          bucket.pos.push(verts[i][0], verts[i][1], verts[i][2])
          bucket.nrm.push(side[0], side[1], side[2])
          bucket.col.push(col[0], col[1], col[2])
          bucket.alp.push(alpha)
        }
        for (var k = 0; k < 6; k += 1) bucket.idx.push(base + k)
      }

      /**
       * A tract is a polyline, not a volume. Two crossed ribbons per segment
       * give it thickness from every angle without a tube's vertex cost — and
       * a fibre you can only see edge-on is a fibre that vanishes.
       */
      function pushRibbon(bucket, structure, scale) {
        var pts = structure.points
        if (!pts || pts.length < 2) return
        var col = structure.color ?? [0.6, 0.7, 0.9]
        var w = structure.kind === 'tract' ? 0.0075 : 0.0055
        for (var s = 0; s + 1 < pts.length; s += 1) {
          var a = [pts[s][0] * scale, pts[s][1] * scale, pts[s][2] * scale]
          var b = [pts[s + 1][0] * scale, pts[s + 1][1] * scale, pts[s + 1][2] * scale]
          var d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
          var dl = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) || 1
          d = [d[0] / dl, d[1] / dl, d[2] / dl]
          var up = Math.abs(d[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0]
          var u = [d[1] * up[2] - d[2] * up[1], d[2] * up[0] - d[0] * up[2], d[0] * up[1] - d[1] * up[0]]
          var ul = Math.sqrt(u[0] * u[0] + u[1] * u[1] + u[2] * u[2]) || 1
          u = [u[0] / ul, u[1] / ul, u[2] / ul]
          var v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]]
          pushQuad(bucket, a, b, u, w, col, structure.opacity)
          pushQuad(bucket, a, b, v, w, col, structure.opacity)
        }
      }

      function buildAnatomy(atlas) {
        var structures = Array.isArray(atlas?.structures) ? atlas.structures : []
        var scale = Number(atlas?.scale) || 1
        var buckets = {}
        for (var i = 0; i < structures.length; i += 1) {
          var s = structures[i]
          var level = Number(s.level) || 3
          if (buckets[level] === undefined) {
            buckets[level] = { pos: [], nrm: [], col: [], alp: [], idx: [], level: level }
          }
          // Deep nuclei read denser and brighter; the surface lobes stay thin so
          // the fibres underneath remain the thing you notice.
          var kind = s.kind ?? 'nucleus'
          s.opacity = kind === 'tract' ? 0.34
            : kind === 'ventricle' ? 0.22
            : kind === 'lobe' ? 0.20
            : kind === 'trunk' ? 0.26
            : 0.46
          if (s.shape === 'arc' && Array.isArray(s.points) && s.points.length >= 2) {
            pushRibbon(buckets[level], s, scale)
          } else {
            pushEllipsoid(buckets[level], s)
          }
        }
        var out = []
        for (var key in buckets) {
          if (!Object.prototype.hasOwnProperty.call(buckets, key)) continue
          var bucket = buckets[key]
          if (bucket.pos.length === 0) continue
          var posBuf = gl.createBuffer()
          gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(bucket.pos), gl.STATIC_DRAW)
          var nrmBuf = gl.createBuffer()
          gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf)
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(bucket.nrm), gl.STATIC_DRAW)
          var colBuf = gl.createBuffer()
          gl.bindBuffer(gl.ARRAY_BUFFER, colBuf)
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(bucket.col), gl.STATIC_DRAW)
          var alpBuf = gl.createBuffer()
          gl.bindBuffer(gl.ARRAY_BUFFER, alpBuf)
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(bucket.alp), gl.STATIC_DRAW)
          var idxBuf = gl.createBuffer()
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf)
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(bucket.idx), gl.STATIC_DRAW)
          out.push({
            level: bucket.level,
            pos: posBuf,
            nrm: nrmBuf,
            col: colBuf,
            alpha: alpBuf,
            idx: idxBuf,
            count: bucket.idx.length,
          })
        }
        return out
      }

      function releaseAnatomy() {
        for (var i = 0; i < anatBatches.length; i += 1) {
          var batch = anatBatches[i]
          gl.deleteBuffer(batch.pos)
          gl.deleteBuffer(batch.nrm)
          gl.deleteBuffer(batch.col)
          gl.deleteBuffer(batch.alpha)
          gl.deleteBuffer(batch.idx)
        }
        anatBatches = []
      }

      function setAnatomy(atlas) {
        releaseAnatomy()
        anatBatches = buildAnatomy(atlas)
        structColorById = {}
        structKindById = {}
        var list = Array.isArray(atlas?.structures) ? atlas.structures : []
        for (var i = 0; i < list.length; i += 1) {
          var entry = list[i]
          if (entry === null || entry === undefined || entry.id === undefined) continue
          if (Array.isArray(entry.color)) structColorById[entry.id] = entry.color
          structKindById[entry.id] = entry.kind ?? 'nucleus'
        }
        // Colours changed, so the node buffers are stale until repainted.
        paintNodes()
        return anatBatches.length
      }

      /** Base colour for one node under one of the three colour modes. */
      function baseFor(node, mode) {
        if (mode === 'phase') {
          // Phase tint answers "what is the brain doing", so it must win over
          // the anatomy hue without erasing which organ the node belongs to.
          var tint = PHASE_TINT[state.phase] ?? PHASE_TINT.encode
          var organ = organColor(node.organ)
          return [
            organ[0] * 0.45 + tint[0] * 0.55,
            organ[1] * 0.45 + tint[1] * 0.55,
            organ[2] * 0.45 + tint[2] * 0.55,
          ]
        }
        if (mode === 'heat') {
          var act = Math.max(0, Math.min(1, node.activation ?? 0))
          return [0.24 + act * 0.76, 0.30 + act * 0.58, 0.58 + act * 0.28]
        }
        var structureId = node.structure ?? null
        return structureId !== null && structColorById[structureId] !== undefined
          ? structColorById[structureId]
          : organColor(node.organ)
      }

      /** Advance the 0.4 s cross-fade; returns true while a repaint was needed. */
      function stepColorMix(now) {
        if (colorFade >= 1) return false
        var t = (now - colorFadeStart) / COLOR_FADE_MS
        if (t >= 1) {
          colorFade = 1
          paintNodes()
          return true
        }
        colorFade = Math.max(0, Math.min(1, t))
        paintNodes()
        return true
      }

      function setColorMode(mode) {
        if (mode !== 'phase' && mode !== 'heat' && mode !== 'structure') return colorMode
        if (mode === colorMode) return colorMode
        colorFrom = colorMode
        colorMode = mode
        colorFade = 0
        colorFadeStart = performance.now()
        return colorMode
      }

      /** Flatten every enabled circuit into line pairs with a flow coordinate. */
      function buildCircuits() {
        var pos = []
        var col = []
        var flow = []
        for (var c = 0; c < CIRCUITS.length; c += 1) {
          var circuit = CIRCUITS[c]
          if (circuitOnLocal[circuit.id] !== true) continue
          for (var p = 0; p < circuit.paths.length; p += 1) {
            var path = circuit.paths[p]
            var total = 0
            var q
            for (q = 1; q < path.length; q += 1) {
              total += Math.hypot(path[q][0] - path[q - 1][0], path[q][1] - path[q - 1][1], path[q][2] - path[q - 1][2])
            }
            if (total === 0) continue
            var walked = 0
            for (q = 1; q < path.length; q += 1) {
              var a = path[q - 1]
              var b = path[q]
              var seg = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
              var steps = Math.max(2, Math.ceil(seg / 0.012))
              for (var t = 0; t < steps; t += 1) {
                var f0 = (walked + seg * (t / steps)) / total
                var f1 = (walked + seg * ((t + 1) / steps)) / total
                var u0 = t / steps
                var u1 = (t + 1) / steps
                pos.push(a[0] + (b[0] - a[0]) * u0, a[1] + (b[1] - a[1]) * u0, a[2] + (b[2] - a[2]) * u0)
                pos.push(a[0] + (b[0] - a[0]) * u1, a[1] + (b[1] - a[1]) * u1, a[2] + (b[2] - a[2]) * u1)
                col.push(circuit.color[0], circuit.color[1], circuit.color[2], circuit.color[0], circuit.color[1], circuit.color[2])
                flow.push(f0, f1)
              }
              walked += seg
            }
          }
        }
        circuitCount = pos.length / 3
        if (circuitCount === 0) return 0
        gl.bindBuffer(gl.ARRAY_BUFFER, circuitPos)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, circuitColor)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, circuitFlow)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(flow), gl.DYNAMIC_DRAW)
        return circuitCount
      }

      function setCircuits(next) {
        var map = next ?? {}
        for (var key in circuitOnLocal) {
          if (Object.prototype.hasOwnProperty.call(circuitOnLocal, key)) {
            circuitOnLocal[key] = map[key] === true
          }
        }
        buildCircuits()
        return Object.assign({}, circuitOnLocal)
      }

      function organColor(id) {
        for (var i = 0; i < state.organs.length; i += 1) {
          if (state.organs[i].id === id) return state.organs[i].color
        }
        return [0.6, 0.7, 0.9]
      }

      /** Recolour node buffers from current activation — used by the delta path. */
      function paintNodes() {
        var n = state.nodes.length
        if (n === 0) return
        var colors = new Float32Array(n * 3)
        var sizes = new Float32Array(n)
        for (var j = 0; j < n; j += 1) {
          var node = state.nodes[j]
          // The atlas decides what a node is standing in; the organ is only
          // the fallback for nodes the atlas never placed (old graphs, bad
          // seeds, anything ingested before P1 existed).
          var structureId = node.structure ?? null
          var base = baseFor(node, colorMode)
          if (colorFade < 1) {
            var previous = baseFor(node, colorFrom)
            base = [
              previous[0] + (base[0] - previous[0]) * colorFade,
              previous[1] + (base[1] - previous[1]) * colorFade,
              previous[2] + (base[2] - previous[2]) * colorFade,
            ]
          }
          var structKind = structureId !== null ? structKindById[structureId] ?? null : null
          // Legend focus: everything outside the chosen class fades back but
          // never disappears, because a dimmed memory is still a memory.
          var dim = highlightKind !== null && structKind !== highlightKind ? 0.18 : 1
          var act = node.activation ?? 0
          var strength = node.strength ?? 1
          // Keep the organ hue intact. Adding a flat white term here made every
          // saturated node turn grey-white once activation pinned at 1.0.
          // Sleeping memories stay visible but muted: deep is dimmest, and
          // neither state is ever hidden, because asleep is not deleted.
          var phase = node.lifecycle ?? 'active'
          var sleepDim = phase === 'deep' ? 0.30 : phase === 'dormant' ? 0.52 : 1
          var heat = (0.62 + act * 0.42 + strength * 0.16) * sleepDim
          colors[j * 3] = Math.min(1, (base[0] * heat + act * 0.06) * dim)
          colors[j * 3 + 1] = Math.min(1, (base[1] * heat + act * 0.05) * dim)
          colors[j * 3 + 2] = Math.min(1, (base[2] * heat + act * 0.04) * dim)
          var degree = node.degree ?? 0
          var hub = 1 + Math.min(0.55, Math.log(1 + degree) * 0.12)
          // World-unit radii: the point shader multiplies by canvas.height*scale,
          // so 8..40 here blew every sprite up to the 48px clamp and smeared the
          // whole canvas into one blob.
          var kind = node.kind === 'persona' ? 2.6 : node.kind === 'skill' ? 1.5 : node.kind === 'chapter' ? 1.2 : 1.0
          sizes[j] = kind * (0.7 + (node.salience ?? 0.5) * 0.5) * (1 + act * 0.45) * hub
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, nodeColor)
        gl.bufferData(gl.ARRAY_BUFFER, colors, gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, nodeSize)
        gl.bufferData(gl.ARRAY_BUFFER, sizes, gl.DYNAMIC_DRAW)
      }

      /** Quadratic-bezier fiber, bowed away from the brain centre. */
      function fiberVertices(a, b, seg, lp, lc, la, k, ca, cb, alpha) {
        var ax = a[0], ay = a[1], az = a[2]
        var bx = b[0], by = b[1], bz = b[2]
        var mx = (ax + bx) / 2, my = (ay + by) / 2, mz = (az + bz) / 2
        var len = Math.hypot(bx - ax, by - ay, bz - az)
        var bow = 0.11 + len * 0.16
        var norm = Math.hypot(mx, my, mz) || 1
        var cx = mx + (mx / norm) * bow
        var cy = my + (my / norm) * bow
        var cz = mz + (mz / norm) * bow
        var px = ax, py = ay, pz = az
        for (var s = 1; s <= seg; s += 1) {
          var t = s / seg
          var it = 1 - t
          var qx = it * it * ax + 2 * it * t * cx + t * t * bx
          var qy = it * it * ay + 2 * it * t * cy + t * t * by
          var qz = it * it * az + 2 * it * t * cz + t * t * bz
          lp[k * 6] = px; lp[k * 6 + 1] = py; lp[k * 6 + 2] = pz
          lp[k * 6 + 3] = qx; lp[k * 6 + 4] = qy; lp[k * 6 + 5] = qz
          var f0 = (s - 1) / seg
          var f1 = t
          lc[k * 6] = ca[0] * (1 - f0) + cb[0] * f0
          lc[k * 6 + 1] = ca[1] * (1 - f0) + cb[1] * f0
          lc[k * 6 + 2] = ca[2] * (1 - f0) + cb[2] * f0
          lc[k * 6 + 3] = ca[0] * (1 - f1) + cb[0] * f1
          lc[k * 6 + 4] = ca[1] * (1 - f1) + cb[1] * f1
          lc[k * 6 + 5] = ca[2] * (1 - f1) + cb[2] * f1
          la[k * 2] = alpha
          la[k * 2 + 1] = alpha
          px = qx; py = qy; pz = qz
          k += 1
        }
        return k
      }

      function buildFibers() {
        var spec = Q[quality]
        var cap = Math.min(state.edges.length, spec.edges)
        var sorted = state.edges.slice().sort(function (a, b) { return (b.w ?? 0) - (a.w ?? 0) })
        var drawn = sorted.slice(0, cap)
        var seg = spec.seg
        var lp = new Float32Array(drawn.length * seg * 6)
        var lc = new Float32Array(drawn.length * seg * 6)
        var la = new Float32Array(drawn.length * seg * 2)
        var k = 0
        for (var e = 0; e < drawn.length; e += 1) {
          var edge = drawn[e]
          var a = state.index.get(edge.a)
          var b = state.index.get(edge.b)
          if (a === undefined || b === undefined) continue
          var act = ((a.activation ?? 0) + (b.activation ?? 0)) / 2
          var ca = organColor(a.organ)
          var cb = organColor(b.organ)
          // Fibers are the densest layer in the scene: keep them dim and
          // semi-transparent, otherwise hundreds of overlapping tracts
          // accumulate into a white cloud at the centre of the brain.
          var boost = 0.62 + act * 0.48
          var alpha = 0.045 + (edge.w ?? 0.3) * 0.085 + act * 0.16
          k = fiberVertices(
            a.pos ?? [0, 0, 0],
            b.pos ?? [0, 0, 0],
            seg,
            lp,
            lc,
            la,
            k,
            [ca[0] * boost, ca[1] * boost, ca[2] * boost],
            [cb[0] * boost, cb[1] * boost, cb[2] * boost],
            alpha,
          )
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, linePos)
        gl.bufferData(gl.ARRAY_BUFFER, lp.subarray(0, k * 6), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, lineColor)
        gl.bufferData(gl.ARRAY_BUFFER, lc.subarray(0, k * 6), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, lineAlpha)
        gl.bufferData(gl.ARRAY_BUFFER, la.subarray(0, k * 2), gl.DYNAMIC_DRAW)
        state.lineCount = k * 2
      }

      function setData(next) {
        state.nodes = Array.isArray(next.nodes) ? next.nodes : []
        state.edges = Array.isArray(next.edges) ? next.edges : []
        state.organs = Array.isArray(next.organs) ? next.organs : []
        state.phase = next.phase ?? 'encode'
        state.index = new Map()
        var maxDeg = 1
        for (var i = 0; i < state.nodes.length; i += 1) {
          state.index.set(state.nodes[i].id, state.nodes[i])
          if ((state.nodes[i].degree ?? 0) > maxDeg) maxDeg = state.nodes[i].degree
        }
        state.maxDegree = maxDeg
        if (Array.isArray(next.pulses)) state.pulses = next.pulses

        var n = state.nodes.length
        var positions = new Float32Array(n * 3)
        for (var j = 0; j < n; j += 1) {
          var pos = state.nodes[j].pos ?? [0, 0, 0]
          positions[j * 3] = pos[0]
          positions[j * 3 + 1] = pos[1]
          positions[j * 3 + 2] = pos[2]
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, nodePos)
        gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW)
        state.nodeCount = n
        paintNodes()
        buildFibers()
      }

      /** Apply a delta snapshot: activation + pulses only, no geometry rebuild. */
      function applyDelta(delta) {
        if (Array.isArray(delta.activation)) {
          for (var i = 0; i < state.nodes.length; i += 1) state.nodes[i].activation = 0
          for (var j = 0; j < delta.activation.length; j += 1) {
            var pair = delta.activation[j]
            var node = state.index.get(pair[0])
            if (node !== undefined) node.activation = pair[1]
          }
          paintNodes()
        }
        if (Array.isArray(delta.pulses)) state.pulses = delta.pulses
        if (typeof delta.phase === 'string') state.phase = delta.phase
      }

      function updatePulses(now) {
        var alive = state.pulses
        if (alive.length === 0) {
          state.pulseCount = 0
          return
        }
        var positions = new Float32Array(alive.length * 3)
        var colors = new Float32Array(alive.length * 3)
        var sizes = new Float32Array(alive.length)
        var count = 0
        for (var i = 0; i < alive.length; i += 1) {
          var pulse = alive[i]
          var a = state.index.get(pulse.from)
          var b = state.index.get(pulse.to)
          if (a === undefined || b === undefined) continue
          var ap = a.pos ?? [0, 0, 0]
          var bp = b.pos ?? [0, 0, 0]
          var progress = (((now - (pulse.t ?? now)) / 1500) % 1 + 1) % 1
          positions[count * 3] = ap[0] + (bp[0] - ap[0]) * progress
          positions[count * 3 + 1] = ap[1] + (bp[1] - ap[1]) * progress
          positions[count * 3 + 2] = ap[2] + (bp[2] - ap[2]) * progress
          var color = PULSE_COLOR[pulse.kind] ?? PULSE_COLOR.content
          var fade = Math.sin(progress * Math.PI)
          colors[count * 3] = color[0] * (0.55 + fade)
          colors[count * 3 + 1] = color[1] * (0.55 + fade)
          colors[count * 3 + 2] = color[2] * (0.55 + fade)
          sizes[count] = 6 + (pulse.strength ?? 0.5) * 11
          count += 1
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, pulsePos)
        gl.bufferData(gl.ARRAY_BUFFER, positions.subarray(0, count * 3), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, pulseColor)
        gl.bufferData(gl.ARRAY_BUFFER, colors.subarray(0, count * 3), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, pulseSize)
        gl.bufferData(gl.ARRAY_BUFFER, sizes.subarray(0, count), gl.DYNAMIC_DRAW)
        state.pulseCount = count
      }

      function cameraEye() {
        var cp = Math.cos(camera.pitch)
        return [
          camera.target[0] + camera.distance * cp * Math.sin(camera.yaw),
          camera.target[1] + camera.distance * Math.sin(camera.pitch),
          camera.target[2] + camera.distance * cp * Math.cos(camera.yaw),
        ]
      }

      function bindAttrib(prog, name, buffer, size) {
        var loc = gl.getAttribLocation(prog, name)
        if (loc < 0) return
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.enableVertexAttribArray(loc)
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0)
      }

      function drawPoints(scale, core, soft, alpha, count) {
        gl.uniform1f(gl.getUniformLocation(pointProg, 'uScale'), canvas.height * scale)
        gl.uniform1f(gl.getUniformLocation(pointProg, 'uCore'), core)
        gl.uniform1f(gl.getUniformLocation(pointProg, 'uSoft'), soft)
        gl.uniform1f(gl.getUniformLocation(pointProg, 'uAlpha'), alpha)
        gl.drawArrays(gl.POINTS, 0, count)
      }

      /**
       * Advance the presentation envelope. A stage is loud when it begins and
       * settles back to the resting look, which is how a real transition reads:
       * something happened, then the brain went back to being a brain.
       */
      function stepStageFx(now) {
        if (state.phase !== stageFx.phase) {
          stageFx.phase = state.phase
          stageFx.since = now
        }
        var age = now - stageFx.since
        if (!(age > 0)) age = 0
        var t = age / STAGE_FX_FADE_MS
        if (t > 1) t = 1
        var e = 1 - t
        stageFx.glow = e * e
      }

      /** 0.6 s eased move between two camera poses. */
      function stepCamera(now) {
        if (camAnim === null) return
        var t = (now - camAnim.start) / camAnim.duration
        if (!(t > 0)) t = 0
        if (t > 1) t = 1
        var e = t * t * (3 - 2 * t)
        camera.yaw = camAnim.from.yaw + (camAnim.to.yaw - camAnim.from.yaw) * e
        camera.pitch = camAnim.from.pitch + (camAnim.to.pitch - camAnim.from.pitch) * e
        camera.distance = camAnim.from.distance + (camAnim.to.distance - camAnim.from.distance) * e
        for (var i = 0; i < 3; i += 1) {
          camera.target[i] = camAnim.from.target[i] + (camAnim.to.target[i] - camAnim.from.target[i]) * e
        }
        if (t >= 1) camAnim = null
      }

      function preset(name) {
        var to = CAMERA_PRESETS[name] ?? CAMERA_PRESETS.V1
        var clock = typeof performance !== 'undefined' ? performance.now() : Date.now()
        camAnim = {
          from: { yaw: camera.yaw, pitch: camera.pitch, distance: camera.distance, target: camera.target.slice() },
          to: { yaw: to.yaw, pitch: to.pitch, distance: to.distance, target: to.target.slice() },
          start: clock,
          duration: 600,
        }
        return name
      }

      /**
       * Clipping is one plane, expressed as dot(world, n) > d. Disabled planes
       * sit far outside the brain so the shader needs no branch.
       */
      function clipUniforms(prog) {
        var a = [0, 0, 0, 1000]
        var b = [0, 0, 0, 1000]
        var p = clipPos
        if (clipMode === 'x+') a = [1, 0, 0, p]
        else if (clipMode === 'x-') a = [-1, 0, 0, -p]
        else if (clipMode === 'y+') a = [0, 1, 0, p]
        else if (clipMode === 'y-') a = [0, -1, 0, -p]
        else if (clipMode === 'z+') a = [0, 0, 1, p]
        else if (clipMode === 'z-') a = [0, 0, -1, -p]
        gl.uniform4fv(gl.getUniformLocation(prog, 'uClipA'), new Float32Array(a))
        gl.uniform4fv(gl.getUniformLocation(prog, 'uClipB'), new Float32Array(b))
      }

      function drawScene(now) {
        var width = canvas.width
        var height = canvas.height
        // Forward render straight into the opaque default framebuffer. No
        // offscreen pass, no tonemap dependency: whatever happens below, the
        // frame can only ever be as dark as this clear colour.
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, width, height)
        var stage = STAGE_FX[state.phase] ?? STAGE_FX.encodeRaw
        var glow = stageFx.glow
        // True black, not navy. The old base was [0.062, 0.085, 0.150], which
        // reads as a blue screen rather than a dark room. On black the fibres
        // are the only structure in the frame, and the phase accent only lifts
        // the floor a hair so the sphere still has an edge to sit against.
        var base = [0.0, 0.0, 0.0]
        var mixK = glow * 0.55
        gl.clearColor(
          Math.max(stage.floor * 0.40, base[0] + (stage.accent[0] * 0.10 - base[0]) * mixK),
          Math.max(stage.floor * 0.26, base[1] + (stage.accent[1] * 0.08 - base[1]) * mixK),
          Math.max(stage.floor * 0.18, base[2] + (stage.accent[2] * 0.08 - base[2]) * mixK),
          1,
        )
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

        // --- procedural nebula backdrop ---
        if (!pureMode) {
          gl.disable(gl.DEPTH_TEST)
          gl.depthMask(false)
          gl.disable(gl.BLEND)
          gl.useProgram(bgProg)
          gl.uniform2f(gl.getUniformLocation(bgProg, 'uRes'), width, height)
          gl.uniform1f(gl.getUniformLocation(bgProg, 'uTime'), now)
          var tint = PHASE_TINT[state.phase] ?? PHASE_TINT.encode
          // Weight red over green and green over blue so the haze stays warm;
          // an even blend pulled the backdrop toward violet.
          tint = [
            tint[0] * 0.70 + stage.accent[0] * 0.30,
            tint[1] * 0.55 + stage.accent[1] * 0.25,
            tint[2] * 0.40 + stage.accent[2] * 0.12,
          ]
          gl.uniform3fv(gl.getUniformLocation(bgProg, 'uPhaseColor'), new Float32Array(tint))
          bindQuad(bgProg)
          gl.enable(gl.DEPTH_TEST)
          gl.depthMask(true)
          gl.enable(gl.BLEND)
        }

        stepCamera(now)
        stepStageFx(now)
        stepColorMix(now)
        if (autoRotate && camAnim === null) camera.yaw += 0.0022

        var eye = cameraEye()
        mat4Perspective(proj, Math.PI / 4, width / Math.max(1, height), 0.05, 60)
        mat4LookAt(view, eye, camera.target, [0, 1, 0])

        gl.enable(gl.BLEND)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        gl.enable(gl.DEPTH_TEST)
        gl.depthMask(true)

        // --- cortical shell ---
        if (showShell && !pureMode) {
          gl.useProgram(shellProg)
          gl.uniformMatrix4fv(gl.getUniformLocation(shellProg, 'uProj'), false, proj)
          gl.uniformMatrix4fv(gl.getUniformLocation(shellProg, 'uView'), false, view)
          gl.uniformMatrix4fv(gl.getUniformLocation(shellProg, 'uModel'), false, model)
          gl.uniform3fv(gl.getUniformLocation(shellProg, 'uCamera'), new Float32Array(eye))
          gl.uniform3fv(
            gl.getUniformLocation(shellProg, 'uTint'),
            new Float32Array([
              0.4 + (stage.accent[0] - 0.4) * glow * 0.45,
              0.6 + (stage.accent[1] - 0.6) * glow * 0.45,
              0.98 + (stage.accent[2] - 0.98) * glow * 0.45,
            ]),
          )
          gl.uniform1f(gl.getUniformLocation(shellProg, 'uOpacity'), clipMode === 'off' ? 0.34 : 0.06)
          bindAttrib(shellProg, 'aPos', shellPos, 3)
          bindAttrib(shellProg, 'aNormal', shellNrm, 3)
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shellIdx)
          gl.enable(gl.CULL_FACE)
          gl.cullFace(gl.BACK)
          gl.depthMask(false)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.drawElements(gl.TRIANGLES, shellCount, gl.UNSIGNED_SHORT, 0)
          if (clipMode !== 'off') {
            gl.enable(gl.CULL_FACE)
            gl.cullFace(gl.FRONT)
            gl.uniform1f(gl.getUniformLocation(shellProg, 'uOpacity'), 0.05)
            gl.drawElements(gl.TRIANGLES, shellCount, gl.UNSIGNED_SHORT, 0)
            gl.disable(gl.CULL_FACE)
          }
          gl.depthMask(true)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        }

        // --- anatomical structures ---
        // Drawn after the shell and before the organ volumes: the atlas is the
        // body, the organs are what the body is doing right now.
        if (showAnatomy && !pureMode && anatBatches.length > 0) {
          gl.useProgram(structProg)
          clipUniforms(structProg)
          gl.uniformMatrix4fv(gl.getUniformLocation(structProg, 'uProj'), false, proj)
          gl.uniformMatrix4fv(gl.getUniformLocation(structProg, 'uView'), false, view)
          gl.uniformMatrix4fv(gl.getUniformLocation(structProg, 'uModel'), false, model)
          gl.uniform3fv(gl.getUniformLocation(structProg, 'uCamera'), new Float32Array(eye))
          gl.depthMask(false)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.disable(gl.CULL_FACE)
          var qualityCap = quality === 0 ? 2 : quality === 1 ? 3 : 99
          var levelCap = levelMode === 0 ? 1 : levelMode === 1 ? 3 : 99
          var maxLevel = Math.min(qualityCap, levelCap)
          for (var b = 0; b < anatBatches.length; b += 1) {
            var batch = anatBatches[b]
            if (batch.level > maxLevel) continue
            bindAttrib(structProg, 'aPos', batch.pos, 3)
            bindAttrib(structProg, 'aNormal', batch.nrm, 3)
            bindAttrib(structProg, 'aColor', batch.col, 3)
            bindAttrib(structProg, 'aAlpha', batch.alpha, 1)
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, batch.idx)
            gl.drawElements(gl.TRIANGLES, batch.count, gl.UNSIGNED_INT, 0)
          }
          gl.depthMask(true)
        }

        // --- organ volumes ---
        gl.useProgram(organProg)
        clipUniforms(organProg)
        gl.uniformMatrix4fv(gl.getUniformLocation(organProg, 'uProj'), false, proj)
        gl.uniformMatrix4fv(gl.getUniformLocation(organProg, 'uView'), false, view)
        gl.uniform3fv(gl.getUniformLocation(organProg, 'uCamera'), new Float32Array(eye))
        bindAttrib(organProg, 'aPos', ballPos, 3)
        bindAttrib(organProg, 'aNormal', ballNrm, 3)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ballIdx)
        gl.depthMask(false)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        for (var i = 0; i < state.organs.length; i += 1) {
          var organ = state.organs[i]
          var anchor = ORGAN_ANCHOR[organ.id] ?? [0, 0, 0]
          var breathe = 0.5 + 0.5 * Math.sin(now / 900 + i)
          gl.uniform3fv(gl.getUniformLocation(organProg, 'uCenter'), new Float32Array(anchor))
          gl.uniform1f(
            gl.getUniformLocation(organProg, 'uRadius'),
            organ.id === 'cortex' ? 0.30 : 0.22 + breathe * 0.035,
          )
          gl.uniform3fv(gl.getUniformLocation(organProg, 'uColor'), new Float32Array(organ.color))
          var organGain = 1 + glow * stage.glow * (stage.wave > 0 && organ.id === 'hippocampus' ? 0.85 : 0.25)
          gl.uniform1f(
            gl.getUniformLocation(organProg, 'uIntensity'),
            (organ.id === 'cortex' ? 0.16 : 0.55) * organGain,
          )
          gl.uniform1f(gl.getUniformLocation(organProg, 'uSelected'), hovered === organ.id ? 1 : 0)
          gl.drawElements(gl.TRIANGLES, ballCount, gl.UNSIGNED_SHORT, 0)
        }
        gl.depthMask(true)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

        // --- fiber tracts ---
        if (state.lineCount > 0) {
          gl.useProgram(lineProg)
          gl.uniformMatrix4fv(gl.getUniformLocation(lineProg, 'uProj'), false, proj)
          gl.uniformMatrix4fv(gl.getUniformLocation(lineProg, 'uView'), false, view)
          bindAttrib(lineProg, 'aPos', linePos, 3)
          bindAttrib(lineProg, 'aColor', lineColor, 3)
          bindAttrib(lineProg, 'aAlpha', lineAlpha, 1)
          gl.depthMask(false)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.drawArrays(gl.LINES, 0, state.lineCount)
          gl.depthMask(true)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        }

        // --- memory circuits: conceptual overlays, so depth is bypassed ----
        if (circuitCount > 0) {
          gl.useProgram(circuitProg)
          gl.uniformMatrix4fv(gl.getUniformLocation(circuitProg, 'uProj'), false, proj)
          gl.uniformMatrix4fv(gl.getUniformLocation(circuitProg, 'uView'), false, view)
          gl.uniform1f(gl.getUniformLocation(circuitProg, 'uTime'), now / 1000)
          gl.uniform1f(gl.getUniformLocation(circuitProg, 'uRepeat'), 3.0)
          gl.uniform1f(gl.getUniformLocation(circuitProg, 'uSpeed'), 0.45)
          bindAttrib(circuitProg, 'aPos', circuitPos, 3)
          bindAttrib(circuitProg, 'aColor', circuitColor, 3)
          bindAttrib(circuitProg, 'aFlow', circuitFlow, 1)
          gl.disable(gl.DEPTH_TEST)
          gl.depthMask(false)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.drawArrays(gl.LINES, 0, circuitCount)
          gl.depthMask(true)
          gl.enable(gl.DEPTH_TEST)
        }

        // --- nodes: halo pass then core pass (cheap bloom) ---
        if (state.nodeCount > 0) {
          gl.useProgram(pointProg)
          clipUniforms(pointProg)
          gl.uniformMatrix4fv(gl.getUniformLocation(pointProg, 'uProj'), false, proj)
          gl.uniformMatrix4fv(gl.getUniformLocation(pointProg, 'uView'), false, view)
          bindAttrib(pointProg, 'aPos', nodePos, 3)
          bindAttrib(pointProg, 'aColor', nodeColor, 3)
          bindAttrib(pointProg, 'aSize', nodeSize, 1)
          gl.depthMask(false)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          drawPoints(0.0040 * Q[quality].halo, 1.1, 3.4, 0.16 + glow * stage.glow * 0.22, state.nodeCount)
          drawPoints(0.0026, 1.6, 2.6, 0.38, state.nodeCount)
          drawPoints(0.0020, 7.5, 1.3, 0.95, state.nodeCount)
          gl.depthMask(true)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        }

        // --- pulses ---
        if (state.pulseCount > 0) {
          gl.useProgram(pointProg)
          clipUniforms(pointProg)
          gl.uniformMatrix4fv(gl.getUniformLocation(pointProg, 'uProj'), false, proj)
          gl.uniformMatrix4fv(gl.getUniformLocation(pointProg, 'uView'), false, view)
          bindAttrib(pointProg, 'aPos', pulsePos, 3)
          bindAttrib(pointProg, 'aColor', pulseColor, 3)
          bindAttrib(pointProg, 'aSize', pulseSize, 1)
          gl.depthMask(false)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          drawPoints(0.0058 * Q[quality].halo, 1.2, 2.8, 0.16, state.pulseCount)
          drawPoints(0.0032 * Q[quality].halo, 2.0, 2.2, 0.34, state.pulseCount)
          drawPoints(0.0024, 6.5, 1.4, 0.90, state.pulseCount)
          gl.depthMask(true)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        }

        // --- selection ring ---
        if (selected !== null) {
          var sel = state.index.get(selected)
          if (sel !== undefined) {
            gl.useProgram(organProg)
            gl.uniformMatrix4fv(gl.getUniformLocation(organProg, 'uProj'), false, proj)
            gl.uniformMatrix4fv(gl.getUniformLocation(organProg, 'uView'), false, view)
            gl.uniform3fv(gl.getUniformLocation(organProg, 'uCamera'), new Float32Array(eye))
            gl.uniform3fv(gl.getUniformLocation(organProg, 'uCenter'), new Float32Array(sel.pos ?? [0, 0, 0]))
            gl.uniform1f(gl.getUniformLocation(organProg, 'uRadius'), 0.032 + 0.008 * Math.sin(now / 320))
            gl.uniform3fv(gl.getUniformLocation(organProg, 'uColor'), new Float32Array([1, 1, 1]))
            gl.uniform1f(gl.getUniformLocation(organProg, 'uIntensity'), 1.8)
            gl.uniform1f(gl.getUniformLocation(organProg, 'uSelected'), 1)
            bindAttrib(organProg, 'aPos', ballPos, 3)
            bindAttrib(organProg, 'aNormal', ballNrm, 3)
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ballIdx)
            gl.depthMask(false)
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
            gl.drawElements(gl.TRIANGLES, ballCount, gl.UNSIGNED_SHORT, 0)
            gl.depthMask(true)
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          }
        }
      }

      /**
       * One forward pass, one target. The old pipeline rendered into an
       * offscreen target and relied on a Bloom + tonemap composite to bring
       * additive HDR back into range; every attempt to simplify it without
       * that composite produced either a white blowout (additive, untonemapped)
       * or a black frame (standard blend, half-transparent CSS underneath).
       * Drawing straight into the opaque backbuffer removes that failure mode
       * entirely: the frame is always exactly what was rasterised here.
       */
      function draw(now) {
        drawScene(now)
      }

      /** Screen-space pick: project nodes and take the nearest within a radius. */
      function pick(px, py) {
        var eye = cameraEye()
        mat4Perspective(proj, Math.PI / 4, canvas.width / Math.max(1, canvas.height), 0.05, 60)
        mat4LookAt(view, eye, camera.target, [0, 1, 0])
        var best = null
        var bestDist = 26
        for (var i = 0; i < state.nodes.length; i += 1) {
          var node = state.nodes[i]
          var pos = node.pos ?? [0, 0, 0]
          var clip = [
            view[0] * pos[0] + view[4] * pos[1] + view[8] * pos[2] + view[12],
            view[1] * pos[0] + view[5] * pos[1] + view[9] * pos[2] + view[13],
            view[2] * pos[0] + view[6] * pos[1] + view[10] * pos[2] + view[14],
            view[3] * pos[0] + view[7] * pos[1] + view[11] * pos[2] + view[15],
          ]
          var ndc = [
            proj[0] * clip[0] + proj[4] * clip[1] + proj[8] * clip[2] + proj[12] * clip[3],
            proj[1] * clip[0] + proj[5] * clip[1] + proj[9] * clip[2] + proj[13] * clip[3],
            proj[2] * clip[0] + proj[6] * clip[1] + proj[10] * clip[2] + proj[14] * clip[3],
            proj[3] * clip[0] + proj[7] * clip[1] + proj[11] * clip[2] + proj[15] * clip[3],
          ]
          if (ndc[3] <= 0.0001) continue
          var sx = ((ndc[0] / ndc[3]) * 0.5 + 0.5) * canvas.clientWidth
          var sy = (1 - ((ndc[1] / ndc[3]) * 0.5 + 0.5)) * canvas.clientHeight
          var dist = Math.hypot(sx - px, sy - py)
          if (dist < bestDist) {
            bestDist = dist
            best = node.id
          }
        }
        return best
      }

      /**
       * Project the labels worth showing: the hottest nodes plus the persona
       * spine. Returns CSS-pixel coordinates for the DOM overlay.
       */
      function labelPositions() {
        var eye = cameraEye()
        mat4Perspective(proj, Math.PI / 4, canvas.width / Math.max(1, canvas.height), 0.05, 60)
        mat4LookAt(view, eye, camera.target, [0, 1, 0])
        var scored = []
        for (var i = 0; i < state.nodes.length; i += 1) {
          var node = state.nodes[i]
          var act = node.activation ?? 0
          var weight = act * 3 + (node.kind === 'persona' ? 2 : 0) + (node.salience ?? 0.5) * 0.4
          scored.push({ node: node, weight: weight, act: act })
        }
        scored.sort(function (a, b) { return b.weight - a.weight })
        var out = []
        for (var s = 0; s < scored.length && out.length < 16; s += 1) {
          var item = scored[s]
          if (item.weight < 0.7) break
          var pos = item.node.pos ?? [0, 0, 0]
          var clip = [
            view[0] * pos[0] + view[4] * pos[1] + view[8] * pos[2] + view[12],
            view[1] * pos[0] + view[5] * pos[1] + view[9] * pos[2] + view[13],
            view[2] * pos[0] + view[6] * pos[1] + view[10] * pos[2] + view[14],
            view[3] * pos[0] + view[7] * pos[1] + view[11] * pos[2] + view[15],
          ]
          var ndc = [
            proj[0] * clip[0] + proj[4] * clip[1] + proj[8] * clip[2] + proj[12] * clip[3],
            proj[1] * clip[0] + proj[5] * clip[1] + proj[9] * clip[2] + proj[13] * clip[3],
            proj[2] * clip[0] + proj[6] * clip[1] + proj[10] * clip[2] + proj[14] * clip[3],
            proj[3] * clip[0] + proj[7] * clip[1] + proj[11] * clip[2] + proj[15] * clip[3],
          ]
          if (ndc[3] <= 0.0001) continue
          var x = ((ndc[0] / ndc[3]) * 0.5 + 0.5) * canvas.clientWidth
          var y = (1 - ((ndc[1] / ndc[3]) * 0.5 + 0.5)) * canvas.clientHeight
          if (x < 4 || y < 4 || x > canvas.clientWidth - 4 || y > canvas.clientHeight - 4) continue
          out.push({ id: item.node.id, label: item.node.label, x: x, y: y, hot: item.act > 0.3 })
        }
        return out
      }

      return {
        setData: setData,
        applyDelta: applyDelta,
        updatePulses: updatePulses,
        draw: draw,
        pick: pick,
        labelPositions: labelPositions,
        camera: camera,
        getSelected: function () { return selected },
        setSelected: function (id) { selected = id },
        setHovered: function (id) { hovered = id },
        getHovered: function () { return hovered },
        toggleShell: function () { showShell = !showShell; return showShell },
        setAnatomy: setAnatomy,
        toggleAnatomy: function () { showAnatomy = !showAnatomy; return showAnatomy },
        getAnatomy: function () { return showAnatomy },
        setHighlightKind: function (kind) {
          highlightKind = kind === undefined ? null : kind
          paintNodes()
          return highlightKind
        },
        getHighlightKind: function () { return highlightKind },
        preset: preset,
        setClip: function (mode, pos) {
          clipMode = mode === undefined ? 'off' : mode
          clipPos = Number.isFinite(Number(pos)) ? Number(pos) : clipPos
          return { mode: clipMode, pos: clipPos }
        },
        getClip: function () { return { mode: clipMode, pos: clipPos } },
        getStage: function () {
          var stage = STAGE_FX[stageFx.phase] ?? STAGE_FX.encodeRaw
          return { phase: stageFx.phase, label: stage.label, glow: stageFx.glow }
        },
        setLevelMode: function (value) {
          levelMode = Math.max(0, Math.min(2, Number(value) || 0))
          return levelMode
        },
        getLevelMode: function () { return levelMode },
        snapshot: function () {
          // Callers must draw first: the canvas keeps its pixels only because
          // preserveDrawingBuffer is on, and a stale buffer would export the
          // previous frame.
          drawScene(performance.now())
          return canvas.toDataURL('image/png')
        },
        setCircuits: setCircuits,
        getCircuits: function () { return Object.assign({}, circuitOnLocal) },
        setColorMode: setColorMode,
        getColorMode: function () { return colorMode },
        togglePure: function () { pureMode = !pureMode; return pureMode },
        toggleAutoRotate: function () { autoRotate = !autoRotate; return autoRotate },
        setQuality: function (value) {
          quality = Math.max(0, Math.min(2, Number(value) || 0))
          var cap = Q[quality].dpr
          var ratio = Math.min(window.devicePixelRatio || 1, cap)
          canvas.width = Math.max(1, Math.floor(canvas.clientWidth * ratio))
          canvas.height = Math.max(1, Math.floor(canvas.clientHeight * ratio))
          buildFibers()
          return quality
        },
        getQuality: function () { return quality },
        resize: function (w, h) {
          var cap = Q[quality].dpr
          var ratio = Math.min(window.devicePixelRatio || 1, cap)
          canvas.width = Math.max(1, Math.floor(w * ratio))
          canvas.height = Math.max(1, Math.floor(h * ratio))
        },
        stats: function () {
          return {
            nodes: state.nodeCount,
            edges: state.lineCount,
            pulses: state.pulseCount,
            quality: quality,
            maxDegree: state.maxDegree,
          }
        },
        focus: function (id) {
          var node = state.index.get(id)
          if (node === undefined) return
          camera.target = (node.pos ?? [0, 0, 0]).slice()
          camera.distance = Math.max(0.45, camera.distance * 0.55)
        },
        reset: function () {
          preset('V1')
        },
        dispose: function () {
          try {
            gl.deleteBuffer(shellPos)
            gl.deleteBuffer(shellNrm)
            gl.deleteBuffer(shellIdx)
            gl.deleteBuffer(ballPos)
            gl.deleteBuffer(ballNrm)
            gl.deleteBuffer(ballIdx)
            gl.deleteBuffer(nodePos)
            gl.deleteBuffer(nodeColor)
            gl.deleteBuffer(nodeSize)
            gl.deleteBuffer(linePos)
            gl.deleteBuffer(lineColor)
            gl.deleteBuffer(lineAlpha)
            gl.deleteBuffer(pulsePos)
            gl.deleteBuffer(pulseColor)
            gl.deleteBuffer(pulseSize)
            gl.deleteBuffer(circuitPos)
            gl.deleteBuffer(circuitColor)
            gl.deleteBuffer(circuitFlow)
            gl.deleteBuffer(quadBuf)
            releaseAnatomy()
            gl.deleteProgram(bgProg)
            gl.deleteProgram(structProg)
            gl.deleteProgram(shellProg)
            gl.deleteProgram(organProg)
            gl.deleteProgram(pointProg)
            gl.deleteProgram(lineProg)
          } catch (error) {
            /* teardown is best effort */
          }
        },
      }
    }

    /** Organ anchors must mirror the Host half's fixed layout. */
    var ORGAN_ANCHOR = {
      cortex: [0, 0.18, 0],
      hippocampus: [-0.42, -0.12, -0.18],
      striatum: [0.34, -0.06, 0.06],
      amygdala: [-0.34, -0.22, 0.24],
      thalamus: [0.02, -0.16, -0.04],
      dmn: [0.0, 0.34, 0.34],
    }

    // ---------------------------------------------------------------------
    // Data access
    // ---------------------------------------------------------------------

    async function fetchState(since) {
      var url = API + '/state' + (since === null || since === undefined ? '' : '?since=' + encodeURIComponent(since))
      var response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error('state ' + response.status)
      return response.json()
    }

    // The whole scene is close to four megabytes. A single response of that
    // size takes long enough to arrive and to parse that the panel looks dead
    // while it happens, and on a loaded machine the request simply dies. It is
    // fetched in slices instead, each one small enough to land inside a frame,
    // and stitched together here before a single vertex is uploaded.
    var SCENE_PAGE_TIMEOUT = 20000

    async function fetchScenePage(part, offset) {
      var controller = new AbortController()
      var timer = setTimeout(function () { controller.abort() }, SCENE_PAGE_TIMEOUT)
      try {
        var url = API + '/scene?part=' + encodeURIComponent(part) + '&offset=' + offset
        var response = await fetch(url, {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        })
        if (!response.ok) throw new Error('scene ' + part + ' ' + response.status)
        return await response.json()
      } finally {
        clearTimeout(timer)
      }
    }

    async function fetchScene(onProgress) {
      var meta = await fetchScenePage('meta', 0)
      var nodes = []
      var offset = 0
      while (offset !== null) {
        var page = await fetchScenePage('nodes', offset)
        if (Array.isArray(page.items)) nodes = nodes.concat(page.items)
        offset = page.next
        if (typeof onProgress === 'function') onProgress('nodes', nodes.length, page.total)
      }
      var edges = []
      offset = 0
      while (offset !== null) {
        var epage = await fetchScenePage('edges', offset)
        if (Array.isArray(epage.items)) edges = edges.concat(epage.items)
        offset = epage.next
        if (typeof onProgress === 'function') onProgress('edges', edges.length, epage.total)
      }
      return {
        revision: meta.revision,
        savedAt: meta.savedAt,
        phase: meta.phase,
        neuromodulators: meta.neuromodulators,
        organs: meta.organs,
        nodes: nodes,
        edges: edges,
        pulses: meta.pulses,
        self: meta.self,
        stats: meta.stats,
        feed: meta.feed,
        thoughts: meta.thoughts,
        ingested: meta.ingested,
        counts: { nodes: nodes.length, edges: edges.length },
      }
    }

    async function fetchAtlas() {
      var response = await fetch(API + '/atlas', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('atlas ' + response.status)
      return response.json()
    }

    async function thinkNow() {
      return postJson('/think', {})
    }

    async function searchBrain(query) {
      var response = await fetch(API + '/search?q=' + encodeURIComponent(query), {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('search ' + response.status)
      return response.json()
    }

    async function fetchNode(id) {
      var response = await fetch(API + '/node?id=' + encodeURIComponent(id), {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('node ' + response.status)
      return response.json()
    }

    // Trimmed nodes keep only a head of their text in the graph; the rest lives
    // in an ndjson side file. Fetching it on demand keeps the panel honest
    // without loading every long tool output into the graph itself.
    async function fetchDetail(id, query) {
      var cue = typeof query === 'string' ? query.trim() : ''
      var url = API + '/detail?id=' + encodeURIComponent(id)
        + (cue === '' ? '' : '&q=' + encodeURIComponent(cue))
      var response = await fetch(url, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('detail ' + response.status)
      return response.json()
    }

    async function fetchScales() {
      var response = await fetch(API + '/scales', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('scales ' + response.status)
      return response.json()
    }

    async function fetchSelf() {
      var response = await fetch(API + '/self', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('self ' + response.status)
      return response.json()
    }

    async function fetchPersona() {
      var response = await fetch(API + '/persona', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('persona ' + response.status)
      return response.json()
    }

    // L2 disposition drifts by design, so it is fetched on the same slow beat
    // as the other analytic panels rather than pushed with every frame.
    async function fetchDisposition() {
      var response = await fetch(API + '/disposition', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('disposition ' + response.status)
      return response.json()
    }

    // 【忆质 · 伴生版】宿主能力开关：人格 / 二次备份默认关闭，开启后相关
    // 功能页才会显示（要求 1、3、5）。关闭不是故障，面板会如实标注。
    async function fetchFlags() {
      var response = await fetch(API + '/flags', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('flags ' + response.status)
      return response.json()
    }

    // One brain, many folders: the workspace list is what turns a flat pile of
    // memories back into "which project was this". Fetched on the slow beat
    // because it only changes when a new project speaks to the brain.
    async function fetchWorkspaces() {
      var response = await fetch(API + '/workspaces', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('workspaces ' + response.status)
      return response.json()
    }

    // The ledger answers "what is owed, what was paid" and the promise list
    // answers "what is still open right now". Both change only when a turn
    // happens, so they ride the same slow beat as the other analytic panels.
    async function fetchLedger() {
      var response = await fetch(API + '/ledger', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('ledger ' + response.status)
      return response.json()
    }

    async function fetchPromises(status) {
      var response = await fetch(API + '/promises?status=' + encodeURIComponent(status || 'open'), {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('promises ' + response.status)
      return response.json()
    }

    async function postJson(path, body) {
      var response = await fetch(API + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(path + ' ' + response.status)
      return response.json()
    }

    // ---------------------------------------------------------------------
    // Styles
    // ---------------------------------------------------------------------

    var STYLE = [
      '.nm-root{position:fixed;inset:0;z-index:9000;pointer-events:auto;display:flex;flex-direction:column;',
      'background:#14070a;',
      'color:#f6e6dc;font:13px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif;}',
      '.nm-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;cursor:grab;background:#14070a;',
      '-webkit-app-region:no-drag;app-region:no-drag;}',
      '.nm-canvas.dragging{cursor:grabbing;}',
      '.nm-top{position:relative;z-index:30;display:flex;align-items:center;gap:12px;padding:76px 96px 14px 18px;',
      'background:linear-gradient(180deg,rgba(22,8,10,0.86),rgba(22,8,10,0));pointer-events:none;}',
      '.nm-top>*{pointer-events:auto;-webkit-app-region:no-drag;app-region:no-drag;}',
      '.nm-title{font-size:15px;font-weight:600;letter-spacing:.04em;color:#ffe9d8;}',
      '.nm-chip{font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid rgba(220,110,95,0.34);',
      'background:rgba(180,50,44,0.18);color:#f0c0b0;white-space:nowrap;}',
      '.nm-chip.phase{border-color:rgba(255,214,170,0.42);background:rgba(200,140,90,0.18);color:#f5dcc0;}',
      '.nm-spacer{flex:1;}',
      '.nm-btn{appearance:none;border:1px solid rgba(220,150,140,0.26);background:rgba(62,20,20,0.62);',
      'color:#f2d8cc;border-radius:8px;padding:5px 11px;font-size:12px;cursor:pointer;transition:all .15s;}',
      '.nm-btn:hover{background:rgba(130,44,40,0.72);border-color:rgba(255,170,150,0.5);}',
      '.nm-btn.on{background:rgba(190,58,48,0.55);border-color:rgba(255,190,170,0.72);color:#fff;}',
      '.nm-left{position:absolute;left:18px;top:134px;width:264px;z-index:30;display:flex;flex-direction:column;gap:8px;',
      '-webkit-app-region:no-drag;app-region:no-drag;}',
      '.nm-input{width:100%;box-sizing:border-box;padding:8px 11px;border-radius:9px;font-size:12px;',
      'border:1px solid rgba(220,150,140,0.28);background:rgba(34,12,14,0.86);color:#fbeae2;outline:none;}',
      '.nm-input:focus{border-color:rgba(255,170,150,0.66);}',
      '.nm-hits{display:flex;flex-direction:column;gap:4px;max-height:44vh;overflow-y:auto;}',
      '.nm-hit{padding:6px 9px;border-radius:8px;background:rgba(44,16,18,0.72);cursor:pointer;',
      'border:1px solid transparent;font-size:12px;}',
      '.nm-hit:hover{background:rgba(92,30,28,0.82);border-color:rgba(230,120,100,0.42);}',
      '.nm-right{position:absolute;right:18px;top:134px;width:308px;max-height:calc(100% - 214px);z-index:30;',
      'overflow-y:auto;display:flex;flex-direction:column;gap:10px;}',
      '.nm-card{border-radius:12px;padding:12px 14px;background:rgba(34,12,14,0.88);',
      'border:1px solid rgba(220,150,140,0.2);}',
      '.nm-card h4{margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;',
      'color:#eab3a0;}',
      '.nm-kv{display:flex;justify-content:space-between;gap:10px;font-size:12px;padding:2px 0;color:#fff4ec;}',
      '.nm-kv span:first-child{color:#d99e8c;}',
      '.nm-kv span:last-child{color:#fff4ec;}',
      '.nm-label{font-size:14px;font-weight:600;margin-bottom:6px;word-break:break-word;}',
      '.nm-body{font-size:12px;color:#ecd0c6;line-height:1.6;word-break:break-word;}',
      '.nm-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px;}',
      '.nm-tag{font-size:10px;padding:2px 7px;border-radius:999px;background:rgba(170,70,60,0.30);color:#f0c4b4;}',
      '.nm-lanes{display:flex;gap:4px;margin:8px 0 0;}',
      '.nm-lane{flex:1;font-size:10px;padding:3px 0;border-radius:8px;cursor:pointer;',
      'background:rgba(170,70,60,0.22);border:1px solid rgba(200,110,95,0.32);color:#e8c4b6;}',
      '.nm-lane.on{background:rgba(210,80,66,0.40);border-color:rgba(255,180,160,0.72);color:#fff0e8;}',
      '.nm-promise{margin-top:8px;padding:7px 9px;border-radius:8px;background:rgba(40,60,100,0.34);',
      'border-left:2px solid rgba(255,196,120,0.60);}',
      '.nm-promise-what{font-size:12px;line-height:1.5;color:#dfe9f8;}',
      '.nm-promise-meta{margin-top:4px;font-size:10px;color:#8fa3c4;}',
      '.nm-promise-acts{display:flex;gap:6px;margin-top:6px;}',
      '.nm-mini{font-size:10px;padding:2px 8px;}',
      '.nm-aliases{margin-top:8px;}',
      '.nm-alias-row{display:flex;gap:6px;margin-top:6px;}',
      '.nm-alias-row input{flex:1;font-size:11px;padding:4px 8px;border-radius:7px;',
      'background:rgba(28,10,12,0.85);border:1px solid rgba(200,110,95,0.35);color:#f7e2d8;}',
      '.nm-life{font-size:10px;padding:1px 7px;border-radius:999px;background:rgba(170,70,60,0.30);color:#f2d8cc;}',
      '.nm-full{margin-top:6px;font-size:11px;padding:4px 10px;}',
      '.nm-evidence{margin-top:10px;padding:8px 10px;border-left:2px solid rgba(235,140,120,0.55);',
      '  background:rgba(60,20,20,0.35);border-radius:0 8px 8px 0;}',
      '.nm-evidence-head{font-size:10px;letter-spacing:.08em;color:#d09a8c;text-transform:uppercase;}',
      '.nm-evidence-quote{margin-top:5px;font-size:12px;line-height:1.6;color:#f2dcd2;}',
      '.nm-evidence-ref{margin-top:5px;font-size:10px;color:#c08a80;word-break:break-all;}',
      '.nm-full-body{margin:8px 0 0;max-height:40vh;overflow:auto;white-space:pre-wrap;word-break:break-word;',
      'font-size:11px;line-height:1.5;color:#ecd0c6;background:rgba(24,8,10,0.72);border-radius:8px;padding:8px 10px;}',
      '.nm-life-dormant{background:rgba(160,110,60,0.36);color:#f0dcb8;}',
      '.nm-life-deep{background:rgba(90,52,52,0.52);color:#d8b8b0;}',
      '.nm-trace{font-size:11px;padding:6px 0;border-top:1px dashed rgba(220,150,140,0.2);color:#d8a89e;}',
      '.nm-slider{display:flex;align-items:center;gap:8px;font-size:11px;padding:3px 0;}',
      '.nm-slider span:first-child{width:64px;color:#e0a898;}',
      '.nm-slider input{flex:1;accent-color:#e0564a;}',
      '.nm-slider b{width:34px;text-align:right;font-weight:500;color:#f2d8cc;}',
      '.nm-bottom{position:absolute;left:18px;right:18px;bottom:14px;z-index:3;display:flex;gap:14px;',
      'align-items:center;font-size:11px;color:#c08a80;pointer-events:none;flex-wrap:wrap;}',
      '.nm-bottom>*{pointer-events:auto;}',
      '.nm-legend{display:flex;gap:6px;align-items:center;flex-wrap:wrap;}',
      '.nm-legend-btn{appearance:none;display:inline-flex;align-items:center;gap:4px;border:1px solid transparent;',
      'background:transparent;color:#c08a80;font:inherit;font-size:11px;padding:2px 6px;border-radius:6px;cursor:pointer;}',
      '.nm-legend-btn:hover{background:rgba(200,110,95,0.18);color:#f2d8cc;}',
      '.nm-legend-btn.on{background:rgba(210,90,70,0.28);border-color:rgba(255,190,165,0.5);color:#fff4ec;}',
      '.nm-dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:4px;}',
      '.nm-launcher{display:flex;align-items:center;gap:8px;width:100%;appearance:none;border:0;',
      'background:transparent;color:inherit;padding:6px 8px;border-radius:8px;cursor:pointer;font:inherit;font-size:12px;}',
      '.nm-launcher:hover{background:rgba(200,110,95,0.18);}',
      '.nm-launcher .nm-glyph{font-size:15px;line-height:1;}',
      '.nm-empty{font-size:12px;color:#c08a80;padding:10px 4px;}',
      '.nm-err{font-size:12px;color:#ff9a9a;padding:8px;}',
      '.nm-close{position:fixed;top:72px;right:24px;z-index:40;width:46px;height:46px;border-radius:50%;',
      '-webkit-app-region:no-drag;app-region:no-drag;',
      'display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:19px;line-height:1;',
      'color:#fbe8e0;border:1px solid rgba(255,170,150,0.42);background:rgba(44,14,16,0.86);',
      'box-shadow:0 6px 22px rgba(0,0,0,0.45),0 0 0 1px rgba(220,140,120,0.10) inset;',
      'backdrop-filter:blur(8px);transition:all .16s;}',
      '.nm-close:hover{background:rgba(190,60,70,0.85);border-color:rgba(255,150,150,0.7);color:#fff;',
      'transform:scale(1.06);}',
      '.nm-close small{position:absolute;bottom:-19px;right:0;font-size:10px;color:#e0a898;white-space:nowrap;}',
      '.nm-labels{position:absolute;inset:0;z-index:2;pointer-events:none;overflow:hidden;}',
      '.nm-labelnode{position:absolute;transform:translate(-50%,-50%);font-size:10px;line-height:1.25;',
      'padding:1px 5px;border-radius:5px;white-space:nowrap;max-width:190px;overflow:hidden;text-overflow:ellipsis;',
      'color:#fbe8e0;background:rgba(24,8,10,0.55);border:1px solid rgba(200,110,95,0.18);',
      'text-shadow:0 1px 3px rgba(0,0,0,0.9);}',
      '.nm-labelnode.hot{color:#fff;border-color:rgba(255,180,150,0.55);background:rgba(80,20,18,0.72);}',
      '.nm-think{display:flex;flex-direction:column;gap:6px;max-height:230px;overflow-y:auto;}',
      '.nm-thought{font-size:11px;line-height:1.55;color:#f0d4c8;padding:6px 8px;border-radius:8px;',
      'background:rgba(80,24,22,0.32);border-left:2px solid rgba(235,150,130,0.5);}',
      '.nm-thought i{display:block;font-style:normal;font-size:9px;color:#c08a80;margin-top:3px;}',
      '.nm-feed{display:flex;align-items:center;gap:8px;font-size:11px;color:#d8a89e;',
      'max-width:44vw;overflow:hidden;white-space:nowrap;}',
      '.nm-feed .role{font-size:9px;padding:1px 5px;border-radius:4px;letter-spacing:.05em;}',
      '.nm-feed .role.user{background:rgba(60,140,255,0.28);color:#a8c8ff;}',
      '.nm-feed .role.assistant{background:rgba(60,200,160,0.24);color:#8ff0cd;}',
      '.nm-feed .role.tool{background:rgba(230,180,70,0.24);color:#f0d08f;}',
      '.nm-feed .role.dmn{background:rgba(170,120,255,0.26);color:#d2b8ff;}',
      '.nm-qual{display:flex;gap:4px;}',
      '.nm-qual button{appearance:none;border:1px solid rgba(140,170,220,0.22);background:rgba(30,42,70,0.5);',
      'color:#a8c0e0;border-radius:6px;padding:3px 7px;font-size:11px;cursor:pointer;}',
      '.nm-qual button.on{background:rgba(70,130,230,0.5);border-color:rgba(140,190,255,0.7);color:#fff;}',
      '.nm-scale{max-height:46vh;overflow-y:auto;}',
      '.nm-scale-body{display:flex;flex-direction:column;gap:2px;}',
      '.nm-netrow{display:flex;gap:5px;margin-top:8px;}',
      '.nm-net{font-size:10px;padding:2px 7px;border-radius:999px;border:1px solid transparent;}',
      '.nm-net.dmn{background:rgba(170,120,255,0.22);color:#d2b8ff;border-color:rgba(170,120,255,0.4);}',
      '.nm-net.sal{background:rgba(255,140,80,0.2);color:#ffbe8f;border-color:rgba(255,140,80,0.38);}',
      '.nm-net.exe{background:rgba(90,200,255,0.2);color:#9fdcff;border-color:rgba(90,200,255,0.38);}',
      '.nm-loop{display:flex;align-items:center;gap:4px;margin:4px 0 8px;}',
      '.nm-stage{flex:1;text-align:center;font-size:10px;padding:5px 0;border-radius:6px;',
      'background:rgba(50,90,160,0.32);color:#bcd8ff;border:1px solid rgba(120,170,255,0.26);}',
      '.nm-stage+.nm-stage::before{content:"";}',
      '.nm-grid{display:flex;align-items:flex-end;gap:5px;height:52px;margin-top:8px;}',
      '.nm-grid i{flex:1;background:linear-gradient(180deg,#6fb0ff,#2a5aa8);border-radius:2px 2px 0 0;}',
      '.nm-status{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.nm-mod{display:inline-flex;align-items:center;gap:4px;font-size:9px;color:#8fa8d0;letter-spacing:.05em;}',
      '.nm-mod i{display:block;height:3px;border-radius:2px;background:linear-gradient(90deg,#5cdcff,#7a9bff);}',
      '.nm-tension{font-size:10px;padding:2px 7px;border-radius:999px;background:rgba(60,200,160,0.18);',
      'color:#8ff0cd;border:1px solid rgba(60,200,160,0.34);}',
      '.nm-tension.hot{background:rgba(220,80,80,0.22);color:#ffb3b3;border-color:rgba(220,80,80,0.44);}',
      '.nm-trait{display:flex;align-items:center;gap:7px;margin-top:5px;font-size:10px;color:#9fb6d8;}',
      '.nm-trait span{width:62px;flex:none;letter-spacing:.03em;}',
      '.nm-ws{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:5px;padding:3px 7px;border-radius:6px;background:rgba(22,32,54,0.55);font-size:10px;color:#9fb6d8;}',
      '.nm-ws.on{background:rgba(60,110,190,0.34);color:#dce9ff;}',
      '.nm-ws-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;letter-spacing:.02em;}',
      '.nm-ws em{font-style:normal;flex:none;color:#cfe0ff;}',
      '.nm-trait i{flex:1;display:block;height:4px;border-radius:2px;background:rgba(70,110,180,0.28);overflow:hidden;}',
      '.nm-trait i b{display:block;height:100%;border-radius:2px;background:linear-gradient(90deg,#5cdcff,#8f9bff);}',
      '.nm-trait em{flex:none;font-style:normal;color:#cfe0ff;}',
      '.nm-facets{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px;}',
      '.nm-facet{font-size:10px;padding:2px 7px;border-radius:999px;background:rgba(70,110,180,0.24);',
      'color:#9fc0f0;border:1px solid rgba(120,160,220,0.24);}',
      '.nm-cue{display:block;font-size:10px;color:#8fa8d0;margin-bottom:4px;}',
      '.nm-delta{font-size:11px;color:#a8bcd8;line-height:1.6;}',
      '.nm-delta b{color:#8fb8ff;font-weight:600;}',
    ].join('')

    // ---------------------------------------------------------------------
    // Overlay component
    // ---------------------------------------------------------------------

    function BrainOverlay() {
      var open = useOpenState()
      var canvasRef = useRef(null)
      var rendererRef = useRef(null)
      var rafRef = useRef(0)
      var latestRef = useRef(null)
      var revRef = useRef(null)
      var labelsRef = useRef([])

      var phaseState = useState('encode')
      var phase = phaseState[0]
      var setPhase = phaseState[1]
      var countsState = useState({ nodes: 0, edges: 0 })
      var counts = countsState[0]
      var setCounts = countsState[1]
      var zoomState = useState(100)
      var zoom = zoomState[0]
      var setZoom = zoomState[1]
      var selectedState = useState(null)
      var selected = selectedState[0]
      var setSelected = selectedState[1]
      var detailState = useState(null)
      var detail = detailState[0]
      var setDetail = detailState[1]
      var fullState = useState(null)
      var full = fullState[0]
      var setFull = fullState[1]
      var queryState = useState('')
      var query = queryState[0]
      var setQuery = queryState[1]
      var hitsState = useState([])
      var hits = hitsState[0]
      var setHits = hitsState[1]
      var errorState = useState(null)
      var error = errorState[0]
      var setError = errorState[1]
      var ethicsState = useState(null)
      var ethics = ethicsState[0]
      var setEthics = ethicsState[1]
      var pureState = useState(false)
      var pure = pureState[0]
      var setPure = pureState[1]
      var shellState = useState(true)
      var shellOn = shellState[0]
      var setShellOn = shellState[1]
      var anatomyState = useState(true)
      var anatomyOn = anatomyState[0]
      var setAnatomyOn = anatomyState[1]
      var anatomyCountState = useState(0)
      var anatomyCount = anatomyCountState[0]
      var setAnatomyCount = anatomyCountState[1]
      var clipState = useState('off')
      var clip = clipState[0]
      var setClip = clipState[1]
      var circuitState = useState({ trisynaptic: false, papez: false, gating: false, basal: false })
      var circuitOn = circuitState[0]
      var setCircuitOn = circuitState[1]
      var colorModeState = useState('structure')
      var colorMode = colorModeState[0]
      var setColorModeState = colorModeState[1]
      var clipPosState = useState(0)
      var clipPos = clipPosState[0]
      var setClipPos = clipPosState[1]
      var anatLevelState = useState(2)
      var anatLevel = anatLevelState[0]
      var setAnatLevel = anatLevelState[1]
      var highlightState = useState(null)
      var highlightKind = highlightState[0]
      var setHighlightKind = highlightState[1]
      var labelsState = useState([])
      var labels = labelsState[0]
      var setLabels = labelsState[1]
      var thoughtsState = useState([])
      var thoughts = thoughtsState[0]
      var setThoughts = thoughtsState[1]
      var feedState = useState([])
      var feed = feedState[0]
      var setFeed = feedState[1]
      var ingestedState = useState(0)
      var ingested = ingestedState[0]
      var setIngested = ingestedState[1]
      var qualityState = useState(2)
      var quality = qualityState[0]
      var setQuality = qualityState[1]
      var autoState = useState(false)
      var autoRotate = autoState[0]
      var setAutoRotate = autoState[1]
      var statsState = useState({ edges: 0, pulses: 0 })
      var stats = statsState[0]
      var setStats = statsState[1]
      var scalesState = useState(null)
      var scales = scalesState[0]
      var setScales = scalesState[1]
      var selfState = useState(null)
      var selfModel = selfState[0]
      var setSelfModel = selfState[1]
      var personaState = useState(null)
      var persona = personaState[0]
      var setPersona = personaState[1]
      var dispositionState = useState(null)
      var disposition = dispositionState[0]
      var setDisposition = dispositionState[1]
      var flagsState = useState(null)
      var flags = flagsState[0]
      var setFlags = flagsState[1]
      var workspaceState = useState(null)
      var workspaceData = workspaceState[0]
      var setWorkspaceData = workspaceState[1]
      var ledgerState = useState(null)
      var ledger = ledgerState[0]
      var setLedger = ledgerState[1]
      var promiseState = useState(null)
      var promiseData = promiseState[0]
      var setPromiseData = promiseState[1]
      var laneState = useState(null)
      var laneFilter = laneState[0]
      var setLaneFilter = laneState[1]
      var aliasDraftState = useState('')
      var aliasDraft = aliasDraftState[0]
      var setAliasDraft = aliasDraftState[1]
      var levelState = useState('L0')
      var level = levelState[0]
      var setLevel = levelState[1]
      // Remembered across reloads: the panel used to open only when clicked,
      // and every other switch reset on refresh. A single stored flag is
      // enough because the renderer rebuilds the rest from the graph anyway.
      var autoOpenState = useState(readAutoOpen())
      var autoOpen = autoOpenState[0]
      var setAutoOpen = autoOpenState[1]

      // ---- mount renderer + polling loop ----
      useEffect(function () {
        if (readAutoOpen() === true && brain.open === false) setOpen(true)
      }, [])

      useEffect(function () {
        if (!open) return undefined
        var canvas = canvasRef.current
        if (canvas === null) return undefined
        var renderer
        try {
          renderer = createRenderer(canvas)
        } catch (failure) {
          setError('渲染器初始化失败：' + (failure && failure.message ? failure.message : String(failure)))
          return undefined
        }
        if (renderer === null) {
          setError('此浏览器不支持 WebGL2，忆质无法渲染。记忆数据仍在磁盘上，可用搜索框查看。')
          return undefined
        }
        rendererRef.current = renderer

        function resize() {
          var rect = canvas.getBoundingClientRect()
          try {
            renderer.resize(rect.width, rect.height)
          } catch (failure) {
            // A resize fault must never take down the whole overlay: keep the
            // last good backbuffer and surface the reason in the error bar.
            setError('渲染器缩放失败：' + (failure && failure.message ? failure.message : String(failure)))
          }
        }
        resize()
        window.addEventListener('resize', resize)

        var cancelled = false
        // The atlas is static geometry: fetched once, cached for the life of
        // the page. A failed fetch only costs the anatomy layer, never the
        // abstract view, so it must not reach the error bar.
        fetchAtlas()
          .then(function (atlas) {
            if (cancelled) return
            setAnatomyCount(renderer.setAnatomy(atlas))
          })
          .catch(function () { /* the abstract brain still renders */ })

        function after(data) {
          renderer.updatePulses(performance.now())
          setPhase(data.phase ?? 'encode')
          setCounts({
            nodes: data.counts?.nodes ?? 0,
            edges: data.counts?.edges ?? 0,
          })
          if (Array.isArray(data.thoughts)) setThoughts(data.thoughts.slice(-12))
          if (Array.isArray(data.feed)) setFeed(data.feed.slice(-6))
          if (typeof data.ingested === 'number') setIngested(data.ingested)
          if (data.self?.ethics !== undefined && ethics === null) setEthics(data.self.ethics)
          var live = renderer.stats()
          setStats({ edges: live.edges, pulses: live.pulses })
          setError(null)
        }

        var lastFetch = 0
        var lastFull = 0
        var lastPulse = 0
        var lastScales = 0

        function loop(now) {
          if (cancelled) return
          rafRef.current = window.requestAnimationFrame(loop)
          // Poll at 1.5Hz. A poll only ever carries live numbers; the scene is
          // rebuilt on a slow timer or right after a stale answer. Downloading
          // the whole brain twice a second is what made the panel drop the
          // connection in the first place.
          if (now - lastFetch > 660) {
            lastFetch = now
            var wantFull = now - lastFull > 12000
            if (wantFull) lastFull = now
            if (wantFull || revRef.current === null) {
              // No revision yet means nothing has ever been drawn: the scene
              // has to arrive in full before a delta would mean anything.
              lastFull = now
              fetchScene()
                .then(function (data) {
                  if (cancelled) return
                  latestRef.current = data
                  revRef.current = data.revision ?? null
                  renderer.setData(data)
                  after(data)
                })
                .catch(function (failure) {
                  if (cancelled) return
                  setError('连接失败：' + (failure && failure.message ? failure.message : String(failure)))
                })
            } else {
            fetchState(revRef.current)
              .then(function (data) {
                if (cancelled) return
                if (data.unchanged === true || data.stale === true) {
                  renderer.applyDelta(data)
                  if (data.stale === true && now - lastFull > 2000) lastFull = 0
                } else {
                  latestRef.current = data
                  revRef.current = data.revision ?? null
                  renderer.setData(data)
                }
                after(data)
              })
              .catch(function (failure) {
                if (cancelled) return
                setError('连接失败：' + (failure && failure.message ? failure.message : String(failure)))
              })
            }
          }
          // The multi-scale panels are analytic, not animated: 3s is fast
          // enough to watch a phase turn over without re-running the
          // connectome report (O(n^2) on the module pass) every frame.
          if (now - lastScales > 3000) {
            lastScales = now
            fetchScales()
              .then(function (data) { if (!cancelled) setScales(data) })
              .catch(function () { /* the status bar keeps its last value */ })
            fetchSelf()
              .then(function (data) { if (!cancelled) setSelfModel(data) })
              .catch(function () { /* optional panel */ })
            fetchPersona()
              .then(function (data) { if (!cancelled) setPersona(data) })
              .catch(function () { /* optional panel */ })
            fetchDisposition()
              .then(function (data) { if (!cancelled) setDisposition(data) })
              .catch(function () { /* optional panel */ })
            fetchFlags()
              .then(function (data) {
                if (cancelled) return
                if (data && data.flags) setFlags(data.flags)
              })
              .catch(function () { /* optional panel */ })
            fetchWorkspaces()
              .then(function (data) { if (!cancelled) setWorkspaceData(data) })
              .catch(function () { /* optional panel */ })
            fetchLedger()
              .then(function (data) { if (!cancelled) setLedger(data) })
              .catch(function () { /* optional panel */ })
            fetchPromises('open')
              .then(function (data) { if (!cancelled) setPromiseData(data) })
              .catch(function () { /* optional panel */ })
          }
          // Labels are gone by design (canvas stays clean, detail lives in the
          // right-hand inspector), so no 10Hz DOM refresh is needed any more.
          try {
            renderer.draw(now)
          } catch (failure) {
            cancelled = true
            setError('渲染失败：' + (failure && failure.message ? failure.message : String(failure)))
          }
        }
        rafRef.current = window.requestAnimationFrame(loop)

        return function () {
          cancelled = true
          window.cancelAnimationFrame(rafRef.current)
          window.removeEventListener('resize', resize)
          renderer.dispose()
          rendererRef.current = null
        }
      }, [open])

      // ---- mouse ----
      useEffect(function () {
        if (!open) return undefined
        var canvas = canvasRef.current
        if (canvas === null) return undefined
        var dragging = false
        var panning = false
        var lastX = 0
        var lastY = 0

        function onDown(event) {
          var renderer = rendererRef.current
          if (renderer === null) return
          if (event.button === 2) {
            panning = true
          } else {
            dragging = true
            canvas.classList.add('dragging')
          }
          lastX = event.clientX
          lastY = event.clientY
        }
        function onMove(event) {
          var renderer = rendererRef.current
          if (renderer === null) return
          if (!dragging && !panning) {
            var rect = canvas.getBoundingClientRect()
            var hover = renderer.pick(event.clientX - rect.left, event.clientY - rect.top)
            renderer.setHovered(hover)
            return
          }
          var dx = event.clientX - lastX
          var dy = event.clientY - lastY
          lastX = event.clientX
          lastY = event.clientY
          if (dragging) {
            renderer.camera.yaw -= dx * 0.006
            renderer.camera.pitch = Math.max(-1.35, Math.min(1.35, renderer.camera.pitch + dy * 0.006))
          } else {
            var scale = renderer.camera.distance * 0.0016
            renderer.camera.target[0] -= dx * scale
            renderer.camera.target[1] += dy * scale
          }
        }
        function onUp() {
          dragging = false
          panning = false
          canvas.classList.remove('dragging')
        }
        function onWheel(event) {
          var renderer = rendererRef.current
          if (renderer === null) return
          event.preventDefault()
          var factor = Math.exp(event.deltaY * 0.0012)
          renderer.camera.distance = Math.max(0.35, Math.min(12, renderer.camera.distance * factor))
          setZoom(Math.round((2.9 / renderer.camera.distance) * 100))
        }
        function onClick(event) {
          var renderer = rendererRef.current
          if (renderer === null) return
          var rect = canvas.getBoundingClientRect()
          var hit = renderer.pick(event.clientX - rect.left, event.clientY - rect.top)
          renderer.setSelected(hit)
          setSelected(hit)
          if (hit === null) {
            setDetail(null)
          } else {
            setFull(null)
            fetchNode(hit)
              .then(function (data) { setDetail(data) })
              .catch(function () { setDetail(null) })
          }
        }
        function onDoubleClick(event) {
          var renderer = rendererRef.current
          if (renderer === null) return
          var rect = canvas.getBoundingClientRect()
          var hit = renderer.pick(event.clientX - rect.left, event.clientY - rect.top)
          if (hit === null) renderer.reset()
          else renderer.focus(hit)
        }

        canvas.addEventListener('mousedown', onDown)
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
        canvas.addEventListener('wheel', onWheel, { passive: false })
        canvas.addEventListener('click', onClick)
        canvas.addEventListener('dblclick', onDoubleClick)
        canvas.addEventListener('contextmenu', function (e) { e.preventDefault() })

        return function () {
          canvas.removeEventListener('mousedown', onDown)
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
          canvas.removeEventListener('wheel', onWheel)
          canvas.removeEventListener('click', onClick)
          canvas.removeEventListener('dblclick', onDoubleClick)
        }
      }, [open])

      // ---- keyboard ----
      useEffect(function () {
        if (!open) return undefined
        function onKey(event) {
          var renderer = rendererRef.current
          if (event.key === 'Escape') {
            setOpen(false)
            return
          }
          if (renderer === null) return
          if (event.key === 'r' || event.key === 'R') {
            renderer.reset()
          } else if (event.key === 'f' || event.key === 'F') {
            if (selected !== null) renderer.focus(selected)
          } else if (event.key === 'Tab') {
            event.preventDefault()
            setPure(function (v) {
              var next = !v
              renderer.togglePure()
              return next
            })
          } else if (event.key === 'h' || event.key === 'H') {
            setShellOn(renderer.toggleShell())
          } else if (event.key === ' ') {
            event.preventDefault()
            setAutoRotate(renderer.toggleAutoRotate())
          }
        }
        window.addEventListener('keydown', onKey)
        return function () { window.removeEventListener('keydown', onKey) }
      }, [open, selected])

      var onSearch = useCallback(function (value) {
        setQuery(value)
        if (value.trim() === '') {
          setHits([])
          return
        }
        searchBrain(value)
          .then(function (data) { setHits(data.hits ?? []) })
          .catch(function () { setHits([]) })
      }, [])

      var onPhase = useCallback(function (next) {
        postJson('/phase', { phase: next }).catch(function () { /* the poller catches up */ })
      }, [])

      var onEthics = useCallback(function (key, value) {
        var next = Object.assign({}, ethics ?? {}, { [key]: value })
        setEthics(next)
        postJson('/ethics', { values: { [key]: value } }).catch(function () { /* keep local */ })
      }, [ethics])

      var onThink = useCallback(function () {
        thinkNow()
          .then(function (data) {
            if (data && data.thought) {
              setThoughts(function (list) {
                var next = list.slice(-11)
                next.push(data.thought)
                return next
              })
            }
          })
          .catch(function () { /* the DMN tick will catch up */ })
      }, [])

      var onQuality = useCallback(function (value) {
        var renderer = rendererRef.current
        if (renderer !== null) renderer.setQuality(value)
        setQuality(value)
      }, [])

      if (!open) return null

      var phaseChips = PHASES.map(function (p) {
        return h(
          'button',
          {
            key: p,
            className: 'nm-btn' + (p === phase ? ' on' : ''),
            onClick: function () { onPhase(p) },
            title: '切换到「' + (PHASE_LABEL[p] ?? p) + '」相位',
          },
          PHASE_LABEL[p] ?? p,
        )
      })

      var ethicsRows = ethics === null ? null : Object.keys(ethics)
        .filter(function (k) { return k !== 'updatedAt' })
        .map(function (key) {
          var value = ethics[key]
          return h(
            'div',
            { className: 'nm-slider', key: key },
            h('span', null, key),
            h('input', {
              type: 'range',
              min: 0,
              max: 1,
              step: 0.01,
              value: value,
              onChange: function (event) { onEthics(key, Number(event.target.value)) },
            }),
            h('b', null, Number(value).toFixed(2)),
          )
        })

      // m03016: the canvas must stay clean - no floating labels. Node detail is
      // shown in the right-hand inspector after a click, so nothing is lost.
      var labelNodes = null
      void labels

      var thoughtRows = thoughts.length === 0
        ? h('div', { className: 'nm-empty' }, '还没有自发思绪，点「想一下」催一条。')
        : thoughts.slice(-6).reverse().map(function (item, index) {
          return h(
            'div',
            { className: 'nm-thought', key: item.id ?? ('th' + index) },
            item.text,
            h('i', null, (item.source === 'dmn' ? 'DMN 自发 · ' : '') + String(item.at ?? '').slice(11, 19)),
          )
        })

      var latestFeed = feed.length === 0 ? null : feed[feed.length - 1]

      var qualButtons = [0, 1, 2].map(function (level) {
        return h(
          'button',
          {
            key: level,
            className: quality === level ? 'on' : '',
            onClick: function () { onQuality(level) },
            title: ['低画质 · 1500 纤维', '中画质 · 4000 纤维', '高画质 · 12000 纤维'][level],
          },
          ['低', '中', '高'][level],
        )
      })

      // ---- multi-scale panel (v0.4 section 11.2) ----
      var levelButtons = ['L0', 'M1', 'M2'].map(function (id) {
        return h(
          'button',
          {
            key: id,
            className: 'nm-btn' + (level === id ? ' on' : ''),
            onClick: function () { setLevel(id) },
            title: {
              L0: '连接组总览：小世界、模块、rich-club、分支比',
              M1: '海马三突触环路 EC→DG→CA3→CA1 与 γ 波段',
              M2: '网格细胞模块与径向分布',
            }[id],
          },
          id,
        )
      })

      var scaleBody = null
      if (scales === null || scales.ok !== true) {
        scaleBody = [h('div', { className: 'nm-empty', key: 'wait' }, '多尺度数据加载中…')]
      } else if (level === 'L0') {
        var m3 = scales.m3 ?? {}
        var crit = scales.criticality ?? {}
        var club = Array.isArray(m3.richClub) ? m3.richClub.slice(0, 3) : []
        scaleBody = [
          h('div', { className: 'nm-kv', key: 'v' }, h('span', null, '结构'), h('span', null, String(m3.verdict ?? '-'))),
          h('div', { className: 'nm-kv', key: 'c' }, h('span', null, '聚类系数'), h('span', null, Number(m3.clustering ?? 0).toFixed(3))),
          h('div', { className: 'nm-kv', key: 'p' }, h('span', null, '平均路径'), h('span', null, Number(m3.pathLength ?? 0).toFixed(2))),
          h('div', { className: 'nm-kv', key: 'm' }, h('span', null, '模块数'), h('span', null, String(m3.modules ?? 0))),
          h('div', { className: 'nm-kv', key: 's' }, h('span', null, '分支比 σ'),
            h('span', null, Number(crit.sigma ?? 0).toFixed(2) + ' · ' + String(crit.verdict ?? '-'))),
          h('div', { className: 'nm-kv', key: 'r' }, h('span', null, 'rich-club'),
            h('span', null, club.map(function (item) { return String(item.degree) }).join(' / ') || '-')),
          h('div', { className: 'nm-netrow', key: 'nets' },
            h('span', { className: 'nm-net dmn' }, 'DMN'),
            h('span', { className: 'nm-net sal' }, '显著性'),
            h('span', { className: 'nm-net exe' }, '执行')),
        ]
      } else if (level === 'M1') {
        var ws = scales.m5?.workspace ?? {}
        scaleBody = [
          h('div', { className: 'nm-loop', key: 'loop' },
            ['EC', 'DG', 'CA3', 'CA1'].map(function (stage) {
              return h('span', { className: 'nm-stage', key: stage }, stage)
            })),
          h('div', { className: 'nm-kv', key: 'cap' }, h('span', null, 'GNW 容量'), h('span', null, String(ws.capacity ?? 4))),
          h('div', { className: 'nm-kv', key: 'thr' }, h('span', null, '点燃阈值'), h('span', null, Number(ws.threshold ?? 0).toFixed(2))),
          h('div', { className: 'nm-kv', key: 'ig' }, h('span', null, '已点燃'),
            h('span', null, String(Array.isArray(ws.ignited) ? ws.ignited.length : 0))),
          h('div', { className: 'nm-kv', key: 'err' }, h('span', null, '预测误差'),
            h('span', null, Number(scales.m5?.meanPredictionError ?? 0).toFixed(3))),
          h('div', { className: 'nm-kv', key: 'g' }, h('span', null, 'γ 波段'),
            h('span', null, String(scales.phase?.params?.gamma ?? '-'))),
        ]
      } else {
        var m2 = scales.m2 ?? {}
        var buckets = Array.isArray(m2.radialBuckets) ? m2.radialBuckets : []
        var peak = buckets.reduce(function (acc, item) { return Math.max(acc, Number(item.n ?? 0)) }, 1)
        scaleBody = [
          h('div', { className: 'nm-kv', key: 'mods' }, h('span', null, '网格模块'), h('span', null, String(m2.modules ?? 0))),
          h('div', { className: 'nm-kv', key: 'sp' }, h('span', null, 'λ / 比'),
            h('span', null, Number(m2.spacing ?? 0).toFixed(2) + ' · ' + Number(m2.ratio ?? 0).toFixed(2))),
          h('div', { className: 'nm-grid', key: 'grid' }, buckets.map(function (item, index) {
            var height = Math.round((Number(item.n ?? 0) / peak) * 46)
            return h('i', { key: 'b' + index, style: { height: Math.max(3, height) + 'px' },
              title: 'r=' + item.r + ' · ' + item.n })
          })),
        ]
      }

      var clipModes = [
        ['off', '关闭'],
        ['x+', '右半'],
        ['x-', '左半'],
        ['y+', '上部'],
        ['y-', '下部'],
        ['z+', '前部'],
        ['z-', '后部'],
      ]
      var anatLevels = [
        [0, '轮廓'],
        [1, '叶与核团'],
        [2, '束与脑室'],
      ]
      var circuitCard = h(
        'div',
        { className: 'nm-card' },
        h('h4', null, '\u8bb0\u5fc6\u73af\u8def'),
        h(
          'div',
          { className: 'nm-row' },
          [
            ['trisynaptic', '\u4e09\u7a81\u89e6'],
            ['papez', 'Papez'],
            ['gating', '\u4e18\u8111\u95e8\u63a7'],
            ['basal', '\u57fa\u5e95\u8d1f'],
          ].map(function (item) {
            var lit = circuitOn[item[0]] === true
            return h('button', {
              key: item[0],
              className: 'nm-btn' + (lit ? ' on' : ''),
              onClick: function () {
                var next = Object.assign({}, circuitOn)
                next[item[0]] = lit !== true
                setCircuitOn(next)
                var renderer = rendererRef.current
                if (renderer !== null) renderer.setCircuits(next)
              },
            }, item[1])
          }),
        ),
        h('h4', null, '\u7740\u8272\u65b9\u5f0f'),
        h(
          'div',
          { className: 'nm-row' },
          [
            ['structure', '\u7ed3\u6784\u8272'],
            ['phase', '\u76f8\u4f4d\u8272'],
            ['heat', '\u6fc0\u6d3b\u70ed\u5ea6'],
          ].map(function (item) {
            var lit = colorMode === item[0]
            return h('button', {
              key: item[0],
              className: 'nm-btn' + (lit ? ' on' : ''),
              onClick: function () {
                setColorModeState(item[0])
                var renderer = rendererRef.current
                if (renderer !== null) renderer.setColorMode(item[0])
              },
            }, item[1])
          }),
        ),
        h('button', {
          className: 'nm-btn',
          onClick: function () {
            var renderer = rendererRef.current
            if (renderer === null) return
            try {
              var href = renderer.snapshot()
              var link = document.createElement('a')
              link.href = href
              link.download = 'neuromem-' + Date.now() + '.png'
              document.body.appendChild(link)
              link.click()
              document.body.removeChild(link)
            } catch (failure) {
              setError('\u5bfc\u51fa\u5931\u8d25\uff1a' + (failure && failure.message ? failure.message : String(failure)))
            }
          },
        }, '\u5bfc\u51fa PNG'),
      )

      var clipCard = h(
        'div',
        { className: 'nm-card' },
        h('h4', null, '剖面与层级'),
        h('div', { className: 'nm-qual' }, clipModes.map(function (item) {
          var on = clip === item[0]
          return h('button', {
            key: 'clip-' + item[0],
            className: 'nm-btn' + (on ? ' on' : ''),
            onClick: function () {
              var renderer = rendererRef.current
              var next = on ? 'off' : item[0]
              setClip(next)
              if (renderer !== null) renderer.setClip(next, clipPos)
            },
          }, item[1])
        })),
        h('div', { className: 'nm-slider' },
          h('span', null, '切面'),
          h('input', {
            type: 'range',
            min: -100,
            max: 100,
            value: Math.round(clipPos * 100),
            onChange: function (event) {
              var pos = Number(event.target.value) / 100
              setClipPos(pos)
              var renderer = rendererRef.current
              if (renderer !== null) renderer.setClip(clip, pos)
            },
          }),
          h('b', null, Math.round(clipPos * 100) + '%')),
        h('div', { className: 'nm-qual' }, anatLevels.map(function (item) {
          var on = anatLevel === item[0]
          return h('button', {
            key: 'anatlevel-' + item[0],
            className: 'nm-btn' + (on ? ' on' : ''),
            onClick: function () {
              setAnatLevel(item[0])
              var renderer = rendererRef.current
              if (renderer !== null) renderer.setLevelMode(item[0])
            },
          }, item[1])
        })),
        h('div', { className: 'nm-qual' }, ['V1', 'V2', 'V3', 'V4', 'V5', 'V6'].map(function (name) {
          return h('button', {
            key: 'view-' + name,
            className: 'nm-btn',
            onClick: function () {
              var renderer = rendererRef.current
              if (renderer !== null) renderer.preset(name)
            },
          }, name)
        })),
      )

      // One card that shows every view switch at once, plus the one setting
      // worth remembering between sessions. Grouped in three rows so a glance
      // answers "what is this map doing right now".
      var settingsCard = h(
        'div',
        { className: 'nm-card' },
        h('h4', null, '设置'),
        h('div', { className: 'nm-label' }, '显示'),
        h('div', { className: 'nm-qual' }, [
          [0, '低'],
          [1, '中'],
          [2, '高'],
        ].map(function (item) {
          var on = Number(quality) === item[0]
          return h('button', {
            key: 'set-quality-' + item[0],
            className: 'nm-btn' + (on ? ' on' : ''),
            onClick: function () { onQuality(item[0]) },
          }, item[1])
        })),
        h('div', { className: 'nm-qual' }, [
          ['shell', '脑壳', shellOn === true],
          ['spin', '自转', autoRotate === true],
          ['pure', '纯净', pure === true],
        ].map(function (item) {
          return h('button', {
            key: 'set-toggle-' + item[0],
            className: 'nm-btn' + (item[2] ? ' on' : ''),
            onClick: function () {
              var renderer = rendererRef.current
              if (renderer === null) return
              if (item[0] === 'shell') setShellOn(renderer.toggleShell())
              else if (item[0] === 'spin') setAutoRotate(renderer.toggleAutoRotate())
              else setPure(renderer.togglePure())
            },
          }, item[1])
        })),
        h('div', { className: 'nm-label' }, '开启'),
        h('div', { className: 'nm-qual' },
          h('button', {
            className: 'nm-btn' + (autoOpen === true ? ' on' : ''),
            onClick: function () {
              var next = autoOpen !== true
              setAutoOpen(next)
              writeAutoOpen(next)
              if (next === true) setOpen(true)
            },
          }, autoOpen === true ? '一开就开' : '点开才开'),
        ),
        h('div', { className: 'nm-label' }, '一键'),
        h('div', { className: 'nm-qual' },
          h('button', {
            className: 'nm-btn',
            onClick: function () {
              var renderer = rendererRef.current
              if (renderer === null) return
              renderer.setQuality(2)
              setQuality(2)
              renderer.setLevelMode(2)
              setAnatLevel(2)
              setColorModeState('structure')
              renderer.setColorMode('structure')
              var next = { trisynaptic: true, papez: true, gating: true, basal: true }
              setCircuitOn(next)
              renderer.setCircuits(next)
              setClip('off')
              renderer.setClip('off', clipPos)
              renderer.reset()
            },
          }, '恢复默认'),
          h('button', {
            className: 'nm-btn',
            onClick: function () {
              var renderer = rendererRef.current
              if (renderer === null) return
              try {
                var href = renderer.snapshot()
                var link = document.createElement('a')
                link.href = href
                link.download = 'neuromem-' + Date.now() + '.png'
                document.body.appendChild(link)
                link.click()
                document.body.removeChild(link)
              } catch (failure) {
                setError('导出失败：' + (failure && failure.message ? failure.message : String(failure)))
              }
            },
          }, '导出 PNG'),
        ),
        h('div', { className: 'nm-label' }, '快捷键'),
        h('div', { style: { fontSize: 11, lineHeight: 1.6, opacity: 0.62 } },
          '拖拽旋转 · 右键平移 · 滚轮缩放 · 双击聚焦 · 空格自转 · R 回正 · H 脑壳 · Tab 纯净 · Esc 收起',
        ),
      )

      var scaleCard = h(
        'div',
        { className: 'nm-card nm-scale' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 } },
          h('h4', { style: { margin: 0 } }, '多尺度机理'),
          h('div', { className: 'nm-qual' }, levelButtons)),
        h('div', { className: 'nm-scale-body' }, scaleBody),
      )

      // ---- M4 status bar: phase, modulator vector, ethics tension ----
      var modulators = scales?.phase?.modulators ?? null
      var modulatorRow = modulators === null ? null : Object.keys(modulators).map(function (key) {
        var value = Number(modulators[key] ?? 0)
        return h('span', { className: 'nm-mod', key: key, title: key + ' ' + value.toFixed(2) },
          key.toUpperCase(),
          h('i', { style: { width: Math.round(value * 26) + 'px' } }))
      })
      var tension = Number(scales?.m5?.ethics?.tension ?? 0)
      var statusBar = h(
        'div',
        { className: 'nm-status' },
        h('span', { className: 'nm-chip phase' }, String(scales?.phase?.phase ?? phase)),
        modulatorRow,
        h('span', { className: 'nm-tension' + (tension > 0.55 ? ' hot' : '') },
          'ethics ' + tension.toFixed(2)),
      )

      // ---- persona + self panels ----
      // 【忆质 · 伴生版】人格默认关闭：本卡片只在宿主开启人格开关后显示。
      var personaCard = flags === null || flags.persona !== true || persona === null || persona.ok !== true ? null : h(
        'div',
        { className: 'nm-card' },
        h('h4', null, '人格 · 单源锁定'),
        h('div', { className: 'nm-kv' },
          h('span', null, '来源'),
          h('span', { style: { fontSize: 10, opacity: 0.72 } },
            String(persona.source ?? '').split(/[\\/]/).pop() ?? '')),
        h('div', { className: 'nm-kv' },
          h('span', null, 'facet'),
          h('span', null, String((persona.facets ?? []).length) + (persona.loaded ? ' · 已加载' : ' · 兜底'))),
        h('div', { className: 'nm-facets' }, (Array.isArray(persona.facets) ? persona.facets : []).map(function (facet) {
          return h('span', { className: 'nm-facet', key: facet.id, title: facet.content ?? '' },
            facet.label ?? facet.id)
        })),
      )

      // ---- L2 disposition: the six traits that are allowed to drift ----
      var dispositionCard = disposition === null || disposition.ok !== true ? null : (function () {
        var traits = disposition.disposition?.traits ?? {}
        var keys = Object.keys(traits)
        if (keys.length === 0) return null
        var rows = keys.map(function (key) {
          var value = Number(traits[key] ?? 0)
          return h('div', { className: 'nm-trait', key: key, title: key + ' ' + value.toFixed(3) },
            h('span', null, key),
            h('i', null, h('b', { style: { width: Math.round(value * 100) + '%' } })),
            h('em', null, value.toFixed(2)))
        })
        var recent = Array.isArray(disposition.recent) ? disposition.recent.slice(-4).reverse() : []
        var steps = recent.length === 0 ? null : h('div', { className: 'nm-delta', style: { marginTop: 8 } },
          recent.map(function (step, index) {
            return h('div', { key: 'g' + index },
              h('b', null, String(step.facet ?? '?')),
              ' ' + Number(step.before ?? 0).toFixed(2) + ' → ' + Number(step.after ?? 0).toFixed(2),
              ' · ' + String(step.driver ?? ''))
          }))
        return h(
          'div',
          { className: 'nm-card' },
          h('h4', null, '性情 · L2 可塑'),
          h('div', { className: 'nm-kv' },
            h('span', null, '调整次数'),
            h('span', null, String(disposition.disposition?.count ?? 0) +
              ' · Δ' + Number(disposition.disposition?.totalAbsDelta ?? 0).toFixed(2))),
          rows,
          steps,
        )
      })()

      // 【忆质 · 伴生版】宿主能力开关卡片：人格 / 二次备份默认关闭，宿主
      // 在这里手动开启后，对应功能页才会显示。关闭时同样如实展示。
      var flagsCard = flags === null ? null : (function () {
        var personaOn = flags.persona === true
        var mirrorOn = flags.mirror === true
        function toggle(key) {
          var body = {}
          body[key] = key === 'persona' ? !personaOn : !mirrorOn
          postJson('/flags', body)
            .then(function (data) {
              if (data && data.flags) setFlags(data.flags)
              // 开启人格后立即拉一次人格数据，让 persona 卡片马上出现。
              if (data && data.flags && data.flags.persona === true) {
                fetchPersona().then(function (p) { setPersona(p) }).catch(function () {})
              }
            })
            .catch(function () { /* the panel keeps the old state */ })
        }
        return h(
          'div',
          { className: 'nm-card' },
          h('h4', null, '忆质 · 能力开关'),
          h('div', { className: 'nm-kv' },
            h('span', null, '人格（默认关）'),
            h('button', {
              className: 'nm-btn' + (personaOn ? ' on' : ''),
              onClick: function () { toggle('persona') },
            }, personaOn ? '已开启' : '开启')),
          h('div', { className: 'nm-kv' },
            h('span', null, '二次备份（默认关）'),
            h('button', {
              className: 'nm-btn' + (mirrorOn ? ' on' : ''),
              onClick: function () { toggle('mirror') },
            }, mirrorOn ? '已开启' : '开启')),
          h('div', { className: 'nm-kv', style: { opacity: 0.75 } },
            h('span', null, '自进化'),
            h('span', null, '始终开启 · 记宿主偏好')),
        )
      })()

      var workspaceCard = workspaceData === null || workspaceData.ok !== true ? null : (function () {
        var rows = Array.isArray(workspaceData.workspaces) ? workspaceData.workspaces : []
        if (rows.length === 0) return null
        var current = workspaceData.current === null || workspaceData.current === undefined
          ? null
          : String(workspaceData.current).replace(/\\/g, '/').toLowerCase()
        return h(
          'div',
          { className: 'nm-card' },
          h('h4', null, '记忆工作区'),
          h('div', { className: 'nm-kv' },
            h('span', null, '项目数'),
            h('span', null, String(rows.length))),
          rows.slice(0, 8).map(function (row) {
            // The key is the normalised path; the last segment is the only part
            // a human can actually read, so that is what the row shows.
            var parts = String(row.key ?? '').split('/').filter(function (part) { return part !== '' })
            var name = parts.length === 0 ? String(row.key ?? '') : parts[parts.length - 1]
            var isCurrent = current !== null && String(row.key ?? '') === current
            return h('div', { className: 'nm-ws' + (isCurrent ? ' on' : ''), key: String(row.key ?? name), title: String(row.cwd ?? row.key ?? '') },
              h('span', { className: 'nm-ws-name' }, name),
              h('em', null, String(row.nodes ?? 0)))
          }),
        )
      })()

      var ledgerCard = ledger === null || ledger.ok !== true ? null : (function () {
        var l = ledger.ledger ?? {}
        var lanes = l.lanes ?? {}
        var owed = l.promises ?? {}
        var rows = LANES.map(function (lane) {
          return h('div', { className: 'nm-kv', key: 'lg-' + lane.key },
            h('span', null, lane.label),
            h('span', null, String(lanes[lane.key] ?? 0)))
        })
        return h(
          'div',
          { className: 'nm-card' },
          h('h4', null, '记忆账本'),
          rows,
          h('div', { className: 'nm-kv' },
            h('span', null, '欠着 / 已还 / 作废'),
            h('span', null, String(owed.open ?? 0) + ' / ' + String(owed.kept ?? 0) + ' / ' + String(owed.dropped ?? 0))),
          h('div', { className: 'nm-kv' },
            h('span', null, '受保护（不可遗忘）'),
            h('span', null, String(l.protectedCount ?? 0))),
          h('div', { className: 'nm-kv' },
            h('span', null, '低可信'),
            h('span', null, String(l.lowConfidence ?? 0))),
        )
      })()

      // A promise is only worth having if a person can mark it paid. The two
      // buttons are the whole point of the ledger: the system proposes, the
      // user decides whether it was actually done.
      var promiseCard = promiseData === null || promiseData.ok !== true ? null : (function () {
        var rows = Array.isArray(promiseData.promises) ? promiseData.promises : []
        var counts = promiseData.counts ?? {}
        return h(
          'div',
          { className: 'nm-card' },
          h('h4', null, '还欠着的事'),
          h('div', { className: 'nm-kv' },
            h('span', null, '未结 / 已还 / 作废'),
            h('span', null, String(counts.open ?? 0) + ' / ' + String(counts.kept ?? 0) + ' / ' + String(counts.dropped ?? 0))),
          rows.length === 0
            ? h('div', { className: 'nm-empty' }, '没有欠着的事')
            : rows.slice(0, 6).map(function (row) {
              var promise = row.promise ?? {}
              return h(
                'div',
                { className: 'nm-promise', key: String(row.id ?? '') },
                h('div', { className: 'nm-promise-what' }, String(promise.what ?? row.label ?? '')),
                h('div', { className: 'nm-promise-meta' },
                  (promise.from === 'assistant' ? '我答应你' : '你交代我')
                  + (promise.due ? ' · 约在 ' + String(promise.due).slice(0, 10) : '')),
                h('div', { className: 'nm-promise-acts' },
                  h('button', {
                    className: 'nm-btn nm-mini',
                    onClick: function () {
                      postJson('/promise', { id: row.id, status: 'kept', cue: 'panel' })
                        .then(function () {
                          fetchPromises('open').then(setPromiseData).catch(function () {})
                          fetchLedger().then(setLedger).catch(function () {})
                        })
                        .catch(function () {})
                    },
                  }, '已兑现'),
                  h('button', {
                    className: 'nm-btn nm-mini',
                    onClick: function () {
                      postJson('/promise', { id: row.id, status: 'dropped', cue: 'panel' })
                        .then(function () {
                          fetchPromises('open').then(setPromiseData).catch(function () {})
                          fetchLedger().then(setLedger).catch(function () {})
                        })
                        .catch(function () {})
                    },
                  }, '作废')),
              )
            }),
        )
      })()

      var selfCard = selfModel === null || selfModel.ok !== true ? null : h(
        'div',
        { className: 'nm-card' },
        h('h4', null, '自我模型'),
        h('div', { className: 'nm-kv' },
          h('span', null, '名字'), h('span', null, String(selfModel.self?.identity?.name ?? '-'))),
        h('div', { className: 'nm-kv' },
          h('span', null, '章节'), h('span', null, String(selfModel.self?.continuity?.chapters ?? 0))),
        h('div', { className: 'nm-kv' },
          h('span', null, '叙事漂移'),
          h('span', null, Number(selfModel.self?.continuity?.narrativeDrift ?? 0).toFixed(3))),
        selfModel.narrative
          ? h('div', { className: 'nm-body', style: { marginTop: 8, maxHeight: 150, overflowY: 'auto' } },
            String(selfModel.narrative).slice(0, 700))
          : null,
      )

      // Lane chips filter the hits already on screen. A lane with no hits is
      // still shown: an empty lane is information, not a bug.
      var visibleHits = laneFilter === null
        ? hits
        : hits.filter(function (hit) { return String(hit.lane ?? '') === String(laneFilter) })

      return h(
        'div',
        { className: 'nm-root', 'data-plugin': 'neuro-mem-companion' },
        h('canvas', { className: 'nm-canvas', ref: canvasRef }),
        labelNodes,

        // The always-visible way out: a round X that collapses the brain back
        // into the sidebar glyph.
        h(
          'button',
          {
            className: 'nm-close',
            title: '收起忆质（Esc）',
            'aria-label': '收起忆质',
            onClick: function () { setOpen(false) },
          },
          '✕',
          h('small', null, '收起'),
        ),

        h(
          'div',
          { className: 'nm-top' },
          h('div', { className: 'nm-title' }, '忆质 · 记忆云图'),
          h('div', { className: 'nm-chip phase' }, PHASE_LABEL[phase] ?? phase),
          h('div', { className: 'nm-chip' }, counts.nodes + ' 节点'),
          h('div', { className: 'nm-chip' }, stats.edges + ' 纤维'),
          h('div', { className: 'nm-chip' }, ingested + ' 已吸入'),
          h('div', { className: 'nm-spacer' }),
          pure ? null : h('div', { className: 'nm-chip' }, zoom + '%'),
          h('div', { className: 'nm-qual' }, qualButtons),
          h('button', { className: 'nm-btn' + (anatomyOn ? ' on' : ''), title: '解剖结构：' + anatomyCount + ' 个区块', onClick: function () {
            var renderer = rendererRef.current
            if (renderer !== null) setAnatomyOn(renderer.toggleAnatomy())
          } }, '解剖'),
          h('button', { className: 'nm-btn' + (shellOn ? ' on' : ''), onClick: function () {
            var renderer = rendererRef.current
            if (renderer !== null) setShellOn(renderer.toggleShell())
          } }, '脑壳'),
          h('button', { className: 'nm-btn' + (autoRotate ? ' on' : ''), onClick: function () {
            var renderer = rendererRef.current
            if (renderer !== null) setAutoRotate(renderer.toggleAutoRotate())
          } }, '自转'),
          h('button', { className: 'nm-btn' + (pure ? ' on' : ''), onClick: function () {
            var renderer = rendererRef.current
            if (renderer !== null) setPure(renderer.togglePure())
          } }, '纯净'),
          h('button', { className: 'nm-btn', onClick: function () {
            var renderer = rendererRef.current
            if (renderer !== null) renderer.reset()
          } }, '回正'),
        ),

        pure ? null : h(
          'div',
          { className: 'nm-left' },
          h('input', {
            className: 'nm-input',
            placeholder: '搜索记忆节点…',
            value: query,
            onChange: function (event) { onSearch(event.target.value) },
          }),
          // The four lanes are a filter over what is already on screen rather
          // than a second query: the user asked to see the memory they are
          // looking at by kind, not to search again.
          h(
            'div',
            { className: 'nm-lanes' },
            LANES.map(function (lane) {
              var on = laneFilter === lane.key
              return h(
                'button',
                {
                  key: 'lane-' + lane.key,
                  className: 'nm-lane' + (on ? ' on' : ''),
                  title: lane.label,
                  onClick: function () { setLaneFilter(on ? null : lane.key) },
                },
                lane.short,
              )
            }),
          ),
          h(
            'div',
            { className: 'nm-hits' },
            visibleHits.length === 0
              ? (query.trim() === '' ? null : h('div', { className: 'nm-empty' }, '没有命中'))
              : visibleHits.map(function (hit) {
                return h(
                  'div',
                  {
                    key: hit.id,
                    className: 'nm-hit',
                    onClick: function () {
                      var renderer = rendererRef.current
                      if (renderer !== null) {
                        renderer.setSelected(hit.id)
                        renderer.focus(hit.id)
                      }
                      fetchDetail(hit.id, query).catch(function () { /* feedback is best-effort */ })
                      setSelected(hit.id)
                      setFull(null)
                      fetchNode(hit.id)
                        .then(function (data) { setDetail(data) })
                        .catch(function () { setDetail(null) })
                    },
                  },
                  hit.label,
                  h('span', { style: { opacity: 0.5, marginLeft: 6, fontSize: 10 } }, hit.organ),
                )
              }),
          ),
          scaleCard,
        ),

        pure ? null : h(
          'div',
          { className: 'nm-right' },
          error === null ? null : h('div', { className: 'nm-card nm-err' }, error),
          settingsCard,
          flagsCard,
          circuitCard,
          clipCard,
          personaCard,
          dispositionCard,
          ledgerCard,
          promiseCard,
          workspaceCard,
          selfCard,
          detail === null ? null : h(
            'div',
            { className: 'nm-card' },
            h('div', { className: 'nm-label' }, detail.node?.label ?? ''),
            h('div', { className: 'nm-kv' }, h('span', null, '器官'), h('span', null, detail.node?.organ ?? '')),
            h('div', { className: 'nm-kv' }, h('span', null, '类型'), h('span', null, detail.node?.kind ?? '')),
            h('div', { className: 'nm-kv' },
              h('span', null, '分栏'),
              h('span', null, String(detail.node?.lane ?? '-'))),
            h('div', { className: 'nm-kv' },
              h('span', null, '可信度'),
              h('span', null, Number(detail.node?.confidence ?? 0).toFixed(2))),
            h('div', { className: 'nm-kv' }, h('span', null, '强度'), h('span', null, Number(detail.node?.strength ?? 0).toFixed(3))),
            h('div', { className: 'nm-kv' }, h('span', null, '痕迹'), h('span', null, String(detail.node?.traceCount ?? 0))),
            h('div', { className: 'nm-kv' },
              h('span', null, '状态'),
              h('span', { className: 'nm-life nm-life-' + String(detail.node?.lifecycle ?? 'active') },
                detail.node?.lifecycle === 'deep' ? '深眠' : detail.node?.lifecycle === 'dormant' ? '沉寂' : '清醒',
                Number(detail.node?.wakeCount ?? 0) > 0 ? ' · 醒过 ' + String(detail.node.wakeCount) + ' 次' : '')),
            detail.node?.content ? h('div', { className: 'nm-body', style: { marginTop: 8 } }, detail.node.content) : null,
            // Aliases are the words the user actually types. Showing them and
            // letting them be edited is what makes a search match a memory the
            // user never labelled that way.
            h(
              'div',
              { className: 'nm-aliases' },
              h('div', { className: 'nm-evidence-head' }, '别名'),
              Array.isArray(detail.node?.aliases) && detail.node.aliases.length > 0
                ? h('div', { className: 'nm-tags' }, detail.node.aliases.map(function (alias, i) {
                  return h('span', { className: 'nm-tag', key: 'al-' + i }, String(alias))
                }))
                : h('div', { className: 'nm-promise-meta' }, '还没有别名'),
              h('div', { className: 'nm-alias-row' },
                h('input', {
                  placeholder: '用逗号分隔，例如：忆质,记忆图',
                  value: aliasDraft,
                  onChange: function (event) { setAliasDraft(event.target.value) },
                }),
                h('button', {
                  className: 'nm-btn nm-mini',
                  onClick: function () {
                    var id = detail.node?.id
                    if (id === undefined || id === null) return
                    var parts = aliasDraft.split(/[,，;；]/).map(function (s) { return s.trim() }).filter(function (s) { return s !== '' })
                    if (parts.length === 0) return
                    postJson('/aliases', { id: id, aliases: parts, reason: 'panel' })
                      .then(function () {
                        setAliasDraft('')
                        return fetchNode(id)
                      })
                      .then(function (data) { setDetail(data) })
                      .catch(function () {})
                  },
                }, '保存')),
            ),
            // The quote is the sentence this memory was built from. A panel
            // that only shows the conclusion asks the user to trust the
            // summary; showing the source lets them check it.
            detail.node?.evidence?.quote
              ? h(
                'div',
                { className: 'nm-evidence' },
                h('div', { className: 'nm-evidence-head' }, '出处'),
                h('div', { className: 'nm-evidence-quote' }, '「' + String(detail.node.evidence.quote) + '」'),
                detail.node.evidence.ref
                  ? h('div', { className: 'nm-evidence-ref' }, String(detail.node.evidence.ref))
                  : null,
              )
              : null,
            detail.node?.detailRef
              ? h(
                'div',
                { style: { marginTop: 8 } },
                h(
                  'button',
                  {
                    className: 'nm-btn nm-full',
                    title: '读取 ' + String(detail.node.detailRef),
                    onClick: function () {
                      var id = detail.node?.id
                      if (id === undefined || id === null) return
                      if (full !== null) {
                        setFull(null)
                        return
                      }
                      fetchDetail(id, query)
                        .then(function (data) { setFull(data) })
                        .catch(function () { setFull({ content: '（读取失败）' }) })
                    },
                  },
                  full === null
                    ? '展开全文 · ' + String(detail.node.detailLen ?? 0) + ' 字符'
                    : '收起全文',
                ),
                full === null
                  ? null
                  : h('pre', { className: 'nm-full-body' }, String(full.content ?? '')),
              )
              : null,
            Array.isArray(detail.node?.tags) && detail.node.tags.length > 0
              ? h('div', { className: 'nm-tags' }, detail.node.tags.map(function (tag) {
                return h('span', { className: 'nm-tag', key: tag }, tag)
              }))
              : null,
            Array.isArray(detail.traces) && detail.traces.length > 0
              ? h(
                'div',
                { style: { marginTop: 10 } },
                h('h4', null, '再巩固痕迹 · before → after'),
                detail.traces.slice(-4).reverse().map(function (trace) {
                  var rows = Object.keys(trace.delta ?? {}).map(function (field) {
                    var change = trace.delta[field]
                    var before = change.kind === 'number' ? change.before : String(change.before ?? '').slice(0, 40)
                    var after = change.kind === 'number' ? change.after : String(change.after ?? '').slice(0, 40)
                    return h('div', { className: 'nm-delta', key: field },
                      h('b', null, field), ' ', String(before), ' → ', String(after))
                  })
                  return h('div', { className: 'nm-trace', key: trace.id },
                    h('span', { className: 'nm-cue' },
                      String(trace.cue ?? '-') + ' · ' + String(trace.at ?? '').slice(11, 19)),
                    rows.length === 0
                      ? h('div', { className: 'nm-delta' }, '（无字段差异）')
                      : rows)
                }),
              )
              : null,
          ),
          h(
            'div',
            { className: 'nm-card' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 } },
              h('h4', { style: { margin: 0 } }, '自发思绪'),
              h('button', { className: 'nm-btn', onClick: onThink }, '想一下'),
            ),
            h('div', { className: 'nm-think' }, thoughtRows),
          ),
          h(
            'div',
            { className: 'nm-card' },
            h('h4', null, '相位'),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 5 } }, phaseChips),
          ),
          // 【忆质 · 伴生版】道德浮动跟随人格开关：关闭时不显示（要求 4、5）。
          ethics === null || flags === null || flags.persona !== true ? null : h(
            'div',
            { className: 'nm-card' },
            h('h4', null, '自我道德姿态'),
            ethicsRows,
          ),
        ),

        pure ? null : h(
          'div',
          { className: 'nm-bottom' },
          h(
            'div',
            { className: 'nm-legend' },
            [
              ['lobe', '\u76ae\u5c42\u53f6', '#C0392B'],
              ['nucleus', '\u6838\u56e2', '#E8604F'],
              ['tract', '\u767d\u8d28\u675f', '#EDE6D6'],
              ['ventricle', '\u8111\u5ba4', '#F5E9DC'],
            ].map(function (item) {
              var on = highlightKind === item[0]
              return h('button', {
                key: item[0],
                className: 'nm-legend-btn' + (on ? ' on' : ''),
                onClick: function () {
                  var next = on ? null : item[0]
                  setHighlightKind(next)
                  var renderer = rendererRef.current
                  if (renderer !== null) renderer.setHighlightKind(next)
                },
              }, h('i', { className: 'nm-dot', style: { background: item[2] } }), item[1])
            }),
          ),
          latestFeed === null ? null : h(
            'div',
            { className: 'nm-feed' },
            h('span', { className: 'role ' + (latestFeed.role ?? 'user') }, latestFeed.role ?? ''),
            h('span', null, latestFeed.text ?? ''),
          ),
          statusBar,
          h('div', null, '拖拽旋转 · 右键平移 · 滚轮缩放 · 双击聚焦 · 空格自转 · R 回正 · H 脑壳 · Tab 纯净 · Esc 收起'),
        ),
      )
    }

    // ---------------------------------------------------------------------
    // Launcher (the plugin icon seat)
    // ---------------------------------------------------------------------

    function Launcher(props) {
      var open = useOpenState()
      var label = (props && props.label) || '忆质'
      return h(
        'button',
        {
          className: 'nm-launcher',
          onClick: function () { setOpen(!open) },
          title: '忆质 · 记忆云图',
        },
        h('span', { className: 'nm-glyph', 'aria-hidden': 'true' }, '☁'),
        h('span', null, open ? '关闭忆质' : label),
      )
    }

    // ---------------------------------------------------------------------
    // apply
    // ---------------------------------------------------------------------

    return {
      name: '@local/neuro-mem-companion',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.effect(function () {
          var style = document.createElement('style')
          style.dataset.plugin = 'neuro-mem-companion'
          style.textContent = STYLE
          document.head.appendChild(style)
          return function () { style.remove() }
        })

        function mount(name, registration, component) {
          ctx.effect(function () {
            var dispose = ctx.slots.inject(name, function () {
              return ctx.slots.register(registration, component)
            })
            return function () {
              if (typeof dispose === 'function') dispose()
            }
          })
        }

        mount('shell.overlay', { name: 'shell.overlay', id: 'neuro-mem-brain', order: 40 }, BrainOverlay)
        mount(
          'sidebar.footer.action',
          { name: 'sidebar.footer.action', id: 'neuro-mem-launcher', order: 40, label: '忆质' },
          Launcher,
        )

        // The overlay stays closed on start-up: it is opened by clicking the
        // launcher in the sidebar footer, or re-opened by the user's own choice.
        setOpen(brain.open)
      },
    }
  },
})
