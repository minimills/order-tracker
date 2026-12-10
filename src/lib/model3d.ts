/**
 * 3D files in the browser (loaded on demand by components/files/ModelViewer):
 * STL, OBJ, GLB and GLTF (one self-contained file) with three.js, and STEP
 * converted to a mesh in the browser with occt-import-js (the OpenCascade
 * converter compiled to WebAssembly, about 7 MB, fetched only when a STEP
 * file is previewed). Rotate, zoom and pan with the mouse or fingers.
 */
import * as THREE from 'three'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { ModelFormat } from './buildChecklists'

const PART_COLOUR = 0x8a9bb0

/** The shape returned by occt-import-js ReadStepFile. */
export type StepResult = {
  success: boolean
  meshes: {
    name?: string
    color?: [number, number, number]
    attributes: { position: { array: ArrayLike<number> }; normal?: { array: ArrayLike<number> } }
    index: { array: ArrayLike<number> }
  }[]
}

/** occt-import-js result → one group of meshes (also used by the test script). */
export function stepToGroup(result: StepResult): THREE.Group {
  if (!result.success) throw new Error('This STEP file could not be read. Download it and open it in your CAD program.')
  const group = new THREE.Group()
  for (const m of result.meshes) {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(Array.from(m.attributes.position.array), 3))
    if (m.attributes.normal) geometry.setAttribute('normal', new THREE.Float32BufferAttribute(Array.from(m.attributes.normal.array), 3))
    geometry.setIndex(Array.from(m.index.array))
    if (!m.attributes.normal) geometry.computeVertexNormals()
    const colour = m.color ? new THREE.Color(m.color[0], m.color[1], m.color[2]) : new THREE.Color(PART_COLOUR)
    group.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: colour, metalness: 0.2, roughness: 0.6, side: THREE.DoubleSide })))
  }
  if (countTriangles(group) === 0) {
    throw new Error('This STEP file holds no shapes of its own (an assembly file that points to other part files). Download it and open it in your CAD program.')
  }
  return group
}

export function countTriangles(object: THREE.Object3D): number {
  let n = 0
  object.traverse((o) => {
    const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined
    if (!g) return
    n += g.index ? g.index.count / 3 : (g.getAttribute('position')?.count ?? 0) / 3
  })
  return Math.round(n)
}

type OcctModule = { ReadStepFile: (data: Uint8Array, params: unknown) => StepResult }
let occt: Promise<OcctModule> | null = null
async function loadOcct(): Promise<OcctModule> {
  if (!occt) {
    occt = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('occt-import-js') as Promise<{ default: (o: { locateFile: (f: string) => string }) => Promise<OcctModule> }>,
        import('occt-import-js/dist/occt-import-js.wasm?url') as Promise<{ default: string }>,
      ])
      return factory({ locateFile: () => wasmUrl })
    })()
    occt.catch(() => (occt = null))
  }
  return occt
}

/** Reads a 3D file into a three.js object. */
export async function parseModel(data: ArrayBuffer, format: ModelFormat): Promise<THREE.Object3D> {
  const plain = (geometry: THREE.BufferGeometry) => {
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
    return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: PART_COLOUR, metalness: 0.2, roughness: 0.6, side: THREE.DoubleSide }))
  }
  switch (format) {
    case 'stl':
      return plain(new STLLoader().parse(data))
    case 'obj': {
      const obj = new OBJLoader().parse(new TextDecoder().decode(data))
      obj.traverse((o) => {
        const mesh = o as THREE.Mesh
        if (mesh.isMesh) mesh.material = new THREE.MeshStandardMaterial({ color: PART_COLOUR, metalness: 0.2, roughness: 0.6, side: THREE.DoubleSide })
      })
      return obj
    }
    case 'glb':
    case 'gltf': {
      const gltf = await new GLTFLoader().parseAsync(data, '')
      return gltf.scene
    }
    case 'step': {
      const o = await loadOcct()
      return stepToGroup(o.ReadStepFile(new Uint8Array(data), null))
    }
  }
}

export type ViewerHandle = { reset: () => void; dispose: () => void; triangles: number; size: THREE.Vector3 }

/** Draws the object in `host` (a sized element) with rotate / zoom / pan controls. */
export function mountViewer(host: HTMLElement, object: THREE.Object3D): ViewerHandle {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setClearColor(0xf1f5f9)
  host.appendChild(renderer.domElement)
  renderer.domElement.style.display = 'block'
  renderer.domElement.style.width = '100%'
  renderer.domElement.style.height = '100%'
  renderer.domElement.style.touchAction = 'none'

  const scene = new THREE.Scene()
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6))
  const sun = new THREE.DirectionalLight(0xffffff, 1.6)
  scene.add(sun)

  // Centre the object and measure it.
  const box = new THREE.Box3().setFromObject(object)
  const size = box.getSize(new THREE.Vector3())
  const centre = box.getCenter(new THREE.Vector3())
  object.position.sub(centre)
  scene.add(object)
  const radius = Math.max(size.length() / 2, 1e-6)

  const camera = new THREE.PerspectiveCamera(40, 1, radius / 100, radius * 100)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  const reset = () => {
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))
    camera.position.set(dist * 0.6, dist * 0.45, dist * 0.65)
    controls.target.set(0, 0, 0)
    camera.near = radius / 100
    camera.far = radius * 100
    camera.updateProjectionMatrix()
    controls.update()
  }
  reset()

  const resize = () => {
    const w = host.clientWidth || 1
    const h = host.clientHeight || 1
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  resize()
  const observer = new ResizeObserver(resize)
  observer.observe(host)

  let frame = 0
  const draw = () => {
    frame = requestAnimationFrame(draw)
    controls.update()
    sun.position.copy(camera.position)
    renderer.render(scene, camera)
  }
  draw()

  return {
    reset,
    triangles: countTriangles(object),
    size,
    dispose: () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      controls.dispose()
      object.traverse((o) => {
        const mesh = o as THREE.Mesh
        if (!mesh.isMesh) return
        mesh.geometry.dispose()
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        mats.forEach((m) => m.dispose())
      })
      renderer.dispose()
      renderer.domElement.remove()
    },
  }
}
