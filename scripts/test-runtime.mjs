// 将开发服务、测试数据和浏览器配置放在同一个临时目录。
// 只连接本次启动的回环地址，绝不探测/复用 5173 或现有 Chrome 的调试端口。
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOT, assemblePages, copyClient, verifyPages } from './pages.mjs'
import { writeTestAssets } from './make-test-assets.mjs'

const HOST = '127.0.0.1'
const PREFIX = '/house-tour/'
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
}

export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ...['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap(key => {
      const dir = process.env[key]
      return dir ? [path.join(dir, 'Google/Chrome/Application/chrome.exe'),
        path.join(dir, 'Microsoft/Edge/Application/msedge.exe')] : []
    }),
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(dir =>
      ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']
        .map(name => path.join(dir, name))),
  ]
  const found = candidates.find(file => fs.existsSync(file))
  if (!found) throw new Error('找不到 Chrome/Chromium/Edge，请设置 CHROME 为浏览器可执行文件的路径')
  return found
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill()
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
  try { await exited } finally { clearTimeout(timer) }
}

export function makeRuntime() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'house-tour-e2e-'))
  const site = path.join(tmp, 'site')
  let server, staticServer, chrome, disposed

  async function serveApp() {
    copyClient(site)
    writeTestAssets(path.join(site, 'models'))
    // 配套贴图不是可打开的模型，列表不能出现它。
    fs.copyFileSync(path.join(site, 'assets/favicon.png'), path.join(site, 'models/texture.png'))
    fs.copyFileSync(path.join(ROOT, 'serve.js'), path.join(site, 'serve.js'))
    fs.writeFileSync(path.join(site, 'package.json'), '{"type":"module"}')
    server = fork(path.join(site, 'serve.js'), [], {
      cwd: site, env: { ...process.env, HOST, PORT: '0', READ_ONLY: '0', ALLOW_LAN_UPLOADS: '0' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('本地测试服务未就绪')), 15000)
      server.once('error', err => { clearTimeout(timer); reject(err) })
      server.once('exit', code => { clearTimeout(timer); reject(new Error('本地测试服务已退出: ' + code)) })
      server.on('message', data => {
        if (data?.type !== 'listening' || !Number.isInteger(data.port) || !data.port) return
        clearTimeout(timer)
        resolve('http://' + HOST + ':' + data.port)
      })
    })
  }

  // 只模拟 Pages 的静态子路径，不提供 /_models、/_upload 或 SPA 回退。
  async function servePages(dist) {
    const root = dist ? path.resolve(dist) : site
    if (dist) verifyPages(root)
    else assemblePages(root)
    staticServer = http.createServer((req, res) => {
      const notFound = () => { res.writeHead(404); res.end() }
      if (!['GET', 'HEAD'].includes(req.method)) return notFound()
      try {
        const url = new URL(req.url, 'http://localhost')
        if (!url.pathname.startsWith(PREFIX)) return notFound()
        const rel = decodeURIComponent(url.pathname.slice(PREFIX.length)) || 'index.html'
        const file = path.resolve(root, rel)
        if (!file.startsWith(root + path.sep) || !fs.statSync(file).isFile()) return notFound()
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' })
        if (req.method === 'HEAD') return res.end()
        fs.createReadStream(file).on('error', () => res.destroy()).pipe(res)
      } catch { notFound() }
    })
    staticServer.listen(0, HOST)
    await once(staticServer, 'listening')
    return 'http://' + HOST + ':' + staticServer.address().port + PREFIX.slice(0, -1)
  }

  async function launchChrome() {
    const profile = path.join(tmp, 'profile')
    fs.mkdirSync(profile)
    const activePort = path.join(profile, 'DevToolsActivePort')
    chrome = spawn(findChrome(), [
      '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--disable-background-networking', '--window-size=1100,700',
      '--remote-debugging-address=' + HOST, '--remote-debugging-port=0',
      '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = '', launchError
    chrome.on('error', err => { launchError = err })
    chrome.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
    for (let i = 0; i < 150; i++) {
      if (launchError) throw launchError
      if (chrome.exitCode !== null || chrome.signalCode) throw new Error('Chrome 启动失败: ' + stderr)
      if (fs.existsSync(activePort)) {
        const [port, socket] = fs.readFileSync(activePort, 'utf8').trim().split(/\r?\n/)
        if (/^\d+$/.test(port) && socket?.startsWith('/devtools/browser/')) return 'ws://' + HOST + ':' + port + socket
      }
      await delay(100)
    }
    throw new Error('Chrome 调试端口未就绪: ' + stderr)
  }

  async function cleanup() {
    if (staticServer) { staticServer.close(); staticServer.closeAllConnections() }
    await Promise.all([stopChild(server), stopChild(chrome)])
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  }

  return { serveApp, servePages, launchChrome, close: () => (disposed ??= cleanup()) }
}
