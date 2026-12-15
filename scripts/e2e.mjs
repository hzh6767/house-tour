// Node.js >=22.4 + Chrome/Chromium/Edge（可用 CHROME 指定路径）。
// npm test: 专用的临时后端和模型；npm run test:pages: /house-tour/ 纯静态部署。
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeRuntime } from './test-runtime.mjs'

const pages = process.argv.includes('--pages')
const dist = process.argv.find(arg => arg.startsWith('--dist='))?.slice(7)
const runtime = makeRuntime()
let BASE

let fails = 0
let passes = 0
function check(name, cond, extra = '') {
  const ok = !!cond
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '   ' + extra : ''}`)
  if (ok) passes++
  else fails++
}

let ws
let msgId = 0
const pending = new Map()
const errors = []
const consoleErrors = []
let sessionId = null

function send(method, params = {}, sid = sessionId) {
  const id = ++msgId
  const msg = { id, method, params }
  if (sid) msg.sessionId = sid
  ws.send(JSON.stringify(msg))
  return new Promise((res, rej) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      rej(new Error('浏览器超时: ' + method))
    }, 90000)
    pending.set(id, { res, rej, method, timer })
  })
}

async function evaluate(expr, { awaitPromise = true } = {}) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise,
    returnByValue: true,
  })
  if (r.exceptionDetails) {
    const d = r.exceptionDetails
    throw new Error('页面异常: ' + (d.exception?.description || d.text || JSON.stringify(d)))
  }
  return r.result?.value
}

async function waitFor(expr, timeoutMs = 60000, label = expr) {
  const t0 = Date.now()
  for (;;) {
    let v
    try {
      v = await evaluate(expr)
    } catch (e) {
      if (ws.readyState !== WebSocket.OPEN) throw e
      v = undefined
    }
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时: ' + label)
    await sleep(200)
  }
}

async function main() {
  if (process.env.BASE) throw new Error('为保护已有模型，请取消 BASE；测试只使用独立的临时服务。')
  BASE = pages ? await runtime.servePages(dist) : await runtime.serveApp()
  console.log('隔离测试：' + BASE)
  ws = new WebSocket(await runtime.launchChrome())
  ws.onclose = () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.rej(new Error('浏览器已关闭: ' + p.method))
    }
    pending.clear()
  }
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = rej
  })
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id)
      clearTimeout(p.timer)
      pending.delete(m.id)
      if (m.error) p.rej(new Error(`${p.method}: ${m.error.message}`))
      else p.res(m.result)
      return
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails
      errors.push(d.exception?.description || d.text)
    }
    if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
      const text = m.params.args.map((a) => a.value ?? a.description ?? '').join(' ')
      // three 的材质编译 warning 之类也记下来，最后统一看
      consoleErrors.push(`[${m.params.type}] ${text}`)
    }
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null)
  const att = await send('Target.attachToTarget', { targetId, flatten: true }, null)
  sessionId = att.sessionId
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })

  /* ───────────── 1. 样板间 ───────────── */
  console.log('\n── 1. 样板间 (?s=1)')
  await send('Page.navigate', { url: `${BASE}/?s=1` })
  await waitFor('window.__tour && window.__tour.ready === true', 90000, '样板间就绪')
  const s1 = await evaluate(`(() => {
    const t = window.__tour
    const p = t.player.position
    return {
      name: document.getElementById('place-name').textContent,
      startHidden: document.getElementById('start').hidden,
      loadingHidden: document.getElementById('loading').hidden,
      minimapVisible: !document.getElementById('minimap-wrap').hidden,
      toolbarVisible: !document.getElementById('toolbar').hidden,
      meshes: t.collision.meshes.length,
      tris: t.collision.triangles,
      pos: [p.x, p.y, p.z],
      grounded: t.player.grounded,
      bvh: t.collision.meshes.filter(m => m.geometry.boundsTree).length,
      sceneChildren: t.sceneRoot.children.length,
      isTouch: document.getElementById('joystick').hidden === false,
    }
  })()`)
  check('场景名是样板间', s1.name.includes('样板间'), s1.name)
  check('启动页已隐藏，加载层已隐藏', s1.startHidden && s1.loadingHidden)
  check('工具条与小地图可见', s1.toolbarVisible && s1.minimapVisible)
  check('碰撞网格已收集', s1.meshes > 50, `meshes=${s1.meshes} tris=${s1.tris}`)
  check('BVH 已构建', s1.bvh === s1.meshes, `${s1.bvh}/${s1.meshes}`)
  check('出生点在客厅里 (5.4, 6.4)', Math.abs(s1.pos[0] - 5.4) < 0.5 && Math.abs(s1.pos[2] - 6.4) < 0.5, s1.pos.map((v) => v.toFixed(2)).join(', '))
  check('出生点脚底在地板上 (y≈0)', Math.abs(s1.pos[1]) < 0.08, `y=${s1.pos[1].toFixed(3)}`)
  check('桌面环境没有弹出摇杆', s1.isTouch === false)

  // 行走：面朝 -Z（yaw=0）走 2 秒，应当向北移动且不穿墙
  const walk = await evaluate(`(() => {
    const t = window.__tour, p = t.player
    p.enabled = true
    p.yaw = 0; p.pitch = 0
    p.position.set(5.4, 0, 6.4); p.velocity.set(0,0,0)
    const start = p.position.clone()
    p.keys.add('KeyW')
    for (let i = 0; i < 120; i++) p.update(1/60)   // 2 秒
    p.keys.delete('KeyW')
    const afterFree = p.position.clone()
    // 继续往北走 6 秒，会撞到 z=3.6 的横向内墙（客厅/卧室之间），门洞不在 x=5.4 处
    p.keys.add('KeyW')
    let blockedSeen = false
    for (let i = 0; i < 360; i++) { p.update(1/60); if (p.blocked) blockedSeen = true }
    p.keys.delete('KeyW')
    const afterWall = p.position.clone()
    return { start: [start.x, start.z], afterFree: [afterFree.x, afterFree.z], afterWall: [afterWall.x, afterWall.y, afterWall.z], blockedSeen, grounded: p.grounded }
  })()`)
  const dz = walk.start[1] - walk.afterFree[1]
  // 起点 z=6.4 朝北走，客厅/卧室之间的内墙在 z=3.6，玩家半径使其停在 z≈3.975，
  // 因此 2 秒内的可行进距离上限约 2.43 米 —— 原来的 3.5..6.6 假设前方是空地，
  // 在这张样板间地图里根本不可能达到。这里改为断言「撞到内墙前走完了这段距离」。
  check('按 W 向北移动到内墙前 (2s，上限约 2.43m)', dz > 2.2 && dz < 2.6, `Δz=${dz.toFixed(2)}`)
  check('x 基本不变', Math.abs(walk.afterFree[0] - walk.start[0]) < 0.05)
  check('撞到内墙被挡住', walk.blockedSeen === true)
  check('没有穿过 z=3.6 的墙 (停在墙南侧)', walk.afterWall[2] > 3.6 + 0.05 && walk.afterWall[2] < 4.4, `z=${walk.afterWall[2].toFixed(3)}`)
  check('撞墙后仍然站在地上', Math.abs(walk.afterWall[1]) < 0.08 && walk.grounded, `y=${walk.afterWall[1].toFixed(3)}`)

  // 穿门洞：主卧门在 x=1.9；从 (1.9, 4.5) 朝北走应能进入主卧 (z<3.6)
  const door = await evaluate(`(() => {
    const t = window.__tour, p = t.player
    p.yaw = 0; p.position.set(1.9, 0, 4.6); p.velocity.set(0,0,0)
    p.keys.add('KeyW')
    for (let i = 0; i < 240; i++) p.update(1/60)
    p.keys.delete('KeyW')
    return [p.position.x, p.position.y, p.position.z]
  })()`)
  check('能从门洞走进主卧 (z < 3.4)', door[2] < 3.4, `pos=(${door.map((v) => v.toFixed(2)).join(', ')})`)

  // 家具碰撞：客厅沙发在 (3.4, 4.75) 宽 2.3；从 (3.4, 6.0) 往北走应被沙发挡住
  const sofa = await evaluate(`(() => {
    const t = window.__tour, p = t.player
    p.yaw = 0; p.position.set(3.4, 0, 6.6); p.velocity.set(0,0,0)
    p.keys.add('KeyW')
    for (let i = 0; i < 240; i++) p.update(1/60)
    p.keys.delete('KeyW')
    return [p.position.x, p.position.z]
  })()`)
  check('被沙发挡住 (z 停在 5.2 以南)', sofa[1] > 5.15, `z=${sofa[1].toFixed(2)}`)

  // 小地图绘制一帧不报错
  const mm = await evaluate(`(() => {
    const t = window.__tour
    t.minimap.draw(t.player.position, t.player.yaw, { fov: 72 })
    const c = document.getElementById('minimap')
    const ctx = c.getContext('2d')
    const d = ctx.getImageData(0, 0, c.width, c.height).data
    let lit = 0
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) lit++
    return { w: c.width, h: c.height, lit, total: d.length / 4, plan: !!t.minimap.plan, walls: t.minimap.plan?.walls?.length }
  })()`)
  check('小地图有内容', mm.plan && mm.lit > mm.total * 0.3, `${mm.w}x${mm.h} lit=${mm.lit} walls=${mm.walls}`)

  // 渲染几帧，看 WebGL 有没有报错
  await evaluate(`new Promise(r => { let n = 0; const f = () => { window.__tour.frame(); if (++n < 5) requestAnimationFrame(f); else r(true) }; f() })`)
  const glErr = await evaluate(`window.__tour.renderer.getContext().getError()`)
  check('WebGL 无错误', glErr === 0, `getError=${glErr}`)

  if (pages) {
    await testKeyboardAndMap()
    check('静态版在项目子目录下实际渲染样板间', await evaluate(`
      location.pathname === '/house-tour/' && window.__tour.renderer.info.render.calls > 0
    `))
    check('静态版没有可用的后台上传按钮', await evaluate(`(() => {
      const upload = document.querySelector('[data-act="upload"]')
      return !upload || upload.hidden || upload.disabled
    })()`))
  }

  /* ───────────── 2. 导入 GLB（毫米单位） ───────────── */
  console.log('\n── 2. 导入 GLB（test-room.glb，毫米）')
  await evaluate(`window.__tour.loadUrl('models/test-room.glb')`, { awaitPromise: false })
  await waitFor(`window.__tour.ready && window.__tour.current && window.__tour.current.kind === 'model'`, 60000, 'GLB 就绪')
  // 等后台真正烘完小地图，而不是死等 1.5 秒。烘焙走 setTimeout(400) + requestIdleCallback，
  // 慢机器上 1.5 秒可能不够，之前这一项就是这样偶发失败的。改为轮询真实完成信号：
  // planFromGrid 返回 { wallGrid, bounds }，所以 plan.wallGrid 出现即为完成。
  await waitFor(`window.__tour.minimap && window.__tour.minimap.plan && window.__tour.minimap.plan.wallGrid`, 30000, '导入模型的小地图烘焙')
  const g = await evaluate(`(() => {
    const t = window.__tour, c = t.current, p = t.player
    // 量模型自己，不要量 t.collision.bounds —— 后者是「模型 + 半径 220 的外景地面」
    // 的并集，x/z 会被那个 440 直径的圆盘撑满（这就是曾经量出 440×2.83×440 的原因）。
    // loaded.bounds 由 loader 在居中落地后重算，min.y ≈ 0；loaded.size 是模型三轴尺寸。
    const b = c.loaded.bounds
    return {
      name: document.getElementById('place-name').textContent,
      autoScale: c.loaded.autoScale,
      size: [c.loaded.size.x, c.loaded.size.y, c.loaded.size.z],
      minY: b.min.y,
      pos: [p.position.x, p.position.y, p.position.z],
      grounded: p.grounded,
      meshes: t.collision.meshes.length,
      minimap: !document.getElementById('minimap-wrap').hidden,
      footprint: !!(t.minimap.plan && t.minimap.plan.wallGrid),
      tris: c.loaded.stats.triangles,
    }
  })()`)
  check('识别出毫米单位并缩放 0.001', Math.abs(g.autoScale - 0.001) < 1e-9, `autoScale=${g.autoScale}`)
  check('缩放后尺寸约 6×2.8×4 m', Math.abs(g.size[0] - 6) < 0.05 && Math.abs(g.size[2] - 4) < 0.05 && g.size[1] > 2.6 && g.size[1] < 2.9, g.size.map((v) => v.toFixed(2)).join('×'))
  check('模型落地 (min y ≈ 0)', Math.abs(g.minY) < 0.01, `minY=${g.minY.toFixed(4)}`)
  check('玩家站在地板上', g.pos[1] > 0.05 && g.pos[1] < 0.2, `y=${g.pos[1].toFixed(3)} (地板顶面在 0.1)`)
  check('玩家在房间内部', Math.abs(g.pos[0]) < 3 && Math.abs(g.pos[2]) < 2, `(${g.pos[0].toFixed(2)}, ${g.pos[2].toFixed(2)})`)
  check('导入模型自动烘出小地图', g.minimap && g.footprint)

  // 走向东墙门洞：门洞在原始 z=2000mm → 居中后 z=0，x=+3 处
  const g2 = await evaluate(`(() => {
    const t = window.__tour, p = t.player
    // 面朝 +X：相机朝向 (-sin yaw, -cos yaw) = (1, 0) → yaw = -PI/2
    // 起点不能取 (0,0)：那正是模型里那张 0.8×0.8 桌子的中心（make-test-assets.mjs
    // 的 box(2600,0,1600,3400,750,2400) 居中后占 x∈[-0.4,0.4]），玩家半径 0.32，
    // 会立刻停在 x = 0.4-0.32 = 0.08 —— 之前那次「走不出门洞」的假失败就是这个。
    // 改从 x=1.0 出发，已越过桌子东面(0.4)+半径(0.32)，正对空门洞。
    p.yaw = -Math.PI/2; p.position.set(1.0, p.position.y, 0); p.velocity.set(0,0,0)
    p.keys.add('KeyW')
    for (let i = 0; i < 300; i++) p.update(1/60)
    p.keys.delete('KeyW')
    const out = [p.position.x, p.position.z]
    // 再试撞墙：从 (0, -1.2) 朝 +X 走，门洞外应被挡
    p.position.set(0, p.position.y, -1.2); p.velocity.set(0,0,0)
    p.keys.add('KeyW'); let blocked=false
    for (let i = 0; i < 300; i++) { p.update(1/60); if (p.blocked) blocked = true }
    p.keys.delete('KeyW')
    return { throughDoor: out, wall: [p.position.x, p.position.z], blocked }
  })()`)
  check('能穿过导入模型的门洞走出去 (x > 3.1)', g2.throughDoor[0] > 3.1, `x=${g2.throughDoor[0].toFixed(2)}`)
  check('门洞之外的墙挡得住 (x < 2.95)', g2.blocked && g2.wall[0] < 2.95, `x=${g2.wall[0].toFixed(2)}`)

  // 桌子碰撞：桌子在原始 x 2600–3400, z 1600–2400 → 居中后 x -0.4..0.4, z -0.4..0.4，高 0.75
  const tbl = await evaluate(`(() => {
    const t = window.__tour, p = t.player
    p.yaw = 0; p.position.set(0, p.position.y, 1.6); p.velocity.set(0,0,0)
    p.keys.add('KeyW')
    for (let i = 0; i < 200; i++) p.update(1/60)
    p.keys.delete('KeyW')
    return [p.position.x, p.position.y, p.position.z]
  })()`)
  check('0.75m 高的桌子挡住玩家（不会被当成台阶）', tbl[2] > 0.6, `z=${tbl[2].toFixed(2)} y=${tbl[1].toFixed(2)}`)

  /* ───────────── 3. 导入 ZIP ───────────── */
  console.log('\n── 3. 导入 ZIP（test-room.zip，含中文目录）')
  await evaluate(`window.__tour.loadUrl('models/test-room.zip')`, { awaitPromise: false })
  await waitFor(`window.__tour.ready && window.__tour.current && window.__tour.current.loaded && window.__tour.current.loaded.archiveName`, 60000, 'ZIP 就绪')
  const z = await evaluate(`(() => { const c = window.__tour.current.loaded; return { entry: c.entry, contained: c.contained, autoScale: c.autoScale, tris: c.stats.triangles } })()`)
  check('从 zip 里挑到了 glb 入口', z.entry === '户型/test-room.glb', z.entry)
  check('zip 内文件数正确', z.contained === 2)
  check('zip 路径同样完成单位归一', Math.abs(z.autoScale - 0.001) < 1e-9)

  if (pages) {
    // 仅做静态浏览。禁止向纯静态发布包发送上传请求。
    summarize()
    await testNoWebGL()
    return
  }

  /* ───────────── 4. 本地文件路径（File 对象） ───────────── */
  console.log('\n── 4. 拖入本地文件（FileReader 路径）')
  await evaluate(`(async () => {
    const buf = await (await fetch('models/test-room.glb')).arrayBuffer()
    const f = new File([buf], '我的房子.glb')
    window.__tour.loadFiles([f])
    return true
  })()`)
  await waitFor(`window.__tour.ready && document.getElementById('place-name').textContent === '我的房子'`, 60000, '本地文件就绪')
  check('本地文件载入并以文件名命名', true)

  /* ───────────── 5. 户型图生成 ───────────── */
  console.log('\n── 5. 户型图 → 3D')
  await evaluate(`(() => {
    const walls = [
      { ax: 0, az: 0, bx: 5, bz: 0, t: 0.12, openings: [{ type: 'window', c: 2.5, w: 1.4, sill: 0.9, head: 2.3 }] },
      { ax: 5, az: 0, bx: 5, bz: 4, t: 0.12, openings: [] },
      { ax: 5, az: 4, bx: 0, bz: 4, t: 0.12, openings: [{ type: 'door', c: 2.5, w: 0.9 }] },
      { ax: 0, az: 4, bx: 0, bz: 0, t: 0.12, openings: [] },
    ]
    window.__tour.buildFromPlan(walls, { height: 2.7, name: '测试户型' })
    return true
  })()`)
  await waitFor(`window.__tour.ready && window.__tour.current && window.__tour.current.kind === 'plan'`, 60000, '户型就绪')
  const pl = await evaluate(`(() => {
    const t = window.__tour, p = t.player
    let floors = 0, ceilings = 0, glass = 0
    t.sceneRoot.traverse(o => { if (o.userData.isCeiling) ceilings++; if (o.material && o.material.transparent) glass++ })
    return { pos: [p.position.x, p.position.y, p.position.z], grounded: p.grounded, meshes: t.collision.meshes.length, ceilings, glass, name: document.getElementById('place-name').textContent, minimap: !document.getElementById('minimap-wrap').hidden }
  })()`)
  check('户型已生成并命名', pl.name === '测试户型', pl.name)
  check('出生点在房间内', pl.pos[0] > 0.3 && pl.pos[0] < 4.7 && pl.pos[2] > 0.3 && pl.pos[2] < 3.7, pl.pos.map((v) => v.toFixed(2)).join(', '))
  check('站在地板上', Math.abs(pl.pos[1]) < 0.08, `y=${pl.pos[1].toFixed(3)}`)
  check('生成了天花板和窗玻璃', pl.ceilings >= 1 && pl.glass >= 1, `ceilings=${pl.ceilings} glass=${pl.glass}`)
  check('小地图可见', pl.minimap)
  const plDoor = await evaluate(`(() => {
    const p = window.__tour.player
    // 门在南墙 (z=4) x=2.5；面朝 +Z → yaw = PI
    p.yaw = Math.PI; p.position.set(2.5, 0, 2.5); p.velocity.set(0,0,0)
    p.keys.add('KeyW'); for (let i = 0; i < 240; i++) p.update(1/60); p.keys.delete('KeyW')
    const a = [p.position.x, p.position.z]
    // 窗不能穿：北墙 z=0 x=2.5，面朝 -Z
    p.yaw = 0; p.position.set(2.5, 0, 1.5); p.velocity.set(0,0,0)
    p.keys.add('KeyW'); for (let i = 0; i < 240; i++) p.update(1/60); p.keys.delete('KeyW')
    return { door: a, win: [p.position.x, p.position.z] }
  })()`)
  check('能从门洞走出去 (z > 4.1)', plDoor.door[1] > 4.1, `z=${plDoor.door[1].toFixed(2)}`)
  check('窗户挡住（窗台墙）(z > 0.3)', plDoor.win[1] > 0.3, `z=${plDoor.win[1].toFixed(2)}`)

  /* ───────────── 6. 分享链接 round-trip ───────────── */
  console.log('\n── 6. 标定与户型分享链接')
  await testCalibration()
  const share = await evaluate(`(() => {
    const t = window.__tour
    t.plan.walls = [{ ax: 0, az: 0, bx: 280, bz: 0, t: 7, openings: [{ type: 'door', c: 140, w: 50 }] }, { ax: 280, az: 0, bx: 280, bz: 224, t: 7, openings: [] }]
    t.plan.ppm = 56
    return t.plan.toShareString()
  })()`)
  check('生成了分享串', typeof share === 'string' && share.length > 20, `len=${share.length}`)
  await send('Page.navigate', { url: `${BASE}/?p=${share}` })
  await waitFor(`window.__tour && window.__tour.ready && window.__tour.current && window.__tour.current.kind === 'plan'`, 60000, '分享链接载入')
  const shared = await evaluate(`(() => { const w = window.__tour.current.walls; return { n: w.length, len: Math.hypot(w[0].bx - w[0].ax, w[0].bz - w[0].az), door: w[0].openings[0].w } })()`)
  check('分享链接还原了墙段 (280px/56 = 5m)', shared.n === 2 && Math.abs(shared.len - 5) < 0.01 && Math.abs(shared.door - 50 / 56) < 0.01, JSON.stringify(shared))

  /* ───────────── 7. 服务器接口 ───────────── */
  console.log('\n── 7. 服务器接口')
  const list = await evaluate(`fetch('/_models').then(r => r.json())`)
  check('/_models 列出了测试模型', list.models.some((m) => m.name === 'test-room.glb'), list.models.map((m) => m.name).join(', '))
  check('列表忽略配套贴图', !list.models.some(m => m.name === 'texture.png'))
  const uploadName = 'e2e-' + randomUUID() + '.glb'
  const up = await evaluate(`(async () => {
    const r = await fetch('/_upload?name=' + encodeURIComponent('../evil.glb'), { method: 'POST', body: new Blob([new Uint8Array(8)]) })
    const r2 = await fetch('/_upload?name=' + encodeURIComponent(${JSON.stringify(uploadName)}), { method: 'POST', body: await (await fetch('models/test-room.glb')).blob() })
    const j = await r2.json()
    const r3 = await fetch('/_upload?name=notes.exe', { method: 'POST', body: new Blob([new Uint8Array(8)]) })
    const dup = await fetch('/_upload?name=' + encodeURIComponent(${JSON.stringify(uploadName)}), {
      method: 'POST', body: new Blob([new Uint8Array(8)])
    })
    const saved = await (await fetch(j.url)).arrayBuffer()
    const source = await (await fetch('models/test-room.glb')).arrayBuffer()
    const bytes = new Uint8Array(source)
    const unchanged = saved.byteLength === bytes.length && new Uint8Array(saved).every((v, i) => v === bytes[i])
    return { traversal: r.status, ok: r2.status, url: j.url, badExt: r3.status, duplicate: dup.status, unchanged }
  })()`)
  check('上传拒绝路径穿越', up.traversal === 400, `status=${up.traversal}`)
  check('上传拒绝不支持的扩展名', up.badExt === 400, `status=${up.badExt}`)
  check('正常上传成功', up.ok === 200 && up.url === 'models/' + uploadName, `status=${up.ok} url=${up.url}`)
  check('拒绝覆盖已有模型且保留原文件', up.duplicate === 409 && up.unchanged, `status=${up.duplicate}`)
  const range = await evaluate(`fetch('models/test-room.glb', { headers: { Range: 'bytes=0-99' } }).then(r => ({ status: r.status, len: r.headers.get('content-length'), cr: r.headers.get('content-range') }))`)
  check('Range 请求返回 206', range.status === 206 && range.len === '100', JSON.stringify(range))

  summarize()
}

async function testKeyboardAndMap() {
  // 用真实的按键事件检测空格是否被漫游控制误吞、Esc 是否把焦点还给打开者。
  await evaluate(`document.querySelector('[data-act="menu"]').focus()`)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
  }
  const opened = await evaluate(`!document.getElementById('menu').hidden`)
  check('聚焦设置按钮时空格打开面板', opened)
  if (!opened) await evaluate(`document.querySelector('[data-act="menu"]').click()`)
  await evaluate(`document.getElementById('s-speed').focus()`)
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
  check('滑块聚焦时 Esc 关闭设置并还原焦点', await evaluate(`
    document.getElementById('menu').hidden && document.activeElement.dataset.act === 'menu'
  `))
  check('Shift 点击小地图只缩放，不改变坐标', await evaluate(`(() => {
    const p = window.__tour.player.position
    const before = p.clone()
    const map = document.getElementById('minimap')
    const r = map.getBoundingClientRect()
    const click = () => map.dispatchEvent(new MouseEvent('click', {
      shiftKey: true, bubbles: true, clientX: r.left + r.width * 0.3, clientY: r.top + r.height * 0.7
    }))
    click()
    const ok = document.getElementById('minimap-wrap').classList.contains('big') && p.equals(before)
    click()
    return ok && p.equals(before)
  })()`))
}

async function testCalibration() {
  const result = await evaluate(`(() => {
    const t = window.__tour, pe = t.plan
    t.openPlanEditor()
    pe.walls = [{ ax: 0, az: 0, bx: 336, bz: 0, t: 0.12 * 56, openings: [] }]
    pe.calib = { a: { x: 0, z: 0 }, b: { x: 336, z: 0 } }
    document.getElementById('pe-calb').value = '3'
    document.querySelector('[data-pe="calib-apply"]').click()
    const [w] = pe.toWalls()
    const span = pe.walls[0].bx - pe.walls[0].ax
    document.querySelector('[data-pe="undo"]').click()
    const restored = pe.ppm === 56 && pe.walls[0].bx === 336
    t.closePlanEditor()
    return { span, meters: w.bx - w.ax, restored }
  })()`)
  check('标定按钮保留 336px 描线并正确换算为 3m', result.span === 336 && result.meters === 3, JSON.stringify(result))
  check('撤销同时还原标定比例和原始描线', result.restored)
}

// 结束正常路径检查后在新页面模拟 WebGL2 不可用。这里预期 Three 会报告上下文失败。
async function testNoWebGL() {
  console.log('\n── 4. 禁用 WebGL 后的提示和恢复')
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `const get = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type.includes('webgl') ? null : get.call(this, type, ...args)
      }`,
  })
  await send('Page.navigate', { url: BASE + '/?s=1&test=no-webgl' })
  await waitFor(`document.getElementById('startup-error')?.getClientRects().length`, 60000, 'WebGL 失败提示')
  check('WebGL 不可用时给出原因和重试入口', await evaluate(`(() => {
    const error = document.getElementById('startup-error')
    return /WebGL/i.test(error.innerText) && !!document.getElementById('startup-retry')?.getClientRects().length
  })()`))
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  await evaluate(`document.getElementById('startup-retry').click()`)
  await waitFor('window.__tour?.ready && window.__tour?.current?.kind === "sample"', 90000, '重试进入样板间')
  check('恢复 WebGL 后可重试打开样板间', true)
}

function summarize() {
  const realErrors = errors.filter((e) => !/ResizeObserver|GPU stall/.test(e))
  const realConsole = consoleErrors.filter((e) => !/GPU stall|THREE\.WebGLRenderer: Context Lost|Fontconfig/.test(e))
  check('页面没有未捕获异常', realErrors.length === 0, realErrors.slice(0, 3).join(' | '))
  check('console 没有 error 级输出', realConsole.filter((e) => e.startsWith('[error]')).length === 0, realConsole.filter((e) => e.startsWith('[error]')).slice(0, 3).join(' | '))
  if (realConsole.length) {
    console.log('\nconsole 输出（含 warning）:')
    for (const c of realConsole.slice(0, 12)) console.log('   ' + c.slice(0, 220))
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    try { await runtime.close() } finally { process.exit(1) }
  })
}

try {
  await main()
} catch (e) {
  console.error('\nE2E 中断:', e.message)
  if (errors.length) console.error('页面异常:', errors.slice(0, 5))
  if (consoleErrors.length) console.error('浏览器日志:', consoleErrors.slice(-5))
  fails++
} finally {
  ws?.close()
  await runtime.close()
  console.log(`\n${passes} passed, ${fails} failed`)
  process.exitCode = fails ? 1 : 0
}
