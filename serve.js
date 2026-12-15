// 极简静态服务器 + 模型上传接口。
// 用法: npm start   然后打开 http://localhost:5173/
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const MODELS_DIR = path.join(ROOT, 'models')
const FAVICON = path.join(ROOT, 'assets', 'favicon.png')
const PORT = Number(process.env.PORT ?? 5173)
const HOST = process.env.HOST || '0.0.0.0'
const MAX_UPLOAD = 800 * 1024 * 1024 // 800MB

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.zip': 'application/zip',
  '.3mf': 'model/3mf',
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
// 目录只列可打开的入口；.mtl/.bin/贴图可以作为依赖从模型目录读取，但不单独展示。
const ENTRY_EXT = new Set(['.glb', '.gltf', '.obj', '.fbx', '.stl', '.ply', '.dae', '.zip', '.3mf'])

function isEntry(name) {
  return SAFE_NAME.test(name) && !name.startsWith('.') && !name.includes('..')
    && ENTRY_EXT.has(path.extname(name).toLowerCase())
}

function canUpload(req) {
  if (process.env.READ_ONLY === '1') return false
  const origin = req.headers.origin
  if (origin && origin !== 'http://' + req.headers.host) return false
  if (process.env.ALLOW_LAN_UPLOADS === '1') return true
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  return local && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host || '')
}

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type })
  res.end(body)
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
    fs.createReadStream(FAVICON).pipe(res)
  })
}

async function handleUpload(req, res, url) {
  if (!canUpload(req)) return send(res, 403, '仅允许本机上传，请在服务器电脑上用 localhost 打开')
  const name = url.searchParams.get('name') || ''
  if (!isEntry(name)) return send(res, 400, '请选择模型或 ZIP，文件名只用字母、数字、中文、点、下划线和横线，最多 120 个字符')
  const declared = Number(req.headers['content-length'] || 0)
  if (declared > MAX_UPLOAD) return send(res, 413, '文件过大')

  // 先写不可见的临时文件，完成后再创建正式文件；不覆盖既有模型，取消上传也不会留下半个模型。
  const tmp = path.join(MODELS_DIR, '.upload-' + randomUUID())
  const dest = path.join(MODELS_DIR, name)
  let written = 0
  let out
  try {
    await fsp.mkdir(MODELS_DIR, { recursive: true })
    out = await fsp.open(tmp, 'wx')
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      written += chunk.length
      if (written > MAX_UPLOAD) {
        req.resume()
        return send(res, 413, '文件过大')
      }
      await out.writeFile(chunk)
    }
    if (!written) return send(res, 400, '文件为空')
    await out.close()
    await fsp.link(tmp, dest)
  } catch (err) {
    if (err.code === 'EEXIST') return send(res, 409, '同名模型已存在，请改名后再上传')
    return send(res, 500, '写入失败，请检查模型目录权限与可用空间')
  } finally {
    if (out) {
      await out.close().catch(() => {})
      await fsp.unlink(tmp).catch(() => {})
    }
  }

  console.log(`  ↑ 已保存 models/${name}  (${(written / 1048576).toFixed(1)} MB)`)
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: true, name, url: `models/${name}`, size: written }))
}

async function handleList(req, res) {
  await fsp.mkdir(MODELS_DIR, { recursive: true })
  const names = await fsp.readdir(MODELS_DIR)
  const out = []
  for (const n of names) {
    if (!isEntry(n)) continue
    try {
      const st = await fsp.lstat(path.join(MODELS_DIR, n))
      if (st.isFile()) out.push({ name: n, size: st.size, url: `models/${n}` })
    } catch {}
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ models: out, canUpload: canUpload(req) }))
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
    return handleList(req, res).catch(() => send(res, 500, '无法读取模型目录'))
  }
  if (pathname === '/favicon.ico' || pathname === '/favicon.png') return serveFavicon(req, res)

  let rel = pathname === '/' || pathname.endsWith('/') ? pathname + 'index.html' : pathname
  rel = path.normalize(rel).split(path.sep).filter(Boolean).join(path.sep)
  const parts = rel.split(path.sep)
  const isPublic = ['index.html', 'styles.css'].includes(rel) || ['src', 'vendor', 'models', 'assets'].includes(parts[0])
  if (!isPublic || parts.some(part => part.startsWith('.'))) return send(res, 404, '404')
  const file = path.resolve(ROOT, rel)
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return send(res, 403, '403 forbidden')

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, `404  ${pathname}`)
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache' }
    if (rel === 'index.html') headers['X-House-Tour-Api'] = '1'
    // 支持 Range，大模型断点/分段加载更稳
    const range = req.headers.range
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [s, e] = range.replace('bytes=', '').split('-')
      const start = s ? Number(s) : 0
      const end = e ? Number(e) : st.size - 1
      if (start <= end && end < st.size) {
        headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`
        headers['Accept-Ranges'] = 'bytes'
        headers['Content-Length'] = end - start + 1
        res.writeHead(206, headers)
        if (req.method === 'HEAD') return res.end()
        return fs.createReadStream(file, { start, end }).pipe(res)
      }
    }
    headers['Content-Length'] = st.size
    headers['Accept-Ranges'] = 'bytes'
    res.writeHead(200, headers)
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(file).pipe(res)
  })
})

function localIPs() {
  const out = []
  let interfaces
  // 容器/受限系统可能不允许枚举网卡，不能因此中止已经监听的 HTTP 服务。
  try { interfaces = os.networkInterfaces() } catch { return [] }
  for (const list of Object.values(interfaces)) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address)
    }
  }
  return out
}

server.listen(PORT, HOST, () => {
  const boundPort = server.address().port
  process.send?.({ type: 'listening', port: boundPort })
  const allInterfaces = HOST === '0.0.0.0' || HOST === '::'
  const ips = allInterfaces ? localIPs() : []
  const local = allInterfaces || HOST === 'localhost' || HOST === '127.0.0.1' || HOST === '::1'
  const urlHost = HOST.includes(':') ? '[' + HOST + ']' : HOST
  console.log('')
  console.log('  3D 看房 —— 服务已启动')
  console.log('  ──────────────────────────────────────')
  console.log(`  ${local ? '本机打开' : '访问地址'}    http://${allInterfaces ? 'localhost' : urlHost}:${boundPort}/`)
  for (const ip of ips) console.log(`  手机打开    http://${ip}:${boundPort}/   ← 同一 WiFi`)
  if (process.env.READ_ONLY === '1') console.log('  只读模式，上传已关闭')
  else if (process.env.ALLOW_LAN_UPLOADS === '1') console.log('  已开启网络上传，请仅用于可信内网')
  else console.log('  仅本机可上传，局域网链接可用于看房')
  console.log('')
  console.log(`  模型目录    ${MODELS_DIR}`)
  console.log('  Ctrl+C 停止')
  console.log('')
})
