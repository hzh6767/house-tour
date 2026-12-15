// node --test scripts/roaming.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { CollisionWorld, initCollisionBackend } from '../src/collision.js'
import { Player } from '../src/player.js'
import { Minimap } from '../src/minimap.js'
import { Environment } from '../src/env.js'

function stubDOM(t) {
  for (const key of ['window', 'document']) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value: new EventTarget() })
    t.after(() => prev ? Object.defineProperty(globalThis, key, prev) : delete globalThis[key])
  }
}

function roomWithRoof() {
  // 一整块 GLB 网格：狭长房间、封闭屋顶、中央矮柜，整体不在原点。
  const room = new THREE.Mesh(mergeGeometries([
    new THREE.BoxGeometry(10, 0.1, 3).translate(0, -0.05, 0),
    new THREE.BoxGeometry(10, 0.1, 3).translate(0, 2.9, 0),
    new THREE.BoxGeometry(1.2, 0.7, 1.1).translate(0, 0.35, 0),
  ]), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }))
  room.position.set(4, 2, 9)
  const bounds = new THREE.Box3().setFromObject(room)
  const ground = new THREE.Mesh(new THREE.BoxGeometry(50, 0.05, 50))
  ground.position.y = 1.8
  ground.userData.isOutdoorGround = true
  return { group: new THREE.Group().add(room, ground), bounds }
}

function verifySpawn() {
  const { group, bounds } = roomWithRoof()
  const world = new CollisionWorld().add(group)
  const spawn = world.findSpawn(bounds, 0.32, 1.72)
  assert.ok(Math.abs(spawn.y - 2) < 1e-5, '选地板，不选屋顶、室外地面或矮柜')
  assert.ok(Math.abs(spawn.x - 4) < 5 && Math.abs(spawn.z - 9) < 1.5)
  assert.equal(world.standingFloorAt(4, 12, bounds, 1.72), null)
  assert.ok(Math.abs(world.ceilingAt(spawn.x, spawn.z, spawn.y + 0.01) - 4.85) < 1e-5)
}

test('带屋顶的单网格房间也能站在室内地板上（普通射线与 BVH）', async () => {
  verifySpawn()
  assert.equal(await initCollisionBackend(), true)
  verifySpawn()
})

test('向上跃起时不会在单帧内穿过低天花板', (t) => {
  stubDOM(t)
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(3, 0.1, 3))
  mesh.position.set(0, 1.85, 5)
  const player = new Player(new THREE.PerspectiveCamera(), new CollisionWorld().add(mesh))
  player.enabled = true
  player.position.set(0, 0, 5)
  player.vy = player.jumpSpeed
  player.update(0.05)
  assert.ok(player.position.y > 0 && player.position.y + player.height <= 1.8)
  assert.equal(player.vy, 0)
  player.dispose()
})

test('触摸转头与灵敏度呈线性关系；面板按钮可用空格，暂停清除移动输入', (t) => {
  stubDOM(t)
  const p = new Player(new THREE.PerspectiveCamera(), new CollisionWorld())
  p.enabled = true
  const turn = (sensitivity) => {
    p.yaw = 0
    p.sensitivity = sensitivity
    p._touchLook.set(0, { x: 0, y: 0 })
    p._onTouchMove({ changedTouches: [{ identifier: 0, clientX: 100, clientY: 0 }] })
    p.update(1 / 60)
    return p.yaw
  }
  assert.equal(turn(2), turn(1) * 2)
  const target = { closest: (selector) => selector.includes('button') }
  for (const repeat of [true, false]) {
    p._onKeyDown({ code: 'Space', target, repeat, preventDefault: () => assert.fail('不应拦截按钮空格') })
  }
  assert.equal(p.keys.size, 0)
  p._onKeyDown({ code: 'KeyW' })
  assert.ok(p.keys.has('KeyW'))
  p.enabled = false
  assert.equal(p.keys.size, 0)
  p.dispose()
})

test('跟随模式视锥朝上，指北针同步旋转；Shift 缩放不传送', (t) => {
  stubDOM(t)
  let heading, compass, picks = 0
  const ctx = new Proxy({
    createRadialGradient: () => ({ addColorStop() {} }),
    arc(x, y, r, a, b) { if (r > 10) heading = (a + b) / 2 },
    rotate(r) { compass = r },
  }, { get: (obj, name) => obj[name] ?? (() => {}) })
  const canvas = Object.assign(new EventTarget(), {
    style: {}, getContext: () => ctx,
    getBoundingClientRect: () => ({ width: 160, height: 160, left: 0, top: 0 }),
  })
  const map = new Minimap(canvas, { rotateWithPlayer: true })
  map.setPlan({ bounds: { minX: -5, maxX: 5, minZ: -5, maxZ: 5 } })
  map.onPick = () => picks++
  for (const yaw of [0, 0.6, Math.PI / 2, Math.PI, -Math.PI / 2]) {
    map.draw({ x: 1, z: 2 }, yaw)
    assert.ok(Math.abs(heading + Math.PI / 2) < 1e-6)
    assert.equal(compass, yaw)
    const p = map.screenToWorld(...map.worldToScreen(1, 2, yaw))
    assert.ok(Math.hypot(p.x - 1, p.z - 2) < 1e-6)
  }
  for (const shiftKey of [true, false]) {
    canvas.dispatchEvent(Object.assign(new Event('click'), { clientX: 80, clientY: 80, shiftKey }))
    assert.equal(picks, shiftKey ? 0 : 1)
  }
})

test('地面切换半径后仍只有一个；更换画质和房间时保留关闭阴影的设置', () => {
  const scene = new THREE.Scene()
  const renderer = { shadowMap: {} }
  const env = new Environment(renderer, scene)
  const root = new THREE.Group()
  scene.add(root)
  const center = new THREE.Vector3()
  for (const radius of [180, 240, 180]) {
    root.add(env.moveGroundTo(center, radius))
    assert.equal(root.children.length, 1)
    assert.equal(root.children[0].userData.radius, radius)
  }
  for (const [level, allow] of [[3, false], [1, true], [2, true]]) {
    env.setQuality(level, allow)
    env.fitToBounds(new THREE.Box3().setFromObject(root))
    assert.equal(env.sun.castShadow, allow && level >= 2)
    assert.equal(renderer.shadowMap.enabled, env.sun.castShadow)
  }
  env.dispose()
  assert.equal(root.children.length, 0)
})
