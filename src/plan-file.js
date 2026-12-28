// 可编辑文件保留实际像素精度。分享链接更紧凑，永远不含底图。
import { openingsFit } from './plan-geometry.js'

const FORMAT = 'house-tour/plan'
const VERSION = 1
export const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_EDGE = 2048
const MAX_PIXELS = 2_000_000
const MAX_COORD = 200000

function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}

function number(value, min, max, label) {
  requireValue(Number.isFinite(value) && value >= min && value <= max, label + '超出范围')
  return value
}

function normalizedPlan(source) {
  const { walls, calibrated, snap } = source
  const ppm = number(source.ppm, 1, 5000, '比例尺')
  const wallHeight = number(source.wallHeight, 1.5, 6, '墙高')
  const wallThickness = number(source.wallThickness, 0.01 * ppm, 2 * ppm, '墙厚')
  const doorWidth = number(source.doorWidth, 0.59 * ppm, 2.41 * ppm, '默认门宽')
  requireValue(typeof calibrated === 'boolean' && typeof snap === 'boolean', '缺少标定或吸附设置')
  requireValue(Array.isArray(walls) && walls.length <= 5000, '文件需要墙段列表，最多 5000 段')
  let count = 0
  const clean = walls.map((w, i) => {
    const label = '第 ' + (i + 1) + ' 段墙'
    requireValue(w && typeof w === 'object', label + '格式有误')
    const wall = {}
    for (const key of ['ax', 'az', 'bx', 'bz']) {
      wall[key] = number(w[key], -MAX_COORD, MAX_COORD, label + '端点')
    }
    wall.t = number(w.t, 0.01 * ppm, 2 * ppm, label + '厚度')
    const len = Math.hypot(w.bx - w.ax, w.bz - w.az)
    requireValue(len > 0 && len <= 2000 * ppm, label + '长度不合适')
    requireValue(Array.isArray(w.openings) && w.openings.length <= 64, label + '需要门窗列表，每段最多 64 个')
    count += w.openings.length
    requireValue(count <= 10000, '文件的门窗总数超过 10000 个')
    wall.openings = w.openings.map((o) => {
      requireValue(o && (o.type === 'door' || o.type === 'window'), label + '门窗类型有误')
      const item = {
        type: o.type, c: number(o.c, 0, len, label + '洞口位置'),
        w: number(o.w, 0.01 * ppm, len, label + '洞口宽度'),
      }
      if (o.sill !== undefined) item.sill = number(o.sill, 0, 3, label + '窗台高度')
      if (o.head !== undefined) item.head = number(o.head, 0.5, 6, label + '洞顶高度')
      return item
    })
    requireValue(openingsFit(wall), label + '的门窗越界或重叠')
    return wall
  })
  return { walls: clean, ppm, calibrated, wallThickness, wallHeight, doorWidth, snap }
}

// 仅允许本地重绘的 PNG 像素；文件名、原始照片元数据和外部链接不进入底图字段。
function preview(plan) {
  const { image, imgScale } = plan
  const w = image.naturalWidth || image.width
  const h = image.naturalHeight || image.height
  const k = Math.min(1, MAX_EDGE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(w * k))
  canvas.height = Math.max(1, Math.floor(h * k))
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
  const data = canvas.toDataURL('image/png')
  requireValue(data.startsWith('data:image/png;base64,'), '无法生成底图，请取消附带底图后重试')
  return {
    png: data.slice('data:image/png;base64,'.length),
    width: w * imgScale, height: h * (plan.imgScaleY ?? imgScale),
    x: plan.imgOffset.x, z: plan.imgOffset.z,
  }
}

export function encodePlan(plan, withImage = false) {
  const doc = { format: FORMAT, version: VERSION, ...normalizedPlan(plan) }
  if (withImage && plan.image) doc.image = preview(plan)
  const raw = JSON.stringify(doc)
  requireValue(raw.length <= MAX_FILE_BYTES, '文件超过 16 MB，请取消附带底图后重试')
  return raw
}

// 有的图片解码器会接受只剩文件头的图片。先验证 PNG 块边界和通用
// CRC-32 校验值，再交给浏览器解码，防止残缺底图替换正在编辑的项目。
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let value = i
  for (let j = 0; j < 8; j++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})

function completePNG(png) {
  let bytes
  try {
    const binary = atob(png)
    bytes = new Uint8Array(binary.length)
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  } catch { return false }
  const view = new DataView(bytes.buffer)
  let data = false
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = view.getUint32(pos)
    const end = pos + size + 8
    if (end + 4 > bytes.length) return false
    let crc = 0xffffffff
    for (let n = pos + 4; n < end; n++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[n]) & 255]
    if (((~crc) >>> 0) !== view.getUint32(end)) return false
    const kind = view.getUint32(pos + 4)
    if (kind === 0x49444154 && size) data = true // IDAT
    if (kind === 0x49454e44) return data && !size && end + 4 === bytes.length // IEND
    if (kind === 0x49484452 && pos !== 8) return false // IHDR
    pos = end + 4
  }
  return false
}

function parsePreview(image) {
  const { png } = image
  requireValue(typeof png === 'string' && png.length >= 32 && png.startsWith('iVBORw0KGgoAAAANSUhEUg')
    && png.length % 4 === 0 && !/[^A-Za-z0-9+/]/.test(png.slice(0, 32)), '底图不是有效的 PNG')
  const bytes = Uint8Array.from(atob(png.slice(0, 32)), (c) => c.charCodeAt(0))
  const header = new DataView(bytes.buffer)
  const w = header.getUint32(16)
  const h = header.getUint32(20)
  requireValue(w && h && w <= MAX_EDGE && h <= MAX_EDGE && w * h <= MAX_PIXELS, '底图像素超出范围')
  requireValue(completePNG(png), '底图无法打开，PNG 数据不完整或校验失败')
  return {
    png, w, h,
    width: number(image.width, 1, MAX_COORD, '底图宽度'),
    height: number(image.height, 1, MAX_COORD, '底图高度'),
    x: number(image.x, -MAX_COORD, MAX_COORD, '底图位置'),
    z: number(image.z, -MAX_COORD, MAX_COORD, '底图位置'),
  }
}

export function parsePlan(raw) {
  requireValue(typeof raw === 'string' && raw.length <= MAX_FILE_BYTES, '户型文件须小于 16 MB')
  let doc
  try { doc = JSON.parse(raw.replace(/^\uFEFF/, '')) }
  catch { throw new Error('文件内容不是有效的 JSON') }
  requireValue(doc?.format === FORMAT, '请选择「保存户型」生成的文件')
  requireValue(doc.version === VERSION, '暂不支持这个户型文件版本')
  const plan = normalizedPlan(doc)
  const preview = doc.image === undefined ? null : parsePreview(doc.image || {})
  return { plan, preview }
}

export async function decodePlanFile(file) {
  requireValue(file.size <= MAX_FILE_BYTES, '文件超过 16 MB')
  const { plan, preview } = parsePlan(await file.text())
  if (!preview) return { ...plan, image: null, imgScale: 1, imgScaleY: 1, imgOffset: { x: 0, z: 0 } }
  const image = new Image()
  image.src = 'data:image/png;base64,' + preview.png
  try { await image.decode() }
  catch { throw new Error('底图无法打开，原户型已保留') }
  requireValue(image.naturalWidth === preview.w && image.naturalHeight === preview.h, '底图尺寸不一致')
  return {
    ...plan, image, imgScale: preview.width / preview.w, imgScaleY: preview.height / preview.h,
    imgOffset: { x: preview.x, z: preview.z },
  }
}
