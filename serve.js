// 极简静态服务器 + 模型上传接口。
// 用法: npm start   然后打开 http://localhost:5173/
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const MODELS_DIR = path.join(ROOT, 'models')
const FAVICON = path.join(ROOT, 'assets', 'favicon.png')
const PORT = process.env.PORT === '0' ? 0 : Number(process.env.PORT) || 5173
const HOST = process.env.HOST || '0.0.0.0'
const MAX_UPLOAD = 800 * 1024 * 1024 // 800MB

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.fbx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.stl': 'model/stl',
  '.ply': 'application/octet-stream',
  '.dae': 'model/vnd.collada+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.hdr': 'image/vnd.radiance',
  '.exr': 'image/aces',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const SAFE_NAME = /^[A-Za-z0-9._一-龥-]{1,120}$/
const ALLOWED_EXT = new Set([
  '.glb', '.gltf', '.obj', '.mtl', '.fbx', '.stl', '.ply', '.dae', '.bin',
  '.png', '.jpg', '.jpeg', '.webp', '.ktx2', '.hdr', '.exr',
  '.zip', '.3mf',
])

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type })
  res.end(body)
}

function streamFile(file, res, options) {
  const input = fs.createReadStream(file, options)
  input.on('error', () => res.destroy())
  res.once('close', () => input.destroy())
  input.pipe(res)
}

// 内置图标：浏览器每次开页面都会自动请求 /favicon.ico，这里直接给它一个 PNG，
// 免得控制台一直刷 404。图标文件在 assets/favicon.png，不依赖外网。
function serveFavicon(req, res) {
  fs.stat(FAVICON, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, '404  /favicon.ico')
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    })
    if (req.method === 'HEAD') return res.end()
    streamFile(FAVICON, res)
  })
}

// 文件全部写入后才创建对外可见的文件名。同名并发上传也不会改写旧链接。
async function publishModel(temporary, name) {
  const ext = path.extname(name)
  const stem = name.slice(0, -ext.length)
  for (let index = 1; index <= 1000; index++) {
    const suffix = (index === 1 ? '' : '-' + index) + ext
    let base = stem.slice(0, 120 - suffix.length)
    while (Buffer.byteLength(base + suffix) > 255) base = base.slice(0, -1)
    const candidate = base + suffix
    const dest = path.join(MODELS_DIR, candidate)
    try {
      try {
        await fsp.link(temporary, dest)
      } catch (err) {
        if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(err.code)) throw err
        // 部分移动硬盘和网络卷不支持硬链接，仍然要求独占创建。
        await fsp.copyFile(temporary, dest, fs.constants.COPYFILE_EXCL)
      }
      return candidate
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
  return null
}

async function handleUpload(req, res, url) {
  const name = url.searchParams.get('name') || ''
  const ext = path.extname(name).toLowerCase()
  if (!SAFE_NAME.test(name) || name.startsWith('.') || name.includes('..') || !ALLOWED_EXT.has(ext)) {
    return send(res, 400, '文件名不合法，请使用字母、数字、点、横线、下划线或中文，并保留模型或贴图的扩展名')
  }
  const declared = Number(req.headers['content-length'] || 0)
  if (declared > MAX_UPLOAD) return send(res, 413, '文件过大')

  let staging
  let written = 0
  try {
    await fsp.mkdir(MODELS_DIR, { recursive: true })
    staging = await fsp.mkdtemp(path.join(MODELS_DIR, '.upload-'))
    const temporary = path.join(staging, 'model.tmp')
    const file = await fsp.open(temporary, 'wx')
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        written += chunk.length
        if (written > MAX_UPLOAD) {
          req.resume()
          return send(res, 413, '文件过大')
        }
        await file.writeFile(chunk)
      }
    } finally {
      await file.close()
    }
    if (!written || !req.complete || (declared && declared !== written)) {
      return send(res, 400, '模型内容为空或不完整')
    }
    const saved = await publishModel(temporary, name)
    if (!saved) return send(res, 409, '同名模型过多，请换个文件名')
    console.log('  ↑ 已保存 models/' + saved + '  (' + (written / 1048576).toFixed(1) + ' MB)')
    send(res, 200, JSON.stringify({ ok: true, name: saved, url: 'models/' + saved, size: written }),
      'application/json; charset=utf-8')
  } catch {
    if (!res.destroyed && !res.headersSent) send(res, 500, '写入失败')
  } finally {
    if (staging) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

async function handleList(res) {
  await fsp.mkdir(MODELS_DIR, { recursive: true })
  const names = await fsp.readdir(MODELS_DIR)
  const out = []
  for (const n of names) {
    if (n.startsWith('.')) continue
    const ext = path.extname(n).toLowerCase()
    if (!ALLOWED_EXT.has(ext)) continue
    try {
      const st = await fsp.stat(path.join(MODELS_DIR, n))
      if (st.isFile()) out.push({ name: n, size: st.size, url: `models/${n}` })
    } catch {}
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ models: out }))
}

const server = http.createServer(async (req, res) => {
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch {
    return send(res, 400, '400 bad request')
  }
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return send(res, 400, '400 bad request')
  }

  if (pathname === '/_upload' && req.method === 'POST') return handleUpload(req, res, url)
  if (pathname === '/_models' && req.method === 'GET') {
    return handleList(res).catch(() => send(res, 500, '读取模型列表失败'))
  }
  if (pathname === '/favicon.ico' || pathname === '/favicon.png') return serveFavicon(req, res)

  let rel = pathname === '/' || pathname.endsWith('/') ? pathname + 'index.html' : pathname
  rel = path.normalize(rel).split(path.sep).filter(Boolean).join(path.sep)
  const file = path.resolve(ROOT, rel)
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return send(res, 403, '403 forbidden')

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, `404  ${pathname}`)
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes' }
    // 支持 Range，大模型断点/分段加载更稳
    const range = /^bytes=(\d*)-(\d*)$/i.exec(req.headers.range || '')
    if (range && (range[1] || range[2])) {
      const [, first, last] = range
      const start = first ? Number(first) : Math.max(0, st.size - Number(last))
      const end = first && last ? Math.min(Number(last), st.size - 1) : st.size - 1
      if (start >= st.size) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}`, 'Content-Length': 0 })
        return res.end()
      }
      if (start <= end) {
        headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`
        headers['Content-Length'] = end - start + 1
        res.writeHead(206, headers)
        if (req.method === 'HEAD') return res.end()
        return streamFile(file, res, { start, end })
      }
    }
    headers['Content-Length'] = st.size
    res.writeHead(200, headers)
    if (req.method === 'HEAD') return res.end()
    streamFile(file, res)
  })
})

function localIPs() {
  const out = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address)
    }
  }
  return out
}

server.listen(PORT, HOST, () => {
  const port = server.address().port
  process.send?.({ port })
  const ips = localIPs()
  console.log('')
  console.log('  3D 看房 —— 服务已启动')
  console.log('  ──────────────────────────────────────')
  console.log(`  本机打开    http://localhost:${port}/`)
  for (const ip of ips) console.log(`  手机打开    http://${ip}:${port}/   ← 同一 WiFi`)
  if (!ips.length) console.log('  手机打开    (未检测到局域网 IP，请检查网络)')
  console.log('')
  console.log(`  模型目录    ${MODELS_DIR}`)
  console.log('  Ctrl+C 停止')
  console.log('')
})
