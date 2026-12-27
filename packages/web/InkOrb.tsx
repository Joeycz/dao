import { memo, useEffect, useRef, useState } from 'react'

export type InkMood = 'idle' | 'working' | 'waiting' | 'done' | 'error'

interface MoodParams {
  flowSpeed: number
  swirl: number
  ringMorph: number
  spread: number
  density: number
  warmMix: number
  disperse: number
}

const MOOD_PARAMS: Record<InkMood, MoodParams> = {
  idle: { flowSpeed: 0.46, swirl: 0.42, ringMorph: 0.0, spread: 0.66, density: 0.95, warmMix: 0.0, disperse: 0.06 },
  working: { flowSpeed: 1.42, swirl: 1.65, ringMorph: 1.0, spread: 0.72, density: 1.22, warmMix: 0.0, disperse: 0.0 },
  waiting: { flowSpeed: 0.78, swirl: 0.85, ringMorph: 0.25, spread: 0.64, density: 1.15, warmMix: 1.0, disperse: 0.02 },
  done: { flowSpeed: 0.62, swirl: 0.55, ringMorph: 0.12, spread: 0.86, density: 0.86, warmMix: 0.14, disperse: 0.08 },
  error: { flowSpeed: 0.15, swirl: 0.15, ringMorph: 0.0, spread: 0.68, density: 0.52, warmMix: 0.12, disperse: 0.46 },
}

const LIGHT_PALETTE = {
  dark: 0,
  bg: [0.980, 0.968, 0.941] as const,
  deep: [0.09, 0.17, 0.15] as const,
  mid: [0.24, 0.45, 0.39] as const,
  edge: [0.68, 0.80, 0.75] as const,
  warm: [0.90, 0.43, 0.23] as const,
}

const DARK_PALETTE = {
  dark: 1,
  bg: [0.080, 0.100, 0.095] as const,
  deep: [0.24, 0.48, 0.41] as const,
  mid: [0.48, 0.76, 0.66] as const,
  edge: [0.84, 0.93, 0.89] as const,
  warm: [0.98, 0.56, 0.34] as const,
}

const VERT_SRC = `
  attribute vec2 aPos;
  void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`

// Route A: 3D Volumetric Raymarching + Smooth Curl Flow + Folded Gyroid Ink Veils ("墨分五色")
const FRAG_SRC = `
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
  uniform float uDarkMode;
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
    plumeP.x -= sin(plumeP.y * 2.1 + t * 0.6) * 0.22;
    plumeP.z -= cos(plumeP.y * 1.8 - t * 0.5) * 0.18;
    float plumeDist = length(plumeP * vec3(1.18, 0.92, 1.18)) - (uSpread * 0.88 + uBurst * 0.18);

    vec3 torusP = q;
    torusP.yz = rot(0.55) * torusP.yz;
    torusP += flow * 0.28;
    float torusDist = length(vec2(length(torusP.xz) - (0.56 + 0.08 * sin(t * 1.4)), torusP.y)) - 0.26;

    float macroDist = mix(plumeDist, torusDist, uRingMorph);
    float envelope = smoothstep(0.32, -0.34, macroDist);

    float g1 = abs(gyroid(w * 2.55 + vec3(0.0, -t * 0.45, t * 0.22)));
    float g2 = abs(gyroid(w * 4.25 - vec3(t * 0.28, t * 0.36, -t * 0.25) + flow * 0.8));

    float veil1 = pow(smoothstep(0.52, 0.02, g1), 1.35);
    float veil2 = smoothstep(0.40, 0.02, g2) * 0.52;
    float wash  = smoothstep(0.22, -0.42, macroDist) * 0.24;

    float ink = envelope * (veil1 * 1.15 + veil2 * 0.58) + wash * (1.0 - uDisperse * 0.85);
    ink *= (1.0 - smoothstep(0.90, 1.30, r));
    ink = max(0.0, ink - uDisperse * 0.28);

    float waveWarp = dot(flow, vec3(0.18, 0.14, 0.16));
    float waveR = uWarmMix > 0.3 ? (0.42 + mod(t * 0.32, 0.66)) : (0.42 + (1.0 - uBurst) * 0.70);
    float waveStrength = uWarmMix > 0.3 ? uWarmMix * (1.0 - smoothstep(0.62, 1.08, waveR)) * 0.50 : uBurst * 0.62;
    float waveShell = exp(-pow(((r + waveWarp) - waveR) * 12.0, 2.0)) * smoothstep(0.65, 0.05, abs(p.z * 0.75 + flow.z * 0.35)) * waveStrength;
    ink = clamp(ink + waveShell * (0.40 + 0.60 * veil1), 0.0, 1.35);

    float warmSheet = pow(smoothstep(0.36, 0.02, abs(gyroid(w * 2.35 - vec3(t * 0.48, 0.25, t * 0.32)) - 0.14)), 1.25);
    float warmMask = (warmSheet * envelope * 1.35 + waveShell * 1.15) * uWarmMix;
    return vec2(ink * uDensity, clamp(warmMask, 0.0, 1.0));
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy - 0.5 * uResolution.xy) / min(uResolution.x, uResolution.y);
    float t = uTime;
    vec3 ro = vec3(0.0, 0.0, 2.95);
    vec3 rd = normalize(vec3(uv, -1.85));
    mat2 camY = rot(uMouse.x * 0.52 + sin(t * 0.22) * 0.18);
    mat2 camX = rot(uMouse.y * 0.36 + cos(t * 0.19) * 0.12);
    ro.xz = camY * ro.xz; rd.xz = camY * rd.xz;
    ro.yz = camX * ro.yz; rd.yz = camX * rd.yz;

    float b = dot(ro, rd);
    float c = dot(ro, ro) - 1.38 * 1.38;
    float h = b * b - c;
    if (h < 0.0) { gl_FragColor = vec4(0.0); return; }
    h = sqrt(h);
    float tNear = max(0.0, -b - h);
    float tFar  = -b + h;

    const int STEPS = 34;
    float dt = (tFar - tNear) / float(STEPS);
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float rayT = tNear + dt * jitter;

    vec3 acc = vec3(0.0);
    float alpha = 0.0;
    for (int i = 0; i < STEPS; i++) {
      vec3 p = ro + rd * rayT;
      vec2 sv = sampleInk(p, t);
      float d = sv.x, warm = sv.y;
      if (d > 0.008) {
        float depthFront = clamp(0.45 + p.z * 0.55, 0.0, 1.0);
        float conc = smoothstep(0.03, 0.78, d);
        vec3 col = mix(uInkEdge, uInkMid, smoothstep(0.0, 0.42, conc));
        col = mix(col, uInkDeep, smoothstep(0.38, 0.88, conc));
        col = mix(mix(uBgColor, uInkEdge, 0.42), col, 0.36 + 0.64 * depthFront);
        col = mix(col, uWarmColor, clamp(warm * 1.45, 0.0, 0.94));
        if (uDarkMode > 0.5) col += (1.0 - conc) * depthFront * vec3(0.08, 0.14, 0.12);
        float sa = 1.0 - exp(-d * dt * 2.55);
        acc += (1.0 - alpha) * col * sa;
        alpha += (1.0 - alpha) * sa;
        if (alpha > 0.96) break;
      }
      rayT += dt;
    }
    float vig = 1.0 - smoothstep(0.40, 0.50, length(uv));
    gl_FragColor = vec4(acc * vig, alpha * vig);
  }
`

interface Subscriber {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  onFallback: () => void
}

/**
 * Global single-WebGL-context 3D ink renderer shared across all live <InkOrb /> instances.
 * Prevents hitting Chromium/Electron's 8-16 WebGL context cap, pauses automatically when the
 * tab/window is hidden, and throttles idle animation to ~24fps for low battery footprint.
 */
class SharedInkEngine {
  private offscreen: HTMLCanvasElement | null = null
  private gl: WebGLRenderingContext | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private subscribers = new Set<Subscriber>()
  private rafId: number | null = null
  private failed = false
  private mood: InkMood = 'idle'
  private cur = { ...MOOD_PARAMS.idle, burst: 0, mx: 0, my: 0, tmx: 0, tmy: 0 }
  private simTime = 2.4
  private lastTs = 0
  private lastDrawTs = 0
  private darkMode = false
  private visibilityBound = false

  isSupported(): boolean {
    if (this.failed) return false
    if (typeof window === 'undefined' || typeof document === 'undefined') return false
    try {
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false
    } catch { /* ignore */ }
    return this.ensureContext()
  }

  private ensureContext(): boolean {
    if (this.gl) return true
    if (this.failed) return false
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 280
      canvas.height = 280
      const gl = canvas.getContext('webgl', {
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        powerPreference: 'low-power',
      })
      if (!gl) {
        this.failed = true
        return false
      }
      const compile = (type: number, src: string) => {
        const sh = gl.createShader(type)
        if (!sh) throw new Error('createShader failed')
        gl.shaderSource(sh, src)
        gl.compileShader(sh)
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(sh) || 'shader compile failed')
        }
        return sh
      }
      const prog = gl.createProgram()
      if (!prog) throw new Error('createProgram failed')
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC))
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC))
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog) || 'program link failed')
      }
      gl.useProgram(prog)
      const buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
      const loc = gl.getAttribLocation(prog, 'aPos')
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

      const names = [
        'uTime', 'uResolution', 'uMouse', 'uSwirl', 'uRingMorph', 'uSpread',
        'uDensity', 'uWarmMix', 'uBurst', 'uDisperse', 'uDarkMode',
        'uBgColor', 'uInkDeep', 'uInkMid', 'uInkEdge', 'uWarmColor',
      ]
      for (const n of names) {
        this.uniforms[n] = gl.getUniformLocation(prog, n)
      }

      canvas.addEventListener('webglcontextlost', e => {
        e.preventDefault()
        this.failed = true
        this.gl = null
        this.stopLoop()
        for (const sub of this.subscribers) sub.onFallback()
      })

      this.offscreen = canvas
      this.gl = gl
      this.bindSystemListeners()
      return true
    } catch {
      this.failed = true
      return false
    }
  }

  private bindSystemListeners() {
    if (this.visibilityBound || typeof window === 'undefined') return
    this.visibilityBound = true
    try {
      const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
      if (mq) {
        this.darkMode = mq.matches
        mq.addEventListener?.('change', e => { this.darkMode = e.matches })
      }
    } catch { /* ignore */ }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stopLoop()
      } else if (this.subscribers.size > 0 && !this.failed) {
        this.lastTs = performance.now()
        this.startLoop()
      }
    })
  }

  setMood(next: InkMood) {
    if (this.mood !== next) {
      if (next === 'done') this.cur.burst = Math.min(1.15, this.cur.burst + 0.95)
      else if (next === 'waiting') this.cur.burst = Math.min(1.0, this.cur.burst + 0.45)
      this.mood = next
    }
  }

  setPointer(nx: number, ny: number) {
    this.cur.tmx = Math.max(-1, Math.min(1, nx))
    this.cur.tmy = Math.max(-1, Math.min(1, ny))
  }

  triggerBurst(amount = 0.85) {
    this.cur.burst = Math.min(1.2, this.cur.burst + amount)
  }

  subscribe(sub: Subscriber): () => void {
    this.subscribers.add(sub)
    if (this.subscribers.size === 1 && !document.hidden) {
      this.lastTs = performance.now()
      this.startLoop()
    }
    return () => {
      this.subscribers.delete(sub)
      if (this.subscribers.size === 0) this.stopLoop()
    }
  }

  private startLoop() {
    if (this.rafId !== null || this.failed || !this.gl) return
    const tick = (now: number) => {
      if (this.subscribers.size === 0 || this.failed || !this.gl || !this.offscreen) {
        this.rafId = null
        return
      }
      this.rafId = requestAnimationFrame(tick)
      if (document.hidden) {
        this.lastTs = now
        return
      }

      // Adaptive frame pacing: calm ~24fps when idle/error, crisp 60fps during active work/interaction.
      const pointerActive = Math.abs(this.cur.tmx) > 0.02 || Math.abs(this.cur.tmy) > 0.02
      const highEnergy = this.mood === 'working' || this.mood === 'waiting' || this.cur.burst > 0.04 || pointerActive
      const minInterval = highEnergy ? 15 : 40
      if (now - this.lastDrawTs < minInterval) return
      this.lastDrawTs = now

      const dt = Math.min(0.05, Math.max(0.008, (now - (this.lastTs || now)) / 1000))
      this.lastTs = now

      const target = MOOD_PARAMS[this.mood]
      const k = 1 - Math.exp(-dt * 3.2)
      this.cur.flowSpeed += (target.flowSpeed - this.cur.flowSpeed) * k
      this.cur.swirl += (target.swirl - this.cur.swirl) * k
      this.cur.ringMorph += (target.ringMorph - this.cur.ringMorph) * k
      this.cur.spread += (target.spread - this.cur.spread) * k
      this.cur.density += (target.density - this.cur.density) * k
      this.cur.warmMix += (target.warmMix - this.cur.warmMix) * k
      this.cur.disperse += (target.disperse - this.cur.disperse) * k
      this.cur.mx += (this.cur.tmx - this.cur.mx) * (1 - Math.exp(-dt * 4.5))
      this.cur.my += (this.cur.tmy - this.cur.my) * (1 - Math.exp(-dt * 4.5))
      this.cur.burst *= Math.exp(-dt * 1.45)
      this.simTime += dt * this.cur.flowSpeed

      const gl = this.gl
      const U = this.uniforms
      const pal = this.darkMode ? DARK_PALETTE : LIGHT_PALETTE

      gl.viewport(0, 0, this.offscreen.width, this.offscreen.height)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.uniform1f(U.uTime!, this.simTime)
      gl.uniform2f(U.uResolution!, this.offscreen.width, this.offscreen.height)
      gl.uniform2f(U.uMouse!, this.cur.mx, this.cur.my)
      gl.uniform1f(U.uSwirl!, this.cur.swirl)
      gl.uniform1f(U.uRingMorph!, this.cur.ringMorph)
      gl.uniform1f(U.uSpread!, this.cur.spread)
      gl.uniform1f(U.uDensity!, this.cur.density)
      gl.uniform1f(U.uWarmMix!, this.cur.warmMix)
      gl.uniform1f(U.uBurst!, this.cur.burst)
      gl.uniform1f(U.uDisperse!, this.cur.disperse)
      gl.uniform1f(U.uDarkMode!, pal.dark)
      gl.uniform3fv(U.uBgColor!, pal.bg)
      gl.uniform3fv(U.uInkDeep!, pal.deep)
      gl.uniform3fv(U.uInkMid!, pal.mid)
      gl.uniform3fv(U.uInkEdge!, pal.edge)
      gl.uniform3fv(U.uWarmColor!, pal.warm)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      for (const sub of this.subscribers) {
        const w = sub.canvas.width
        const h = sub.canvas.height
        sub.ctx.clearRect(0, 0, w, h)
        sub.ctx.drawImage(this.offscreen, 0, 0, w, h)
      }
    }
    this.rafId = requestAnimationFrame(tick)
  }

  private stopLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
  }
}

const sharedEngine = new SharedInkEngine()

export function deriveInkMood(opts: {
  online: boolean
  activeStatus?: string | null
  hasPendingAction?: boolean
  lastCompletedAt?: number | null
}): InkMood {
  if (!opts.online) return 'error'
  if (opts.hasPendingAction || opts.activeStatus === 'waiting') return 'waiting'
  if (opts.activeStatus === 'running' || opts.activeStatus === 'queued') return 'working'
  if (opts.lastCompletedAt && Date.now() - opts.lastCompletedAt < 4500) return 'done'
  return 'idle'
}

export function InkStaticMark({ size = 24, mood = 'idle', className = '' }: {
  size?: number
  mood?: InkMood
  className?: string
}) {
  const warmOpacity = mood === 'waiting' ? 0.85 : mood === 'done' ? 0.42 : 0.0
  const baseOpacity = mood === 'error' ? 0.5 : 1.0
  return <svg
    className={`ink-static ${className}`.trim()}
    width={size}
    height={size}
    viewBox="0 0 64 64"
    aria-hidden="true"
  >
    <defs>
      <radialGradient id="daoInkWash" cx="42%" cy="38%" r="58%">
        <stop offset="0%" stopColor="#1b342d" stopOpacity="0.92" />
        <stop offset="52%" stopColor="#3f7a63" stopOpacity="0.64" />
        <stop offset="86%" stopColor="#9bc1b2" stopOpacity="0.22" />
        <stop offset="100%" stopColor="#9bc1b2" stopOpacity="0" />
      </radialGradient>
      <radialGradient id="daoInkWarm" cx="62%" cy="56%" r="48%">
        <stop offset="0%" stopColor="#e6733c" stopOpacity="0.82" />
        <stop offset="68%" stopColor="#f09a68" stopOpacity="0.24" />
        <stop offset="100%" stopColor="#f09a68" stopOpacity="0" />
      </radialGradient>
    </defs>
    <g opacity={baseOpacity}>
      <path
        d="M34 10C46 11 53 20 51 32C49 44 41 54 28 53C16 52 10 42 13 30C15 20 23 9 34 10Z"
        fill="url(#daoInkWash)"
      />
      <path
        d="M22 25C29 17 42 19 45 29C48 38 39 46 30 44C21 42 16 33 22 25Z"
        fill="#24473c"
        opacity="0.34"
      />
      {warmOpacity > 0 && (
        <ellipse cx="38" cy="36" rx="18" ry="15" fill="url(#daoInkWarm)" opacity={warmOpacity} />
      )}
    </g>
  </svg>
}

export const InkOrb = memo(function InkOrb({
  mood = 'idle',
  size = 32,
  live = true,
  interactive = false,
  className = '',
  title,
}: {
  mood?: InkMood
  size?: number
  live?: boolean
  interactive?: boolean
  className?: string
  title?: string
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [useStatic, setUseStatic] = useState(() => !live || !sharedEngine.isSupported())

  useEffect(() => {
    if (live && !useStatic) {
      sharedEngine.setMood(mood)
    }
  }, [live, useStatic, mood])

  useEffect(() => {
    if (!live || useStatic) return
    const canvas = canvasRef.current
    if (!canvas) return
    if (!sharedEngine.isSupported()) {
      setUseStatic(true)
      return
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      setUseStatic(true)
      return
    }
    sharedEngine.setMood(mood)
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const px = Math.max(48, Math.round(size * dpr))
    canvas.width = px
    canvas.height = px
    return sharedEngine.subscribe({
      canvas,
      ctx,
      onFallback: () => setUseStatic(true),
    })
  }, [live, useStatic, size])

  if (useStatic || !live) {
    return <span
      className={`ink-orb ink-orb-static ${className}`.trim()}
      data-mood={mood}
      style={{ width: size, height: size }}
      title={title}
    >
      <InkStaticMark size={size} mood={mood} />
    </span>
  }

  return <span
    className={`ink-orb ${interactive ? 'interactive' : ''} ${className}`.trim()}
    data-mood={mood}
    style={{ width: size, height: size }}
    title={title}
    onPointerMove={interactive ? e => {
      const r = e.currentTarget.getBoundingClientRect()
      sharedEngine.setPointer(
        ((e.clientX - r.left) / r.width - 0.5) * 2,
        -((e.clientY - r.top) / r.height - 0.5) * 2,
      )
    } : undefined}
    onPointerLeave={interactive ? () => sharedEngine.setPointer(0, 0) : undefined}
    onClick={interactive ? () => sharedEngine.triggerBurst(0.85) : undefined}
  >
    <canvas ref={canvasRef} style={{ width: size, height: size }} aria-hidden="true" />
  </span>
})
