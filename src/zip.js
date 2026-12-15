// 极简 ZIP 读取器。
// 用途：设计师给的模型经常打包成 .zip（obj + mtl + 一堆贴图），
// 在浏览器里解压后放进虚拟文件系统，各个 loader 才能找到贴图。
// 只依赖浏览器自带的 DecompressionStream，不需要第三方库。

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50
const UTF8_FLAG = 0x800

function decodeName(bytes) {
  // 先按 UTF-8 解；中文压缩软件常写 GBK，解码出替换字符就换编码再试
  let name = new TextDecoder('utf-8').decode(bytes)
  if (name.includes('�')) {
    try {
      name = new TextDecoder('gbk').decode(bytes)
    } catch {
      /* 浏览器不支持 gbk 就用 utf-8 的结果 */
    }
  }
  return name
}

// 解压上限 —— 防「压缩炸弹」：几十 KB 的包解出几个 GB 把浏览器撑爆
const MAX_ENTRY_BYTES = 1024 * 1024 * 1024 // 单个文件解压后 1GB
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024 // 整包解压后 2GB
const MAX_ENTRIES = 20000

// 流式解压并计数，超过上限立刻中止，而不是等全部解完再发现太大
async function inflateRaw(bytes, limit = MAX_ENTRY_BYTES) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new Error(`解压后超过 ${Math.round(limit / 1048576)} MB 上限`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.byteLength
  }
  return out
}

/**
 * @param {File|Blob} file
 * @returns {Promise<Map<string, {blob: Blob, size: number}>>} 路径 → 文件
 */
export async function unzip(file) {
  const buf = new Uint8Array(await file.arrayBuffer())
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  // 从尾部回扫找中央目录结束标记
  let eocd = -1
  const back = Math.min(buf.length, 65557)
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - back); i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('这不是有效的 zip 文件')

  const count = dv.getUint16(eocd + 10, true)
  let off = dv.getUint32(eocd + 16, true)
  if (off === 0xffffffff || count === 0xffff) {
    throw new Error('不支持 zip64 格式的超大压缩包，请解压后逐个拖入')
  }
  if (count > MAX_ENTRIES) {
    throw new Error(`压缩包内文件过多（${count} 个），上限 ${MAX_ENTRIES}`)
  }

  const entries = []
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || dv.getUint32(off, true) !== CEN_SIG) break
    const flag = dv.getUint16(off + 8, true)
    const method = dv.getUint16(off + 10, true)
    const compSize = dv.getUint32(off + 20, true)
    const uncompSize = dv.getUint32(off + 24, true)
    const nameLen = dv.getUint16(off + 28, true)
    const extraLen = dv.getUint16(off + 30, true)
    const commentLen = dv.getUint16(off + 32, true)
    const localOff = dv.getUint32(off + 42, true)
    const rawName = buf.subarray(off + 46, off + 46 + nameLen)
    const name = flag & UTF8_FLAG ? new TextDecoder('utf-8').decode(rawName) : decodeName(rawName)
    entries.push({ name, method, compSize, uncompSize, localOff })
    off += 46 + nameLen + extraLen + commentLen
  }

  const out = new Map()
  let totalOut = 0
  for (const e of entries) {
    if (e.name.endsWith('/')) continue // 目录项
    const lo = e.localOff
    if (lo + 30 > buf.length || dv.getUint32(lo, true) !== LOC_SIG) continue
    const lNameLen = dv.getUint16(lo + 26, true)
    const lExtraLen = dv.getUint16(lo + 28, true)
    const dataStart = lo + 30 + lNameLen + lExtraLen
    if (dataStart < 0 || dataStart > buf.length || dataStart + e.compSize > buf.length) continue
    const data = buf.subarray(dataStart, dataStart + e.compSize)

    // 中央目录里声明的解压大小先过一遍，明显超标的直接跳过，连解都不解
    if (e.uncompSize > MAX_ENTRY_BYTES) {
      console.warn(`[zip] 跳过过大的文件 ${e.name}（声明 ${Math.round(e.uncompSize / 1048576)} MB）`)
      continue
    }

    let bytes
    if (e.method === 0) {
      bytes = data
    } else if (e.method === 8) {
      try {
        // 以声明大小 + 一点余量为上限；声明值造假也逃不过流式计数
        bytes = await inflateRaw(data, Math.min(MAX_ENTRY_BYTES, e.uncompSize + 1024 * 1024))
      } catch (err) {
        console.warn(`[zip] 解压失败 ${e.name}:`, err?.message || err)
        continue
      }
    } else {
      console.warn(`[zip] 跳过不支持的压缩方式(${e.method}): ${e.name}`)
      continue
    }
    totalOut += bytes.byteLength
    if (totalOut > MAX_TOTAL_BYTES) {
      throw new Error(`压缩包解压后超过 ${Math.round(MAX_TOTAL_BYTES / 1048576)} MB，请拆分后再导入`)
    }
    const key = normalizePath(e.name)
    if (out.has(key)) throw new Error('压缩包里有重名文件：' + key)
    out.set(key, { blob: new Blob([bytes]), size: bytes.byteLength })
  }

  if (!out.size) throw new Error('压缩包里没有可读取的文件')
  return out
}

// 本地文件与 ZIP 共用逻辑路径，不把它们拼成当前页面下的网络地址。
export function normalizePath(path) {
  const stack = []
  for (const segment of String(path).replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') stack.pop()
    else stack.push(segment)
  }
  return stack.join('/')
}

function decodePath(path) {
  try { return decodeURIComponent(path) } catch { return path }
}

export function virtualFS(files, THREE) {
  const urls = new Map()
  const byName = new Map()
  const byPath = new Map()
  function index(map, key, path) {
    // 空值表示有多个匹配；禁止悄悄拿错贴图。
    map.set(key, map.has(key) ? null : path)
  }
  for (const path of files.keys()) {
    const key = normalizePath(path).toLowerCase()
    index(byPath, key, path)
    index(byName, key.split('/').pop(), path)
  }

  function find(path) {
    const raw = normalizePath(path)
    if (files.has(raw)) return raw
    const decoded = normalizePath(decodePath(String(path).split(/[?#]/)[0]))
    if (files.has(decoded)) return decoded
    const key = decoded.toLowerCase()
    const found = byPath.has(key) ? byPath.get(key) : byName.get(key.split('/').pop())
    if (found === null) throw new Error('存在多个同名资源，请保留原目录并用 ZIP 导入：' + raw)
    return found
  }

  function resolve(basePath, target) {
    const dir = basePath.slice(0, basePath.lastIndexOf('/') + 1)
    return find(/^[\\/]/.test(target) ? target : dir + target)
  }

  // 只为真正引用的资源分配 URL。主模型直接读取字节，不再复制一份。
  function urlFor(path) {
    const key = find(path)
    if (!key) return null
    if (!urls.has(key)) urls.set(key, URL.createObjectURL(files.get(key).blob))
    return urls.get(key)
  }

  const manager = new THREE.LoadingManager()
  manager.setURLModifier((url) => {
    if (/^(blob|data):/i.test(url)) return url
    const local = urlFor(url.replace(/^https?:\/\/[^/]+\//i, ''))
    if (!local) throw new Error('缺少模型配套文件，请一起选择或打包 ZIP：' + url)
    return local
  })

  return {
    manager, urls, resolve, urlFor,
    revoke() {
      for (const url of urls.values()) URL.revokeObjectURL(url)
      urls.clear()
    },
  }
}

export const MODEL_EXT = ['.glb', '.gltf', '.obj', '.fbx', '.stl', '.ply', '.dae', '.3mf']

// 不分格式排序：根目录的 house.obj 比 props/chair.glb 更可能是主模型。
// 分数仅影响推荐顺序；界面在多个候选时仍让用户明确选择。
export function modelEntries(files) {
  const score = (path) => {
    const parts = path.toLowerCase().split('/')
    const name = parts.pop()
    let n = parts.length
    if (/(house|room|apartment|scene|model|户型|模型|房子)/.test(name)) n -= 2
    if (/(tree|light|camera|prop|家具|杂项)/.test(path.toLowerCase())) n += 1
    return n
  }
  return [...files.keys()]
    .filter((path) => !/(^|\/)(__MACOSX\/|\._)/.test(path) && MODEL_EXT.some((ext) => path.toLowerCase().endsWith(ext)))
    .sort((a, b) => score(a) - score(b) || a.localeCompare(b, 'zh-CN'))
}

export function pickEntry(files) {
  return modelEntries(files)[0] ?? null
}
