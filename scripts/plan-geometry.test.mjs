// Run after npm ci: node --test scripts/plan-geometry.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { PlanEditor } from '../src/plan.js'
import { buildWalls, buildSlab, frameMaterial } from '../src/walls.js'
import { b64decode } from '../src/util.js'

function near(actual, expected, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) < tolerance, `expected ${expected}, got ${actual}`)
}

// Stub only the browser surfaces. Use the production constructor, pointer handlers,
// scale conversion, history, geometry builder and serializer without a GPU.
function editor(t) {
  const events = {}
  const canvas = {
    style: {},
    getContext: () => ({}),
    getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
    addEventListener: (key, fn) => { events[key] = fn },
  }
  const controls = { '#plan-canvas': canvas }
  for (const id of ['pe-h', 'pe-t', 'pe-d', 'pe-hv', 'pe-tv', 'pe-dv']) controls['#' + id] = {}
  const oldDocument = globalThis.document, oldWindow = globalThis.window
  globalThis.document = { querySelector: s => controls[s], querySelectorAll: () => [] }
  globalThis.window = { addEventListener() {} }
  t.after(() => {
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
  })
  const pe = new PlanEditor({})
  pe.draw = () => {}
  function trace(len) {
    events.pointerdown({ clientX: 400, clientY: 300 })
    events.pointermove({ clientX: 400 + len, clientY: 300 })
    events.pointerup({})
  }
  return { pe, controls, trace }
}

test('336 px calibrated to 3 m keeps the tracing and centers aligned; undo restores dimensions and scale', t => {
  const { pe, controls } = editor(t)
  pe.walls = [{
    ax: 40, az: 70, bx: 376, bz: 70, t: 0.12 * 56,
    openings: [{ type: 'door', c: 168, w: 0.9 * 56 }],
  }]
  const original = structuredClone(pe.walls)
  pe.calibrate(336 / 3)
  const w = pe.walls[0]
  assert.deepEqual([w.ax, w.az, w.bx, w.bz, w.openings[0].c], [40, 70, 376, 70, 168])
  near(pe.stats().totalM, 3)
  const [world] = pe.toWalls()
  near(world.bx - world.ax, 3)
  near(world.t, 0.12)
  near(world.openings[0].c, 1.5)
  near(world.openings[0].w, 0.9)
  assert.equal(pe.calibrated, true)
  pe.undo()
  assert.deepEqual(pe.walls, original)
  assert.equal(pe.calibrated, false)
  assert.equal(pe.ppm, 56)
  near(pe.stats().totalM, 6)
  near(pe.wallThickness, 0.12 * 56)
  near(pe.doorWidth, 0.9 * 56)
  assert.equal(controls['#pe-tv'].textContent, '0.12')
  assert.equal(controls['#pe-dv'].textContent, '0.90')
})

test('calibrating before tracing keeps physical defaults at low and high image resolutions', t => {
  const { pe, trace } = editor(t)
  for (const ppm of [112, 12, 700]) {
    pe.walls = []
    pe.calibrate(ppm)
    trace(3 * ppm)
    near(pe.toWalls()[0].bx, 3)
    near(pe.toWalls()[0].t, 0.12)
    near(pe.doorWidth / pe.ppm, 0.9)
  }
})

test('bad calibration does not mutate the plan or consume undo history', t => {
  const { pe, trace } = editor(t)
  trace(336)
  const before = pe.serialize()
  for (const ppm of [0, -1, NaN, Infinity, 1e7]) {
    assert.throws(() => pe.calibrate(ppm), RangeError)
  }
  assert.deepEqual(pe.serialize(), before)
  assert.equal(pe.history.length, 1)
})

test('two diagonals meeting at a corner must not collapse into one horizontal line', t => {
  const { pe } = editor(t)
  pe.walls = [
    { ax: 0, az: 0, bx: 100, bz: 30, t: 7 },
    { ax: 0, az: 0, bx: 100, bz: -30, t: 7 },
  ]
  const before = structuredClone(pe.walls)
  pe.mergeCollinear()
  assert.deepEqual(pe.walls, before)
})

test('a reversed joining wall keeps each diagonal opening in its original position', t => {
  const { pe } = editor(t)
  pe.walls = [
    { ax: 0, az: 0, bx: 30, bz: 40, t: 7, openings: [{ c: 20, w: 10 }] },
    { ax: 90, az: 120, bx: 60, bz: 80, t: 7, openings: [{ c: 15, w: 8 }] },
    { ax: 60, az: 80, bx: 30, bz: 40, t: 7, openings: [{ c: 10, w: 7 }] },
  ]
  pe.mergeCollinear()
  assert.equal(pe.walls.length, 1)
  const w = pe.walls[0]
  near(w.ax, 0); near(w.az, 0); near(w.bx, 90); near(w.bz, 120)
  const expected = [20, 90, 135]
  assert.equal(w.openings.length, expected.length)
  w.openings.forEach((o, i) => near(o.c, expected[i]))
})

test('shared data preserves dimensions, and v1 data without a door default still loads', t => {
  const { pe } = editor(t)
  pe.calibrate(14)
  pe.doorWidth = pe.ppm * 1.2
  pe.walls = [{
    ax: 0, az: 0, bx: 112, bz: 0, t: pe.wallThickness,
    openings: [{ type: 'door', c: 56, w: pe.doorWidth }],
  }]
  const snapshot = pe.serialize()
  pe.restore(PlanEditor.deserialize(b64decode(pe.toShareString())))
  const [wall] = pe.toWalls()
  near(wall.t, 0.12)
  near(wall.openings[0].w, 1.2)
  near(pe.doorWidth / pe.ppm, 1.2)
  assert.equal(pe.history.length, 0)
  delete snapshot.d
  pe.restore(PlanEditor.deserialize(snapshot))
  near(pe.doorWidth / pe.ppm, 0.9)
})

test('doors default to 2.1 m, windows to 2.3 m; explicit headers remain intact', () => {
  for (const [type, head, expected] of [['door', undefined, 2.1], ['window', undefined, 2.3], ['door', 2.4, 2.4]]) {
    const { group } = buildWalls([{
      ax: 0, az: 0, bx: 5, bz: 0, t: 0.12, openings: [{ type, c: 2.5, w: 1, head }],
    }])
    const frames = group.children.filter(m => m.material === frameMaterial())
    assert.ok(frames.length)
    near(Math.max(...frames.map(m => m.position.y + m.geometry.parameters.height / 2)), expected)
  }
})

test('generated ceiling is directly above the off-origin footprint, not mirrored across Z=0', () => {
  const corners = [[3, 7], [7, 7], [7, 10], [3, 10]]
  const walls = corners.map(([ax, az], i) => {
    const [bx, bz] = corners[(i + 1) % corners.length]
    return { ax, az, bx, bz, t: 0.12 }
  })
  const { group } = buildSlab(walls, { height: 2.7 })
  const floor = group.children[0].geometry.attributes.position
  const ceil = group.children.find(m => m.userData.isCeiling).geometry.attributes.position
  assert.equal(ceil.count, floor.count)
  for (let i = 0; i < ceil.count; i++) {
    near(ceil.getX(i), floor.getX(i))
    near(ceil.getZ(i), floor.getZ(i))
    near(ceil.getY(i), 2.7)
  }
})
