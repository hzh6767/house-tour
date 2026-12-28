import test from 'node:test'
import assert from 'node:assert/strict'
import { PlanHistory } from '../src/plan-history.js'
import { Minimap, niceScale } from '../src/minimap.js'
import { recalibrate, openingCenter, openingsFit, joinWalls, appendWall, areaLabel, interiorCenter } from '../src/plan-geometry.js'

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, a + ' != ' + b)
const wall = (ax, az, bx, bz, openings = []) => ({ ax, az, bx, bz, t: 6.72, openings })
const door = (c, w) => ({ type: 'door', c, w })
const makePlan = () => ({
  ppm: 56, wallThickness: 6.72, doorWidth: 50.4, walls: [
    wall(100, 100, 500, 100, [door(200, 50.4)]),
    wall(500, 100, 500, 400, [{ type: 'window', c: 160, w: 56, sill: 0.9, head: 2.3 }]),
  ],
})

test('标定后保持描线位置、洞口中心与实际门宽，反复标定可以还原', () => {
  const plan = makePlan()
  const next = recalibrate(plan, 400, 4)
  assert.equal(next.ppm, 100)
  near((next.walls[0].bx - next.walls[0].ax) / next.ppm, 4)
  near((next.walls[1].bz - next.walls[1].az) / next.ppm, 3)
  near(next.walls[0].openings[0].c, 200)
  near(next.walls[0].openings[0].w / next.ppm, 0.9)
  near(next.walls[1].openings[0].w / next.ppm, 1)
  near(next.walls[1].openings[0].sill, 0.9)
  near(next.walls[0].t / next.ppm, 0.12)
  const prior = recalibrate(next, 560, 10)
  near(prior.walls[1].t, 6.72)
  assert.deepEqual(plan, makePlan())
  const empty = recalibrate({ ...plan, walls: [] }, 400, 4)
  near(empty.doorWidth, 90)
  near(empty.wallThickness, 12)
})

test('标定信息错误或导致门窗冲突时，原稿保持不变', () => {
  const plan = makePlan()
  for (const args of [[7, 1], [100, 0], [100, NaN], [8, 100], [5001, 1], [400, 0.5]]) {
    assert.throws(() => recalibrate(plan, ...args))
  }
  assert.deepEqual(plan, makePlan())
  plan.walls[0].openings.push(door(260, 50.4))
  assert.throws(() => recalibrate(plan, 400, 4), /第 1 段墙/)
  assert.equal(plan.walls[0].openings[1].w, 50.4)
})

test('相接的斜墙、折角、反向重合墙不能被拉直或合并', () => {
  const w = wall(0, 0, 100, 50)
  assert.equal(joinWalls(w, wall(0, 0, -100, 50)), null)
  assert.equal(joinWalls(w, wall(0, 0, 0, -100)), null)
  assert.equal(joinWalls(w, wall(100, 50, 0, 0)), null)
  assert.equal(joinWalls(w, { ...wall(100, 50, 200, 100), t: 7 }), null)
  assert.equal(joinWalls(w, wall(100, 50, 200, 100.1)), null)
})

test('任意方向拼接保留门洞的世界坐标和宽度', () => {
  const point = (w, o) => {
    const t = o.c / Math.hypot(w.bx - w.ax, w.bz - w.az)
    return [w.ax + (w.bx - w.ax) * t, w.az + (w.bz - w.az) * t]
  }
  for (const [dx, dz] of [[60, 80], [100, 0], [0, -100], [-80, 60]]) {
    for (const reverseA of [false, true]) for (const reverseB of [false, true]) {
      const a = (reverseA ? wall(dx, dz, 0, 0) : wall(0, 0, dx, dz))
      const b = (reverseB ? wall(3*dx, 3*dz, dx, dz) : wall(dx, dz, 3*dx, 3*dz))
      a.openings = [door(20, 20)]
      b.openings = [door(130, 64)]
      const merged = joinWalls(a, b)
      assert.ok(openingsFit(merged))
      assert.equal(merged.openings.length, 2)
      for (const original of [a,b]) {
        const hole = original.openings[0]
        const expected = point(original, hole)
        const actual = point(merged, merged.openings.find(o => o.w === hole.w))
        actual.forEach((v,i) => near(v, expected[i]))
      }
    }
  }
  const existing = [wall(0,0,20,0),wall(40,0,60,0)]
  assert.equal(appendWall(existing,wall(20,0,40,0)).length,1)
  assert.equal(existing.length,2)
})

test('寻找最近空位时不改变门宽，留出墙端和相邻洞口间距', () => {
  const w = wall(0, 0, 300, 0, [door(235,90)])
  near(openingCenter(w,235,90,100),135)
  near(openingCenter(w,0,90,100),55)
  w.openings.push(door(135,90))
  assert.equal(openingCenter(w,235,90,100),null)
  assert.equal(openingCenter(wall(0,0,109,0),0,90,100),null)
  near(openingCenter(wall(0,0,110,0),0,90,100),55)
  assert.ok(openingsFit(w))
  assert.ok(!openingsFit(wall(0,0,300,0,[door(235,90),door(255,90)])))
})

test('面积提示仅按内部栅格计算，敞开的房间不报告面积', () => {
  const slab = { grid: {cell: 0.04}, interiorTiles: 7200, bounds: { maxX: 120, maxZ: 30 } }
  assert.match(areaLabel(slab),/约 11.5 ㎡/)
  assert.doesNotMatch(areaLabel({...slab, interiorTiles: 0}), /㎡/)
})

test('连续滑动只占一步，撤销后新操作使旧重做失效', () => {
  const history = new PlanHistory()
  const p = makePlan()
  for (const px of [8, 9, 10, 11, 12]) {
    history.record(p, { field: 't' })
    p.wallThickness = px
    for (const w of p.walls) w.t = px
  }
  history.finish()
  assert.equal(history.length, 1)
  assert.ok(history.restore(p))
  near(p.walls[0].t, 6.72)
  assert.ok(history.restore(p, true))
  near(p.walls[1].t, 12)
  assert.ok(history.restore(p))
  history.record(p)
  p.walls = []
  assert.equal(history.restore(p, true), false)
  assert.deepEqual(p.walls, [])
})

test('底图和视图随换图还原，普通撤销保留当前缩放', () => {
  const p = makePlan()
  const original = { width: 4096, height: 1365 }
  p.image = original
  p.view = { x: 100, z: 80, k: 2 }
  const history = new PlanHistory()
  history.record(p, { includeView: true })
  p.image = null
  p.view.k = 1
  history.restore(p)
  assert.equal(p.image, original)
  assert.equal(p.view.k, 2)
  history.record(p)
  p.view.k = 3
  history.restore(p)
  assert.equal(p.view.k, 3)
  for (let i = 0; i < 80; i++) {
    history.record(p)
    p.wallHeight = 2 + i / 100
  }
  assert.equal(history.length, 60)
  history.clear()
  assert.equal(history.restore(p), false)
  assert.equal(history.restore(p,true), false)
})

test('选在最大净空的中心，凹户型避开室外，空掩膜不产生落点', () => {
  assert.equal(interiorCenter([0,0,0,0],2,2),null)
  assert.deepEqual(interiorCenter(new Uint8Array(60).fill(1),10,6),{gx:5,gz:3})
  const mask = [
    1,1,1,1,1,1,1,
    1,1,1,0,0,0,0,
    1,1,1,0,0,0,0,
    1,1,1,0,0,0,0,
    1,1,1,0,0,0,0,
  ]
  assert.deepEqual(interiorCenter(mask,7,5),{gx:1.5,gz:2.5})
})

test('跟随小地图时正前方始终朝上，旋转后点位可逆且图角不会裁掉', () => {
  const ops = []
  const context = new Proxy({
    createRadialGradient() { return { addColorStop() {} } },
    rotate(angle) { ops.push(angle) },
  }, { get(obj, key) { return obj[key] || (() => {}) } })
  const canvas = {
    style: {}, getContext() { return context }, addEventListener() {},
    getBoundingClientRect() { return { width: 124, height: 124 } },
  }
  const map = new Minimap(canvas, { rotateWithPlayer: true })
  map.setPlan({ bounds: { minX:-3, minZ:-1, maxX:1, maxZ:2 }, walls:[] })
  for (let n = -180; n <= 180; n++) {
    const yaw = n * Math.PI / 180
    map.draw({x:-1,z:0.5},yaw)
    const [x, y] = map.worldToScreen(-1-Math.sin(yaw),0.5-Math.cos(yaw))
    near(x,62)
    assert.ok(y < 62)
    near(ops.at(-1),yaw)
    for (const x of [-3,1]) for (const z of [-1,2]) {
      const screen = map.worldToScreen(x,z)
      assert.ok(screen.every(value => value >= 15.99 && value <= 108.01))
      const point = map.screenToWorld(...screen)
      near(point.x,x)
      near(point.z,z)
    }
  }
  map.rotateWithPlayer = false
  map.draw({x:-1,z:0.5}, Math.PI / 2)
  near(map.worldToScreen(-3,0.5)[0],16)
})

test('选择不超过可用宽度的 1、2 或 5 倍比例尺', () => {
  for (const [value,expected] of [[0.29,0.2],[2.01,2],[4.9,2],[5,5],[103,100],[0,0]]) {
    assert.equal(niceScale(value),expected)
  }
})
