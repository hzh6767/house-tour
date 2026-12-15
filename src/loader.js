// 模型载入。支持 .glb/.gltf/.obj/.fbx/.stl/.ply/.dae/.3mf 以及打包好的 .zip。
// 载入后统一做归一化：单位换算、居中、落地、材质修正、统计信息。
import * as THREE from 'three'
import { unzip, virtualFS, modelEntries, normalizePath, MODEL_EXT } from './zip.js'
import { extOf, baseName, stripExt, formatBytes } from './util.js'

export { MODEL_EXT }
export const ZIP_EXT = ['.zip']
export const ACCEPT = [...MODEL_EXT, ...ZIP_EXT, '.mtl', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.ktx2'].join(',')

const LIB = new URL('../vendor/three/examples/jsm/', import.meta.url).href

let _renderer = null
export function setRenderer(r) {
  _renderer = r
}

/* ───────────── 解码器（Draco / KTX2 / meshopt） ───────────── */

let _draco = null
let _ktx2 = null
let _meshopt = null

async function getDraco() {
  if (_draco) return _draco
  const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js')
  const d = new DRACOLoader()
  d.setDecoderPath(LIB + 'libs/draco/gltf/')
  _draco = d
  return d
}

async function getKTX2() {
  if (_ktx2) return _ktx2
  if (!_renderer) return null
  try {
    const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js')
    const k = new KTX2Loader()
    k.setTranscoderPath(LIB + 'libs/basis/')
    k.detectSupport(_renderer)
    _ktx2 = k
    return k
  } catch (err) {
    console.warn('[loader] KTX2 不可用:', err?.message || err)
    return null
  }
}

async function getMeshopt() {
  if (_meshopt) return _meshopt
  try {
    const mod = await import('three/addons/libs/meshopt_decoder.module.js')
    _meshopt = mod.MeshoptDecoder || null
    return _meshopt
  } catch {
    return null
  }
}

/* ───────────── 进度 ───────────── */

function makeManager(onProgress) {
  const m = new THREE.LoadingManager()
  m.onProgress = (url, loaded, total) => {
    if (onProgress && total > 0) onProgress(Math.round((loaded / total) * 100), baseName(url))
  }
  m.onError = (url) => console.warn('[loader] 资源加载失败:', url)
  return m
}

async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length') || 0)
  if (!res.body || !total) return res.arrayBuffer()

  const reader = res.body.getReader()
  const chunks = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.length
    onProgress?.(Math.min(99, Math.round((received / total) * 100)), `${formatBytes(received)} / ${formatBytes(total)}`)
  }
  const out = new Uint8Array(received)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out.buffer
}

/* ───────────── 各格式 ───────────── */

async function loadGLTF(buffer, path, manager) {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')
  const loader = new GLTFLoader(manager)
  const draco = await getDraco()
  if (draco) loader.setDRACOLoader(draco)
  const ktx2 = await getKTX2()
  // 转码器可跨场景复用，但外置的 .ktx2 要用当前模型自己的资源目录。
  if (ktx2) loader.setKTX2Loader({
    load: (url, ...args) => ktx2.load(manager.resolveURL(url), ...args),
  })
  const meshopt = await getMeshopt()
  if (meshopt) loader.setMeshoptDecoder(meshopt)

  return new Promise((resolve, reject) => {
    loader.parse(
      buffer,
      path,
      (gltf) => resolve({ object: gltf.scene, animations: gltf.animations || [], gltf }),
      (err) => reject(err || new Error('GLTF 解析失败'))
    )
  })
}

async function loadOBJ(text, manager, libraries = []) {
  const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js')
  const loader = new OBJLoader(manager)

  if (libraries.length) {
    const { MTLLoader } = await import('three/addons/loaders/MTLLoader.js')
    const ml = new MTLLoader(manager)
    // 按材质所属的 MTL 目录解析贴图。不能共用 OBJ 的路径或随意取第一个同名文件。
    const creators = libraries.map(({ path, text }) => ml.parse(text, dirOf(path)))
    loader.setMaterials({
      create(name) {
        return creators.find((c) => Object.hasOwn(c.materialsInfo, name))?.create(name)
      },
    })
  }

  return { object: loader.parse(text), animations: [] }
}

async function loadFBX(buffer, path, manager) {
  const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js')
  const loader = new FBXLoader(manager)
  const obj = loader.parse(buffer, path)
  return { object: obj, animations: obj.animations || [] }
}

async function loadSTL(buffer) {
  const { STLLoader } = await import('three/addons/loaders/STLLoader.js')
  const loader = new STLLoader()
  const geo = loader.parse(buffer)
  geo.computeVertexNormals()
  const mesh = new THREE.Mesh(
    geo,
    new THREE.MeshStandardMaterial({ color: 0xdad7d1, roughness: 0.72, metalness: 0.02 })
  )
  mesh.castShadow = true
  mesh.receiveShadow = true
  return { object: mesh, animations: [] }
}

async function loadPLY(buffer) {
  const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js')
  const loader = new PLYLoader()
  const geo = loader.parse(buffer)
  geo.computeVertexNormals()
  const hasColor = !!geo.attributes.color
  const mesh = new THREE.Mesh(
    geo,
    new THREE.MeshStandardMaterial({
      color: hasColor ? 0xffffff : 0xcfd3d8,
      vertexColors: hasColor,
      roughness: 0.8,
      metalness: 0.02,
    })
  )
  mesh.castShadow = true
  mesh.receiveShadow = true
  return { object: mesh, animations: [] }
}

async function loadDAE(text, path, manager) {
  const { ColladaLoader } = await import('three/addons/loaders/ColladaLoader.js')
  const loader = new ColladaLoader(manager)
  const res = loader.parse(text, path)
  if (!res || !res.scene) throw new Error('Collada 解析失败')
  return { object: res.scene, animations: res.animations || [] }
}

/* ───────────── 归一化 ───────────── */

const LIGHTS_AND_CAMERAS = /^(Light|Camera|AmbientLight|DirectionalLight|PointLight|SpotLight|HemisphereLight|PerspectiveCamera|OrthographicCamera)$/

/**
 * 把导入的场景整理成适合步行的形态。
 * @returns {{ bounds: THREE.Box3, stats: object, autoScale: number, size: THREE.Vector3 }}
 */
export function normalizeImported(object, opts = {}) {
  const { autoUnit = true, orientation = 0, unit = autoUnit ? 'auto' : 'm' } = opts

  // 1) 先转朝向
  if (orientation) object.rotation.x = orientation

  // 2) 剔除相机、灯光、骨骼辅助物
  const trash = []
  object.traverse((o) => {
    if (LIGHTS_AND_CAMERAS.test(o.type) || o.isCamera || o.isLight || o.isSkeletonHelper || o.isLightProbe) {
      trash.push(o)
    }
  })
  for (const o of trash) o.parent?.remove(o)

  object.updateMatrixWorld(true)

  // 3) 单位识别
  let box = new THREE.Box3().setFromObject(object)
  if (box.isEmpty()) throw new Error('模型里没有可显示的几何体')

  let size = box.getSize(new THREE.Vector3())
  const scales = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048 }
  if (unit !== 'auto' && !Object.hasOwn(scales, unit)) throw new Error('未知的模型单位')
  // 先尊重显式单位。自动模式不把小物件放大，也不把整栋楼缩成一个房间。
  // 仅对高度和水平跨度都达千级的旧版室内模型保留毫米兼容。
  const looksLikeMm = size.y >= 1000 && Math.max(size.x, size.z) >= 1000
  const autoScale = unit === 'auto' ? (looksLikeMm ? 0.001 : 1) : scales[unit]

  if (autoScale !== 1) {
    object.scale.multiplyScalar(autoScale)
    object.updateMatrixWorld(true)
    box = new THREE.Box3().setFromObject(object)
    size = box.getSize(new THREE.Vector3())
  }

  // 4) 居中并落地
  const center = box.getCenter(new THREE.Vector3())
  object.position.x -= center.x
  object.position.z -= center.z
  object.position.y -= box.min.y
  object.updateMatrixWorld(true)

  // 5) 材质修正
  let meshes = 0
  let tris = 0
  let materials = new Set()
  let textures = new Set()

  object.traverse((o) => {
    if (!o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh) return
    meshes++
    const g = o.geometry
    if (g) {
      const c = g.index ? g.index.count : g.attributes.position?.count || 0
      tris += Math.floor(c / 3)
      if (!g.attributes.normal) g.computeVertexNormals()
      if (!g.boundingSphere) g.computeBoundingSphere()
    }
    o.castShadow = true
    o.receiveShadow = true
    const list = Array.isArray(o.material) ? o.material : [o.material]
    for (const m of list) {
      if (!m) continue
      materials.add(m)
      if (m.map) textures.add(m.map)
      if (m.envMapIntensity !== undefined) m.envMapIntensity = 0.9
      // 单面材质从屋里往外看会漏，统一改成双面
      if (m.side === THREE.FrontSide) m.side = THREE.DoubleSide
      m.shadowSide = THREE.DoubleSide
      if (m.transparent && m.opacity > 0.85) {
        m.transparent = false
        m.opacity = 1
      }
    }
  })

  const stats = {
    meshes,
    triangles: tris,
    materials: materials.size,
    textures: textures.size,
  }

  return { bounds: new THREE.Box3().setFromObject(object), stats, autoScale, size, sourceUnit: unit }
}

/* ───────────── 对外入口 ───────────── */

const dirOf = (name) => name.slice(0, name.lastIndexOf('/') + 1)

/** `ui.files` 是一起选中的模型、材质、缓冲区和贴图，不做部分上传。 */
export async function loadModelFile(file, ui = {}) {
  const list = ui.files ? Array.from(ui.files) : [file]
  if (list.some((f) => extOf(f.name) === '.zip')) {
    if (list.length > 1) throw new Error('请单独导入一个 ZIP，配套文件请一同打包')
    return loadFromZip(file, ui)
  }

  const files = new Map()
  for (const f of list) {
    const path = normalizePath(f.webkitRelativePath || f.name)
    if (files.has(path)) throw new Error('所选文件重名，请保留目录结构打包 ZIP：' + path)
    files.set(path, { blob: f, size: f.size })
  }
  const out = await loadFromEntries(files, ui)
  out.looseBundle = list.length > 1
  out.sourceFile = out.looseBundle ? null : file
  return out
}

function readWithProgress(file, onPct) {
  if (typeof FileReader === 'undefined') return file.arrayBuffer()
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onprogress = (e) => {
      if (e.lengthComputable) onPct((e.loaded / e.total) * 100)
    }
    fr.onload = () => resolve(fr.result)
    fr.onerror = () => reject(new Error('读取文件失败'))
    fr.readAsArrayBuffer(file)
  })
}

async function dispatch(ext, raw, dir, manager) {
  switch (ext) {
    case '.glb':
      return loadGLTF(raw, dir, manager)
    case '.gltf': {
      const text = new TextDecoder().decode(raw)
      return loadGLTF(text, dir, manager)
    }
    case '.obj': {
      const text = new TextDecoder().decode(raw)
      return loadOBJ(text, manager)
    }
    case '.fbx':
      return loadFBX(raw, dir, manager)
    case '.stl':
      return loadSTL(raw)
    case '.ply':
      return loadPLY(raw)
    case '.dae':
      return loadDAE(new TextDecoder().decode(raw), dir, manager)
    case '.3mf': {
      const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js')
      const loader = new ThreeMFLoader()
      return { object: loader.parse(raw), animations: [] }
    }
    default:
      throw new Error('不支持该格式：' + ext)
  }
}

function finalize(result, sourceName, sizeBytes, unit) {
  const object = result.object
  if (!object) throw new Error('模型内容为空')
  object.name = object.name || stripExt(sourceName)
  const norm = normalizeImported(object, { unit })
  return {
    object,
    animations: (result.animations || []).length,
    sourceName,
    sizeBytes,
    ...norm,
  }
}

export async function loadFromZip(file, ui = {}) {
  ui.onStage?.(`解压 ${file.name}（${formatBytes(file.size)}）`)
  ui.onProgress?.(4, '')
  const files = await unzip(file)
  ui.onProgress?.(30, '')
  const out = await loadFromEntries(files, ui, file)
  out.archiveName = file.name
  out.sourceFile = file
  return out
}

// 同一条导入路径处理 ZIP、目录、浏览器文件多选，避免模型与配套资源脱节。
async function loadFromEntries(files, ui, archive = null) {
  const { onProgress, onStage, chooseEntry, unit } = ui
  const entries = modelEntries(files)
  if (!entries.length) throw new Error('没有可导入的模型（支持 ' + MODEL_EXT.join(' ') + '）')
  const entry = ui.entry || (entries.length > 1 && chooseEntry ? await chooseEntry(entries) : entries[0])
  if (!entry) throw new DOMException('已取消选择模型', 'AbortError')
  if (!entries.includes(entry)) throw new Error('找不到指定的模型入口：' + entry)

  const { blob } = files.get(entry)
  const ext = extOf(entry)
  const vfs = virtualFS(files, THREE)
  const { manager } = vfs
  try {
    onStage?.(`读取 ${baseName(entry)}（${formatBytes(blob.size)}）`)
    const start = archive ? 30 : 2
    const raw = await readWithProgress(blob, (p) => onProgress?.(Math.round(start + p * (85 - start) / 100), ''))
    onStage?.(`解析 ${baseName(entry)}…`)
    onProgress?.(90, '')
    let result
    if (ext === '.obj') {
      const text = new TextDecoder().decode(raw)
      const libraries = []
      for (const match of text.matchAll(/^[ \t]*mtllib[ \t]+(.+)$/gmi)) {
        const ref = match[1].trim().replace(/^"(.+)"$/, '$1')
        // 先把含空格的文件名当成整体，再兼容同一行列出多个材质库。
        const path = vfs.resolve(entry, ref)
        const paths = path ? [path] : ref.split(/\s+/).map((name) => vfs.resolve(entry, name))
        for (const key of paths) {
          if (!key) throw new Error('缺少材质库，请与模型一起选择或打包 ZIP：' + ref)
          libraries.push({ path: key, text: await files.get(key).blob.text() })
        }
      }
      result = await loadOBJ(text, manager, libraries)
    } else {
      result = await dispatch(ext, raw, dirOf(entry), manager)
    }
    const out = finalize(result, entry, archive?.size ?? blob.size, unit)
    out.entry = entry
    out.contained = files.size
    // 贴图可能还在异步加载，换场景时再回收。
    out._vfs = vfs
    onProgress?.(100, '')
    return out
  } catch (err) {
    vfs.revoke()
    throw err
  }
}

/**
 * 从服务器上的 URL 载入（用已有的模型文件）
 */
export async function loadModelUrl(url, ui = {}) {
  const { onProgress, onStage } = ui
  const name = baseName(url)
  const ext = extOf(name)

  if (ext === '.zip') {
    onStage?.(`下载 ${name}`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const blob = await res.blob()
    const f = new File([blob], name, { type: 'application/zip' })
    const out = await loadFromZip(f, ui)
    out.url = url
    out.sourceFile = null
    return out
  }

  if (!MODEL_EXT.includes(ext)) throw new Error('不支持该格式：' + ext)

  onStage?.(`下载 ${name}`)
  const buf = await fetchWithProgress(url, onProgress)
  onProgress?.(85, '')
  onStage?.('解析模型…')

  const manager = makeManager(onProgress)
  const result = await dispatch(ext, buf, dirOf(url), manager)
  onProgress?.(100, '')
  const out = finalize(result, name, buf.byteLength, ui.unit)
  out.url = url
  return out
}

export function disposeLoaded(loaded) {
  if (!loaded) return
  loaded._vfs?.revoke()
  const obj = loaded.object || loaded.root || (loaded.isObject3D ? loaded : null)
  if (!obj) return
  const geos = new Set()
  const mats = new Set()
  const texs = new Set()
  obj.traverse((o) => {
    if (o.geometry) {
      geos.add(o.geometry)
      // 顺手清掉碰撞用的 BVH，别占内存
      o.geometry.boundsTree?.dispose?.()
      o.geometry.boundsTree = null
    }
    const list = Array.isArray(o.material) ? o.material : [o.material]
    for (const m of list) {
      if (!m) continue
      mats.add(m)
      for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap',
        'bumpMap', 'displacementMap', 'specularMap', 'lightMap', 'envMap', 'clearcoatMap',
        'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap', 'sheenRoughnessMap',
        'iridescenceMap', 'iridescenceThicknessMap', 'transmissionMap', 'thicknessMap']) {
        if (m[k]) texs.add(m[k])
      }
    }
  })
  for (const t of texs) t.dispose?.()
  for (const m of mats) m.dispose?.()
  for (const g of geos) g.dispose?.()
  obj.removeFromParent()
}
