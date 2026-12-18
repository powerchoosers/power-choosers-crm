'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { sampleLoad } from './loadProfile'

const COLS = 200
const ROWS = 96
const WIDTH = 9
const DEPTH = 7
const HEIGHT = 2.5

/** A soft band of light sweeps across the surface, then the cycle starts again. */
const SURFACE_VERTEX = /* glsl */ `
  attribute float aBase;
  varying vec2 vUv;
  varying vec3 vView;
  varying float vHeight;
  varying float vScan;
  uniform float uTime;
  uniform float uRise;
  uniform vec2 uPointer;
  uniform float uHover;

  float cyclePos() {
    float t = mod(uTime, 13.0) / 13.0;
    return mix(-0.2, 1.25, smoothstep(0.04, 0.5, t));
  }
  float cycleFade() {
    float t = mod(uTime, 13.0) / 13.0;
    return 1.0 - smoothstep(0.9, 1.0, t);
  }

  void main() {
    vUv = uv;
    // The surface rises from flat on load, left to right.
    float rise = smoothstep(0.0, 1.0, clamp(uRise * 1.5 - uv.x * 0.5, 0.0, 1.0));
    float breathe = 1.0 + 0.035 * sin(uTime * 0.55 + uv.y * 7.0 + uv.x * 3.0);

    // Hover: the surface swells softly toward the cursor, like water pulled by a magnet,
    // with a faint ripple fading outward. No cursor over the hero, no effect.
    float d = distance(position.xz, uPointer);
    float swell = exp(-d * d / 1.6) * uHover;
    float ripple = sin(d * 3.2 - uTime * 2.2) * exp(-d * 0.9) * uHover * 0.035;
    float h = aBase * breathe * rise + (swell * 0.16 + ripple) * rise;

    vHeight = h;
    vScan = exp(-pow((uv.x - cyclePos()) * 7.0, 2.0)) * cycleFade() * uRise;

    vec4 mv = modelViewMatrix * vec4(position.x, h * ${HEIGHT.toFixed(1)}, position.z, 1.0);
    vView = mv.xyz;
    gl_Position = projectionMatrix * mv;
  }
`

const SURFACE_FRAGMENT = /* glsl */ `
  uniform float uZoom;
  varying vec2 vUv;
  varying vec3 vView;
  varying float vHeight;
  varying float vScan;

  void main() {
    // Flat-shaded lighting from screen-space derivatives: no normals to upload or update.
    vec3 normal = normalize(cross(dFdx(vView), dFdy(vView)));
    float light = clamp(dot(normal, normalize(vec3(-0.45, 0.75, 0.5))), 0.0, 1.0);

    vec3 low = vec3(0.02, 0.03, 0.09);
    vec3 mid = vec3(0.0, 0.184, 0.655);
    vec3 high = vec3(0.36, 0.49, 1.0);
    float level = clamp(vHeight / 1.25, 0.0, 1.0);
    vec3 color = mix(low, mid, smoothstep(0.08, 0.62, level));
    color = mix(color, high, smoothstep(0.6, 1.0, level));
    color *= 0.3 + 0.95 * light;

    // One fine line per week across the surface.
    float rowCoord = vUv.y * 52.0;
    float rowLine = 1.0 - smoothstep(0.0, 1.3, abs(fract(rowCoord - 0.5) - 0.5) / fwidth(rowCoord));
    color += high * rowLine * (0.3 + 0.5 * level);

    color += vec3(0.45, 0.58, 1.0) * vScan * (0.1 + 0.3 * level);

    float edge = smoothstep(0.0, 0.16, vUv.x) * smoothstep(1.0, 0.86, vUv.x)
               * smoothstep(0.0, 0.14, vUv.y) * smoothstep(1.0, 0.8, vUv.y);
    float fog = smoothstep(17.5 * uZoom, 8.5 * uZoom, -vView.z);
    gl_FragColor = vec4(color, edge * fog);
  }
`

function easeOutCubic(x: number) {
  return 1 - (1 - x) ** 3
}

function Surface() {
  const group = useRef<THREE.Group>(null)
  const pointer = useRef({ x: 0, y: 0, clientX: 0, clientY: 0 })
  const startedAt = useRef<number | null>(null)
  const raycaster = useMemo(() => new THREE.Raycaster(), [])
  const ground = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), [])
  const hit = useMemo(() => new THREE.Vector3(), [])
  const ndc = useMemo(() => new THREE.Vector2(), [])
  // Where the cursor lands on the surface, eased so the swell trails it like water.
  const follow = useRef({ x: 0, z: 0, hover: 0 })

  const { geometry, material } = useMemo(() => {
    const count = COLS * ROWS
    const positions = new Float32Array(count * 3)
    const uvs = new Float32Array(count * 2)
    const bases = new Float32Array(count)

    let i = 0
    for (let r = 0; r < ROWS; r++) {
      const day = r / (ROWS - 1)
      for (let c = 0; c < COLS; c++) {
        const u = c / (COLS - 1)
        const sample = sampleLoad(u * 24, day)
        positions[i * 3] = (u - 0.5) * WIDTH
        positions[i * 3 + 2] = (day - 0.5) * DEPTH
        uvs[i * 2] = u
        uvs[i * 2 + 1] = day
        bases[i] = sample.base
        i++
      }
    }

    // Rows are indexed far-to-near so the fading edges blend in the right order.
    const indices: number[] = []
    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        const a = r * COLS + c
        const b = a + 1
        const d = a + COLS
        const e = d + 1
        indices.push(a, d, b, b, d, e)
      }
    }

    const surface = new THREE.BufferGeometry()
    surface.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    surface.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    surface.setAttribute('aBase', new THREE.BufferAttribute(bases, 1))
    surface.setIndex(indices)

    return {
      geometry: surface,
      material: new THREE.ShaderMaterial({
        vertexShader: SURFACE_VERTEX,
        fragmentShader: SURFACE_FRAGMENT,
        uniforms: {
          uTime: { value: 0 },
          uRise: { value: 0 },
          uZoom: { value: 1 },
          uPointer: { value: new THREE.Vector2(0, 0) },
          uHover: { value: 0 },
        },
        transparent: true,
        side: THREE.DoubleSide,
      }),
    }
  }, [])

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      pointer.current.x = (e.clientX / window.innerWidth) * 2 - 1
      pointer.current.y = (e.clientY / window.innerHeight) * 2 - 1
      pointer.current.clientX = e.clientX
      pointer.current.clientY = e.clientY
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onMove)
      geometry.dispose()
      material.dispose()
    }
  }, [geometry, material])

  useFrame((state, delta) => {
    // Count from the first drawn frame so shader compile time does not eat the intro.
    if (startedAt.current === null) startedAt.current = state.clock.elapsedTime
    const time = state.clock.elapsedTime - startedAt.current
    const rise = easeOutCubic(Math.min(time / 2.2, 1))
    material.uniforms.uTime.value = time
    material.uniforms.uRise.value = rise

    // The surface leans gently toward the cursor and lifts away as the page scrolls.
    const ease = 1 - Math.exp(-delta * 3)
    if (group.current) {
      const targetY = -0.3 + pointer.current.x * 0.09 + Math.sin(time * 0.1) * 0.03
      const targetX = pointer.current.y * 0.035
      group.current.rotation.y += (targetY - group.current.rotation.y) * ease
      group.current.rotation.x += (targetX - group.current.rotation.x) * ease
    }
    // On tall, narrow canvases (phones) pull the camera back so the whole surface still fits.
    const aspect = state.size.width / Math.max(state.size.height, 1)
    const zoom = Math.max(1, 1.3 / aspect)
    material.uniforms.uZoom.value = zoom

    const scroll = Math.min(window.scrollY / Math.max(window.innerHeight, 1), 1)
    state.camera.position.y += ((3.3 + scroll * 1.6) * zoom - state.camera.position.y) * ease
    state.camera.position.z = 10.4 * zoom
    state.camera.lookAt(0, 1.25, 0)

    // Find where the cursor lands on the surface, in the surface's own coordinates.
    if (group.current) {
      const rect = state.gl.domElement.getBoundingClientRect()
      const px = pointer.current.clientX - rect.left
      const py = pointer.current.clientY - rect.top
      const over = px >= 0 && py >= 0 && px <= rect.width && py <= rect.height
      let target = 0
      if (over && rect.width > 0 && rect.height > 0) {
        ndc.set((px / rect.width) * 2 - 1, -(py / rect.height) * 2 + 1)
        raycaster.setFromCamera(ndc, state.camera)
        group.current.updateMatrixWorld()
        const local = new THREE.Plane().copy(ground).applyMatrix4(group.current.matrixWorld)
        if (raycaster.ray.intersectPlane(local, hit)) {
          group.current.worldToLocal(hit)
          if (Math.abs(hit.x) < WIDTH / 2 + 1 && Math.abs(hit.z) < DEPTH / 2 + 1) {
            const slow = 1 - Math.exp(-delta * 5)
            follow.current.x += (hit.x - follow.current.x) * slow
            follow.current.z += (hit.z - follow.current.z) * slow
            target = 1
          }
        }
      }
      follow.current.hover += (target - follow.current.hover) * (1 - Math.exp(-delta * 3))
      material.uniforms.uPointer.value.set(follow.current.x, follow.current.z)
      material.uniforms.uHover.value = follow.current.hover
    }
  })

  return (
    <group ref={group} rotation={[0, -0.3, 0]}>
      <mesh geometry={geometry} material={material} />
    </group>
  )
}

export default function LoadSurfaceScene({ onReady }: { onReady: () => void }) {
  const wrapper = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(true)

  // Stop rendering once the hero is scrolled away.
  useEffect(() => {
    const el = wrapper.current
    if (!el) return
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), {
      threshold: 0,
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <div ref={wrapper} className="absolute inset-0">
      <Canvas
        frameloop={inView ? 'always' : 'never'}
        dpr={[1, 2]}
        gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
        camera={{ fov: 34, position: [0, 3.3, 10.4], near: 0.1, far: 80 }}
        onCreated={({ camera }) => {
          camera.lookAt(0, 1.25, 0)
          onReady()
        }}
      >
        <Surface />
      </Canvas>
    </div>
  )
}
