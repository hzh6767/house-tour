// 小地图 / 户型缩略图。左边是俯视墙体，上面一个点表示你在哪、朝哪看。
// 两种数据源都能画：导入模型烘出来的栅格(wallGrid)，或户型图编辑器的墙段(walls)。

const DEG = 180 / Math.PI

export class Minimap {
  constructor(canvas, opts = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.plan = null
    this.rotation = 0 // 0 = 正北朝上
    this.rotateWithPlayer = opts.rotateWithPlayer ?? false
    this.padding = 16
    this.dpr = Math.min(globalThis.devicePixelRatio || 1, 2)
    this.onPick = null
    this._view = null
    this._rotUsed = 0
    this._bind()
  }

  _bind() {
    this.canvas.addEventListener('click', (e) => {
      if (e.shiftKey || !this.plan || !this.onPick) return
      const r = this.canvas.getBoundingClientRect()
      const p = this.screenToWorld(e.clientX - r.left, e.clientY - r.top)
      if (p) this.onPick(p)
    })
    this.canvas.style.cursor = 'crosshair'
  }

  setPlan(plan) {
    this.plan = plan
    this._view = null
    this._layer = null
  }

  resize() {
    const r = this.canvas.getBoundingClientRect()
    const w = Math.max(64, Math.round(r.width))
    const h = Math.max(64, Math.round(r.height))
    if (this.canvas.width !== w * this.dpr || this.canvas.height !== h * this.dpr) {
      this.canvas.width = w * this.dpr
      this.canvas.height = h * this.dpr
      this._view = null
    }
    return { w, h }
  }

  _computeView(w, h, rotating = false) {
    const b = this.plan.bounds
    const spanX = Math.max(b.maxX - b.minX, 0.001)
    const spanZ = Math.max(b.maxZ - b.minZ, 0.001)
    // 跟随模式预留对角线长度，转头时不裁掉角落，也不用反复缩放。
    const span = rotating ? Math.hypot(spanX, spanZ) : Math.max(spanX, spanZ)
    const k = (Math.min(w, h) - this.padding * 2) / span
    const cx = (b.minX + b.maxX) / 2
    const cz = (b.minZ + b.maxZ) / 2
    this._view = { k, cx, cz, w, h, rotating }
  }

  worldToScreen(x, z, rot = this._rotUsed) {
    const v = this._view
    if (!v) return [0, 0]
    const dx = x - v.cx
    const dz = z - v.cz
    const c = Math.cos(rot)
    const s = Math.sin(rot)
    const rx = dx * c - dz * s
    const rz = dx * s + dz * c
    return [v.w / 2 + rx * v.k, v.h / 2 + rz * v.k]
  }

  screenToWorld(px, py) {
    const v = this._view
    if (!v) return null
    const rot = this._rotUsed || 0
    const c = Math.cos(-rot)
    const s = Math.sin(-rot)
    let rx = (px - v.w / 2) / v.k
    let rz = (py - v.h / 2) / v.k
    const dx = rx * c - rz * s
    const dz = rx * s + rz * c
    return { x: v.cx + dx, z: v.cz + dz }
  }

  /**
   * @param {{x:number,z:number}} playerPos 脚底坐标
   * @param {number} yaw 玩家朝向（弧度，0 = 朝 -Z）
   */
  draw(playerPos, yaw, opts = {}) {
    const { w, h } = this.resize()
    const ctx = this.ctx
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    if (!this.plan) {
      this._drawEmpty(w, h)
      return
    }

    // 世界方向 (-sin(yaw), -cos(yaw)) 在屏幕中旋转 +yaw 后指向正上方。
    const rotating = !!(this.rotateWithPlayer || opts.rotate)
    const rot = rotating ? yaw : 0
    this._rotUsed = rot
    if (!this._view || this._view.w !== w || this._view.h !== h || this._view.rotating !== rotating) {
      this._computeView(w, h, rotating)
    }

    // 背景
    ctx.fillStyle = 'rgba(8,12,17,0.55)'
    ctx.fillRect(0, 0, w, h)

    this._drawWalls(ctx, rot)

    // 玩家
    const [px, py] = this.worldToScreen(playerPos.x, playerPos.z, rot)
    const dirX = -Math.sin(yaw)
    const dirZ = -Math.cos(yaw)
    const c = Math.cos(rot)
    const s = Math.sin(rot)
    const ang = Math.atan2(dirX * s + dirZ * c, dirX * c - dirZ * s)

    // 视野扇形
    const fov = (opts.fov || 72) / DEG
    const rCone = Math.min(w, h) * 0.22
    const grad = ctx.createRadialGradient(px, py, 0, px, py, rCone)
    grad.addColorStop(0, 'rgba(110,160,255,0.55)')
    grad.addColorStop(1, 'rgba(110,160,255,0)')
    ctx.beginPath()
    ctx.moveTo(px, py)
    ctx.arc(px, py, rCone, ang - fov / 2, ang + fov / 2)
    ctx.closePath()
    ctx.fillStyle = grad
    ctx.fill()

    // 点
    ctx.beginPath()
    ctx.arc(px, py, 5.5, 0, Math.PI * 2)
    ctx.fillStyle = '#4f8bff'
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = '#fff'
    ctx.stroke()

    // 指北针
    ctx.save()
    ctx.translate(w - 20, 20)
    ctx.rotate(rot)
    ctx.fillStyle = 'rgba(255,255,255,0.65)'
    ctx.beginPath()
    ctx.moveTo(0, -8)
    ctx.lineTo(4.5, 6)
    ctx.lineTo(0, 3)
    ctx.lineTo(-4.5, 6)
    ctx.closePath()
    ctx.fill()
    ctx.restore()

    // 比例尺
    if (this._view) {
      const meters = niceScale((w * 0.42) / this._view.k)
      const px2 = meters * this._view.k
      ctx.strokeStyle = 'rgba(255,255,255,0.5)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(14, h - 16)
      ctx.lineTo(14 + px2, h - 16)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(14, h - 20)
      ctx.lineTo(14, h - 12)
      ctx.moveTo(14 + px2, h - 20)
      ctx.lineTo(14 + px2, h - 12)
      ctx.stroke()
      ctx.fillStyle = 'rgba(255,255,255,0.62)'
      ctx.font = '10px system-ui, sans-serif'
      ctx.textAlign = 'left'
      ctx.fillText(`${meters} m`, 14, h - 22)
    }
  }

  _drawEmpty(w, h) {
    const ctx = this.ctx
    ctx.fillStyle = 'rgba(12,16,22,0.6)'
    ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = 'rgba(150,165,185,0.55)'
    ctx.font = '11px system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('暂无平面数据', w / 2, h / 2 + 4)
  }

  // 模型烘好的栅格在下一次 setPlan 前不会改变。把占用格投影到小地图
  // 分辨率，合并到同一像素的细墙仍然可见。转头只需旋转这张小图。
  _gridLayer(grid, width, height) {
    const cols = Math.min(grid.w, Math.max(1, Math.ceil(width)))
    const rows = Math.min(grid.h, Math.max(1, Math.ceil(height)))
    if (this._layer?.width === cols && this._layer.height === rows) return this._layer
    const canvas = document.createElement('canvas')
    canvas.width = cols
    canvas.height = rows
    const ctx = canvas.getContext('2d')
    const pixels = ctx.createImageData(cols, rows)
    for (let z = 0; z < grid.h; z++) {
      const row = Math.floor((z + 0.5) * rows / grid.h) * cols
      const offset = z * grid.w
      for (let x = 0; x < grid.w; x++) {
        if (!grid.data[offset + x]) continue
        const i = 4 * (row + Math.floor((x + 0.5) * cols / grid.w))
        pixels.data[i] = 214
        pixels.data[i + 1] = 228
        pixels.data[i + 2] = 246
        pixels.data[i + 3] = 209
      }
    }
    ctx.putImageData(pixels, 0, 0)
    this._layer = canvas
    return canvas
  }

  _drawWalls(ctx, rot) {
    const plan = this.plan
    const v = this._view
    if (!v) return

    ctx.save()
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'

    // 1) 栅格（导入的模型）
    if (plan.wallGrid?.data) {
      const g = plan.wallGrid
      const width = g.w * g.cell * v.k
      const height = g.h * g.cell * v.k
      const layer = this._gridLayer(g, width, height)
      ctx.save()
      ctx.translate(v.w / 2, v.h / 2)
      ctx.rotate(rot)
      // 斜向旋转单像素细墙时，最近邻采样有可能完全跳过它。
      ctx.imageSmoothingEnabled = rot !== 0 || width < layer.width || height < layer.height
      ctx.drawImage(layer,
        (plan.bounds.minX - v.cx) * v.k, (plan.bounds.minZ - v.cz) * v.k,
        width, height)
      ctx.restore()
    }

    // 2) 墙段（户型图）
    if (plan.walls && plan.walls.length) {
      for (const w of plan.walls) {
        const list = w.parts || [w]
        for (const part of list) {
          const t = Math.max(part.t || w.t || 0.12, 0.05) * v.k
          ctx.strokeStyle = 'rgba(226,235,248,0.9)'
          ctx.lineWidth = t
          ctx.beginPath()
          const [ax, ay] = this.worldToScreen(part.ax, part.az, rot)
          const [bx, by] = this.worldToScreen(part.bx, part.bz, rot)
          ctx.moveTo(ax, ay)
          ctx.lineTo(bx, by)
          ctx.stroke()
        }
      }
      // 门洞用底色缺口表示
      ctx.strokeStyle = 'rgba(10,15,21,0.95)'
      for (const w of plan.walls) {
        for (const o of w.openings || []) {
          if (o.type !== 'door') continue
          const len = Math.hypot(w.bx - w.ax, w.bz - w.az) || 1
          const ux = (w.bx - w.ax) / len
          const uz = (w.bz - w.az) / len
          const cx = w.ax + ux * o.c
          const cz = w.az + uz * o.c
          const half = o.w / 2
          ctx.lineWidth = Math.max(1.5, (w.t || 0.12) * v.k + 1.5)
          ctx.beginPath()
          const [x1, y1] = this.worldToScreen(cx - ux * half, cz - uz * half, rot)
          const [x2, y2] = this.worldToScreen(cx + ux * half, cz + uz * half, rot)
          ctx.moveTo(x1, y1)
          ctx.lineTo(x2, y2)
          ctx.stroke()
        }
      }
    }

    ctx.restore()
  }

  /** 让整张图刚好装进视口 */
  fit() {
    this._view = null
  }
}

export function niceScale(meters) {
  if (!Number.isFinite(meters) || meters <= 0) return 0
  const unit = 10 ** Math.floor(Math.log10(meters))
  const step = meters >= 5 * unit ? 5 : meters >= 2 * unit ? 2 : 1
  return Number((step * unit).toPrecision(3))
}

/** 由户型墙段生成小地图数据 */
export function planFromWalls(walls, bounds) {
  return {
    walls,
    bounds: bounds || boundsOfWalls(walls),
  }
}

export function boundsOfWalls(walls) {
  let minX = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxZ = -Infinity
  for (const w of walls) {
    const half = (w.t || 0.12) / 2
    for (const [x, z] of [
      [w.ax, w.az],
      [w.bx, w.bz],
    ]) {
      minX = Math.min(minX, x - half)
      maxX = Math.max(maxX, x + half)
      minZ = Math.min(minZ, z - half)
      maxZ = Math.max(maxZ, z + half)
    }
  }
  if (!isFinite(minX)) return { minX: -5, minZ: -5, maxX: 5, maxZ: 5 }
  return { minX, minZ, maxX, maxZ }
}

/** 由烘出来的墙体栅格生成小地图数据 */
export function planFromGrid(grid, bounds) {
  return { wallGrid: grid, bounds }
}
