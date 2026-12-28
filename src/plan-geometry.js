// 户型编辑坐标均用底图像素。只有竖直尺寸（墙高、窗台和过梁）始终用米。
const EPS = 1e-7
const length = (w) => Math.hypot(w.bx - w.ax, w.bz - w.az)

/** 校验以 A 端为起点的洞口区间。保留原数组的顺序。 */
export function openingsFit(wall) {
  let end = 0
  const len = length(wall)
  for (const { c, w } of [...(wall.openings || [])].sort((a, b) => a.c - b.c)) {
    if (!Number.isFinite(c) || !Number.isFinite(w) || w <= 0 ||
        c - w / 2 < end - EPS || c + w / 2 > len + EPS) return false
    end = c + w / 2
  }
  return true
}

/** 改比例尺不移动描线和门窗中心。墙厚、门窗宽度是用户指定的实际米数。 */
export function recalibrate(plan, px, meters) {
  if (!Number.isFinite(px) || px < 8) throw new Error('两点太近，请重新点选相距至少 8 像素的两点')
  if (!Number.isFinite(meters) || meters < 0.1 || meters > 100) {
    throw new Error('请填写 0.1 到 100 米之间的实际距离')
  }
  const ppm = px / meters
  if (ppm < 1 || ppm > 5000) throw new Error('比例超出范围，请核对距离和单位')
  const factor = ppm / plan.ppm
  const walls = plan.walls.map((wall, i) => {
    const updated = {
      ...wall,
      t: (wall.t || plan.wallThickness) * factor,
      openings: (wall.openings || []).map((o) => ({ ...o, w: o.w * factor })),
    }
    if (!openingsFit(updated)) {
      throw new Error('第 ' + (i + 1) + ' 段墙的门窗将重叠或越界，请先调整洞口或核对标定距离')
    }
    return updated
  })
  return {
    walls, ppm, calibrated: true,
    wallThickness: plan.wallThickness * factor,
    doorWidth: plan.doorWidth * factor,
  }
}

/**
 * 在所有空白段里选择离点击位置最近的洞口中心。墙端和相邻洞口各留 10 cm。
 * 不缩小用户设置的洞宽，整段都放不下时返回 null。
 */
export function openingCenter(wall, target, width, ppm) {
  const margin = 0.1 * ppm
  const half = width / 2
  let start = margin
  let best = null
  let distance = Infinity
  const offer = (end) => {
    if (end - start < width - EPS) return
    const position = Math.max(start + half, Math.min(end - half, target))
    const delta = Math.abs(target - position)
    if (delta < distance) {
      best = position
      distance = delta
    }
  }
  const len = length(wall)
  for (const { c, w } of [...(wall.openings || [])].sort((a, b) => a.c - b.c)) {
    offer(Math.min(len - margin, c - w / 2 - margin))
    start = Math.max(start, c + w / 2 + margin)
  }
  offer(len - margin)
  return best
}

/** 只有两段共用端点、方向相反且确实共线时才合并。保留两端坐标，不拉直斜墙。 */
export function joinWalls(a, b) {
  if (Math.abs(a.t - b.t) > EPS) return null
  const la = length(a)
  const lb = length(b)
  if (!la || !lb) return null
  for (const ai of [0, 1]) {
    const x = ai ? a.bx : a.ax
    const z = ai ? a.bz : a.az
    for (const bi of [0, 1]) {
      if (Math.abs(x - (bi ? b.bx : b.ax)) > EPS ||
          Math.abs(z - (bi ? b.bz : b.az)) > EPS) continue
      const ax = ai ? a.ax : a.bx
      const az = ai ? a.az : a.bz
      const bx = bi ? b.ax : b.bx
      const bz = bi ? b.az : b.bz
      const dot = (ax - x) * (bx - x) + (az - z) * (bz - z)
      const cross = (ax - x) * (bz - z) - (az - z) * (bx - x)
      if (dot >= 0 || Math.abs(cross) > EPS * Math.min(la, lb)) continue
      // 新墙从 a 的外端指向 b 的外端。反向的洞口距离随各自的墙长翻转。
      const openings = [
        ...(a.openings || []).map((o) => ({ ...o, c: ai ? o.c : la - o.c })),
        ...(b.openings || []).map((o) => ({ ...o, c: la + (bi ? lb - o.c : o.c) })),
      ].sort((u, v) => u.c - v.c)
      return { ...a, ax, az, bx, bz, openings }
    }
  }
  return null
}

/** 只尝试扩展新墙，避免每画一笔就重新比较所有旧墙对。 */
export function appendWall(walls, input) {
  let wall = input
  const kept = walls.slice()
  for (let i = 0; i < kept.length;) {
    const joined = joinWalls(wall, kept[i])
    if (joined) {
      kept.splice(i, 1)
      wall = joined
      i = 0
    } else i++
  }
  kept.push(wall)
  return kept
}

export function areaLabel(slab) {
  const cell = slab.grid?.cell
  return slab.interiorTiles > 0 && cell > 0
    ? '封闭区域约 ' + (slab.interiorTiles * cell * cell).toFixed(1) + ' ㎡'
    : '未检测到封闭区域，已铺临时地板'
}

/**
 * 在封闭掩膜里选出能容纳的最大正方形的中心。相同边长时靠近图心。
 * 返回的是连续网格坐标（格子正中在 i + 0.5 处）。一行动态规划即可。
 */
export function interiorCenter(mask, width, height) {
  const row = new Uint32Array(width + 1)
  let best = null
  let distance = Infinity
  let size = 0
  for (let z = 0; z < height; z++) {
    let upperLeft = 0
    for (let x = 0; x < width; x++) {
      const above = row[x + 1]
      const side = mask[z * width + x] ? 1 + Math.min(upperLeft, above, row[x]) : 0
      row[x + 1] = side
      upperLeft = above
      if (!side || side < size) continue
      const gx = x + 1 - side / 2
      const gz = z + 1 - side / 2
      const d = (gx - width / 2) ** 2 + (gz - height / 2) ** 2
      if (side > size || d < distance) {
        best = { gx, gz }
        size = side
        distance = d
      }
    }
  }
  return best
}
