#!/usr/bin/env node
/**
 * Renders Dao's macOS/Desktop App Icon (1024x1024 PNG + .icns) and Web Favicon (256x256 PNG)
 * directly from Dao's 3D WebGL volumetric ink-in-water raymarching shader (InkOrb).
 *
 * Run via: packages/desktop/node_modules/.bin/electron scripts/generate-ink-icon.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron')
const { execFileSync } = require('node:child_process')
const { mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const repoRoot = resolve(__dirname, '..')
const desktopAssetsDir = join(repoRoot, 'packages/desktop/assets')
const webPublicDir = join(repoRoot, 'packages/web/public')

const HTML = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;background:transparent;overflow:hidden;">
<canvas id="gl" width="1024" height="1024"></canvas>
<canvas id="out" width="1024" height="1024"></canvas>
<canvas id="fav" width="256" height="256"></canvas>
<script>
const VERT = \`
  attribute vec2 aPos;
  void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
\`;

// High-precision (72-step, zero-jitter) variant of Dao's InkOrb 3D Volumetric Ink-in-Water shader.
const FRAG = \`
  precision highp float;
  uniform float uTime;
  uniform vec2  uResolution;
  uniform vec2  uMouse;
  uniform float uSwirl;
  uniform float uRingMorph;
  uniform float uSpread;
  uniform float uDensity;
  uniform float uWarmMix;
  uniform float uBurst;
  uniform float uDisperse;
  uniform vec3  uBgColor;
  uniform vec3  uInkDeep;
  uniform vec3  uInkMid;
  uniform vec3  uInkEdge;
  uniform vec3  uWarmColor;

  mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

  vec3 smoothCurlFlow(vec3 p, float t) {
    vec3 f1 = vec3(
      sin(p.y * 1.9 + t * 0.65) + cos(p.z * 1.6 - t * 0.48),
      sin(p.z * 1.8 - t * 0.55) + cos(p.x * 1.7 + t * 0.42),
      sin(p.x * 1.6 + t * 0.50) + cos(p.y * 1.9 - t * 0.60)
    );
    vec3 p2 = p * 1.65 + f1 * 0.42;
    vec3 f2 = vec3(
      cos(p2.y * 1.7 - t * 0.45) - sin(p2.z * 1.5 + t * 0.35),
      cos(p2.z * 1.6 + t * 0.40) - sin(p2.x * 1.8 - t * 0.48),
      cos(p2.x * 1.5 - t * 0.38) - sin(p2.y * 1.7 + t * 0.44)
    );
    return f1 * 0.32 + f2 * 0.16;
  }

  float gyroid(vec3 p) { return dot(sin(p), cos(p.yzx)); }

  vec2 sampleInk(vec3 p, float t) {
    float r = length(p);
    if (r > 1.38) return vec2(0.0);
    vec3 q = p;
    q.xz = rot(t * 0.38 + q.y * (1.2 + uSwirl * 1.15) + uBurst * 1.1) * q.xz;
    q.xy = rot(sin(t * 0.32 + q.z * 0.9) * 0.36 + uSwirl * 0.25) * q.xy;
    vec3 flow = smoothCurlFlow(q * 1.15, t);
    vec3 w = q + flow * (0.58 + 0.18 * uSwirl + 0.32 * uBurst);

    vec3 plumeP = w;
    plumeP.x -= sin(plumeP.y * 2.1 + t * 0.6) * 0.18;
    plumeP.z -= cos(plumeP.y * 1.8 - t * 0.5) * 0.16;
    float plumeDist = length(plumeP * vec3(1.12, 0.96, 1.12)) - uSpread * 0.92;

    vec3 torusP = q;
    torusP.yz = rot(0.45) * torusP.yz;
    torusP += flow * 0.24;
    float torusDist = length(vec2(length(torusP.xz) - 0.58, torusP.y)) - 0.28;

    float macroDist = mix(plumeDist, torusDist, uRingMorph);
    float envelope = smoothstep(0.30, -0.32, macroDist);

    float g1 = abs(gyroid(w * 2.75 + vec3(0.0, -t * 0.45, t * 0.22)));
    float g2 = abs(gyroid(w * 4.60 - vec3(t * 0.28, t * 0.36, -t * 0.25) + flow * 0.85));

    float veil1 = pow(smoothstep(0.54, 0.015, g1), 1.25);
    float veil2 = smoothstep(0.44, 0.015, g2) * 0.65;
    float wash  = smoothstep(0.24, -0.40, macroDist) * 0.34;

    float ink = (envelope * (veil1 * 1.35 + veil2 * 0.72) + wash) * (1.0 - smoothstep(0.94, 1.32, r));
    ink = max(0.0, ink - uDisperse * 0.28);

    float warmSheet = pow(smoothstep(0.32, 0.01, abs(gyroid(w * 2.40 - vec3(t * 0.48, 0.25, t * 0.32)) - 0.12)), 1.35);
    float warmMask = warmSheet * envelope * 1.20 * uWarmMix;
    return vec2(ink * uDensity, clamp(warmMask, 0.0, 1.0));
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy - 0.5 * uResolution.xy) / min(uResolution.x, uResolution.y);
    float t = uTime;
    vec3 ro = vec3(0.0, 0.0, 2.66);
    vec3 rd = normalize(vec3(uv, -1.85));
    mat2 camY = rot(uMouse.x * 0.60 + sin(t * 0.22) * 0.18);
    mat2 camX = rot(uMouse.y * 0.40 + cos(t * 0.19) * 0.12);
    ro.xz = camY * ro.xz; rd.xz = camY * rd.xz;
    ro.yz = camX * ro.yz; rd.yz = camX * rd.yz;

    float b = dot(ro, rd);
    float c = dot(ro, ro) - 1.38 * 1.38;
    float h = b * b - c;
    if (h < 0.0) { gl_FragColor = vec4(0.0); return; }
    h = sqrt(h);
    float tNear = max(0.0, -b - h);
    float tFar  = -b + h;

    const int STEPS = 72;
    float dt = (tFar - tNear) / float(STEPS);
    float rayT = tNear + dt * 0.5;

    vec3 acc = vec3(0.0);
    float alpha = 0.0;
    for (int i = 0; i < STEPS; i++) {
      vec3 p = ro + rd * rayT;
      vec2 sv = sampleInk(p, t);
      float d = sv.x, warm = sv.y;
      if (d > 0.004) {
        float depthFront = clamp(0.42 + p.z * 0.58, 0.0, 1.0);
        float conc = smoothstep(0.02, 0.72, d);
        vec3 col = mix(uInkEdge, uInkMid, smoothstep(0.0, 0.38, conc));
        col = mix(col, uInkDeep, smoothstep(0.32, 0.82, conc));
        col = mix(mix(uBgColor, uInkEdge, 0.35), col, 0.42 + 0.58 * depthFront);
        col = mix(col, uWarmColor, clamp(warm * 1.10, 0.0, 0.68));
        float sa = 1.0 - exp(-d * dt * 3.10);
        acc += (1.0 - alpha) * col * sa;
        alpha += (1.0 - alpha) * sa;
        if (alpha > 0.99) break;
      }
      rayT += dt;
    }
    float vig = 1.0 - smoothstep(0.42, 0.50, length(uv));
    gl_FragColor = vec4(acc * vig, alpha * vig);
  }
\`;

function drawSquircle(ctx, x, y, size, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, r);
  ctx.closePath();
}

function renderIcon() {
  const glCanvas = document.getElementById('gl');
  const gl = glCanvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: true });
  if (!gl) throw new Error('WebGL unavailable');

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  gl.viewport(0, 0, 1024, 1024);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  gl.uniform1f(gl.getUniformLocation(prog, 'uTime'), 2.1);
  gl.uniform2f(gl.getUniformLocation(prog, 'uResolution'), 1024, 1024);
  gl.uniform2f(gl.getUniformLocation(prog, 'uMouse'), 0.20, -0.10);
  gl.uniform1f(gl.getUniformLocation(prog, 'uSwirl'), 1.15);
  gl.uniform1f(gl.getUniformLocation(prog, 'uRingMorph'), 0.65);
  gl.uniform1f(gl.getUniformLocation(prog, 'uSpread'), 0.78);
  gl.uniform1f(gl.getUniformLocation(prog, 'uDensity'), 2.15);
  gl.uniform1f(gl.getUniformLocation(prog, 'uWarmMix'), 0.0);
  gl.uniform1f(gl.getUniformLocation(prog, 'uBurst'), 0.0);
  gl.uniform1f(gl.getUniformLocation(prog, 'uDisperse'), 0.0);
  gl.uniform3f(gl.getUniformLocation(prog, 'uBgColor'), 0.980, 0.968, 0.941);
  gl.uniform3f(gl.getUniformLocation(prog, 'uInkDeep'), 0.030, 0.080, 0.070);
  gl.uniform3f(gl.getUniformLocation(prog, 'uInkMid'), 0.150, 0.370, 0.310);
  gl.uniform3f(gl.getUniformLocation(prog, 'uInkEdge'), 0.560, 0.740, 0.680);
  gl.uniform3f(gl.getUniformLocation(prog, 'uWarmColor'), 0.860, 0.380, 0.200);

  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.finish();

  // 1) macOS App Icon (1024x1024 with standard macOS squircle safe padding: 824x824 tile)
  const out = document.getElementById('out');
  const ctx = out.getContext('2d');
  ctx.clearRect(0, 0, 1024, 1024);

  const pad = 100;
  const tile = 1024 - pad * 2;
  const radius = 186;

  // Soft elevation shadow matching macOS icon grid
  ctx.save();
  ctx.shadowColor = 'rgba(20, 34, 29, 0.24)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 18;
  drawSquircle(ctx, pad, pad, tile, radius);
  ctx.fillStyle = '#faf7f0';
  ctx.fill();
  ctx.restore();

  // Clipped tile interior: warm rice-paper gradient + subtle water halo + WebGL ink plume
  ctx.save();
  drawSquircle(ctx, pad, pad, tile, radius);
  ctx.clip();

  const bgGrad = ctx.createLinearGradient(pad, pad, pad + tile, pad + tile);
  bgGrad.addColorStop(0, '#fffdf7');
  bgGrad.addColorStop(0.55, '#faf6ec');
  bgGrad.addColorStop(1, '#eee6d6');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(pad, pad, tile, tile);

  // Subtle jade-water diffusion halo behind the 3D ink plume
  const halo = ctx.createRadialGradient(512, 512, 40, 512, 512, 370);
  halo.addColorStop(0, 'rgba(63, 122, 99, 0.14)');
  halo.addColorStop(0.55, 'rgba(130, 175, 158, 0.06)');
  halo.addColorStop(1, 'rgba(250, 247, 240, 0)');
  ctx.fillStyle = halo;
  ctx.fillRect(pad, pad, tile, tile);

  // Composite the WebGL 3D ink plume centered inside the squircle with generous Xuan-paper breathing margin
  ctx.drawImage(glCanvas, 152, 152, 720, 720);

  // Subtle top specular sheen & border stroke
  const topHighlight = ctx.createLinearGradient(0, pad, 0, pad + 200);
  topHighlight.addColorStop(0, 'rgba(255, 255, 255, 0.45)');
  topHighlight.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = topHighlight;
  ctx.fillRect(pad, pad, tile, 200);
  ctx.restore();

  // Crisp 1.5px inner rim
  ctx.save();
  drawSquircle(ctx, pad + 1, pad + 1, tile - 2, radius - 1);
  ctx.strokeStyle = 'rgba(34, 48, 43, 0.09)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  // 2) Full-bleed Web favicon (256x256, minimal margin so small 16px/32px tabs stay bold)
  const fav = document.getElementById('fav');
  const fctx = fav.getContext('2d');
  fctx.clearRect(0, 0, 256, 256);
  fctx.save();
  drawSquircle(fctx, 8, 8, 240, 56);
  fctx.clip();
  const fGrad = fctx.createLinearGradient(0, 0, 256, 256);
  fGrad.addColorStop(0, '#fffdf7');
  fGrad.addColorStop(1, '#efe7d7');
  fctx.fillStyle = fGrad;
  fctx.fillRect(0, 0, 256, 256);
  fctx.drawImage(glCanvas, 10, 10, 236, 236);
  fctx.restore();
  fctx.save();
  drawSquircle(fctx, 9, 9, 238, 55);
  fctx.strokeStyle = 'rgba(34, 48, 43, 0.12)';
  fctx.lineWidth = 2;
  fctx.stroke();
  fctx.restore();

  return {
    iconPng: out.toDataURL('image/png'),
    faviconPng: fav.toDataURL('image/png'),
  };
}

window.__renderDaoIcon = renderIcon;
</script>
</body>
</html>`

function buildIcnsMac(pngPath, icnsPath) {
  const iconsetDir = join(tmpdir(), `dao-icon-${Date.now()}.iconset`)
  mkdirSync(iconsetDir, { recursive: true })
  try {
    const specs = [
      ['icon_16x16.png', 16],
      ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32],
      ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128],
      ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256],
      ['icon_256x256@2x.png', 512],
      ['icon_512x512.png', 512],
      ['icon_512x512@2x.png', 1024],
    ]
    for (const [name, size] of specs) {
      execFileSync('sips', ['-z', String(size), String(size), pngPath, '--out', join(iconsetDir, name)], { stdio: 'ignore' })
    }
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], { stdio: 'inherit' })
  } finally {
    rmSync(iconsetDir, { recursive: true, force: true })
  }
}

app.dock?.hide()
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      offscreen: false,
    },
  })
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML))
    const result = await win.webContents.executeJavaScript('window.__renderDaoIcon()')
    mkdirSync(desktopAssetsDir, { recursive: true })
    mkdirSync(webPublicDir, { recursive: true })

    const iconPngPath = join(desktopAssetsDir, 'icon.png')
    const favPngPath = join(webPublicDir, 'favicon.png')
    writeFileSync(iconPngPath, Buffer.from(result.iconPng.replace(/^data:image\/png;base64,/, ''), 'base64'))
    writeFileSync(favPngPath, Buffer.from(result.faviconPng.replace(/^data:image\/png;base64,/, ''), 'base64'))

    if (process.platform === 'darwin') {
      buildIcnsMac(iconPngPath, join(desktopAssetsDir, 'icon.icns'))
    }
    console.log('Generated icons:', iconPngPath, favPngPath)
    app.exit(0)
  } catch (err) {
    console.error('Failed to render WebGL icon:', err)
    app.exit(1)
  }
})
