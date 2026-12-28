import test from 'node:test'
import assert from 'node:assert/strict'
import { encodePlan, parsePlan, decodePlanFile, MAX_FILE_BYTES } from '../src/plan-file.js'

const source = {
  walls: [{ ax: -121.0125, bx: 409.8, az: 3, bz: -8, t: 6.7123,
    openings: [{ type: 'window', c: 35.8, w: 61.5, head: 2.4, sill: 0.9 }] }],
  ppm: 56.021575, wallHeight: 2.85, wallThickness: 6.7123, doorWidth: 50.4, calibrated: true, snap: false,
}
const raw = encodePlan(source)
const doc = JSON.parse(raw)
const image = {
  width: 1, height: 1, x: 0, z: 0,
  // 1×1 transparent test pixel
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
}

test('户型文件往返保留小数精度，默认省略底图、历史和本机文件名', () => {
  const safe = encodePlan({ ...source, image:{ name:'personal.png' }, history: ['private'] })
  assert.equal(safe,raw)
  const decoded = parsePlan('\uFEFF' + raw)
  assert.deepEqual(decoded.plan,source)
  assert.equal(decoded.preview,null)
  assert.equal(encodePlan(decoded.plan),raw)
  decoded.plan.walls[0].ax = 88
  assert.equal(source.walls[0].ax,-121.0125)
})

test('不完整的项目、错误版本和无效门窗均整体拒绝', () => {
  const wall = source.walls[0]
  for (const change of [
    { version: 2 }, { format: 'x' }, { walls: null }, { walls: Array(5001).fill(wall) },
    { calibrated: 0 }, { snap: 'false' }, { ppm: null }, { ppm: 0 },
    { walls: [{ ...wall, ax: '5' }] }, { walls: [{ ...wall, ax: wall.bx, az: wall.bz }] },
    { walls: [{ ...wall, openings: [{ type:'window', c: 10, w: 30 }] }] },
    { walls: [{ ...wall, openings: [...wall.openings, ...wall.openings] }] },
  ]) assert.throws(() => parsePlan(JSON.stringify({ ...doc, ...change })))
  assert.throws(() => parsePlan('not JSON'), /JSON/)
  assert.throws(() => parsePlan('null'), /保存户型/)
})

test('附带底图必须完整，未通过校验的 PNG 不进入图片解码', () => {
  const parse = (png) => parsePlan(JSON.stringify({ ...doc,image:{ ...image,png } }))
  assert.deepEqual(parse(image.png).preview,{ ...image,w:1,h:1 })
  assert.throws(() => parse(image.png.slice(0,60)),/不完整/)
  assert.throws(() => parse(image.png.replace('gAAI','gBAI')),/校验/)
  assert.throws(() => parse('https://example.invalid/plan.png'),/PNG/)
  assert.throws(() => parse(''),/PNG/)
})

test('文件读取在尺寸校验之后，纯描线项目不访问图片解码器', async () => {
  let read = false
  await assert.rejects(decodePlanFile({ size:MAX_FILE_BYTES+1, text(){read = true} }),/16 MB/)
  assert.equal(read,false)
  const result = await decodePlanFile({ size:raw.length, text:async()=>raw })
  assert.equal(result.image,null)
  assert.equal(encodePlan(result),raw)
})
