import test from 'node:test'
import assert from 'node:assert/strict'
import { b64decode } from '../src/util.js'
import { shareAction, uploadCandidate, uploadScene } from '../src/sharing.js'

const base = 'https://example.org/house-tour/?other=discard#old'
const sceneFor = (name) => ({ kind: 'model', loaded: { sourceFile: new File(['house'], name) } })

test('只给当前本地单文件模型提供上传，不给样板间、散件和远程模型上传', () => {
  const local = sceneFor('room.glb')
  assert.equal(uploadCandidate(local), local.loaded.sourceFile)
  for (const scene of [null, { kind: 'plan' }, { kind: 'sample', loaded: local.loaded },
    { kind: 'model', loaded: { ...local.loaded, looseBundle: true } },
    { kind: 'model', loaded: { ...local.loaded, url: 'models/room.glb' } }]) {
    assert.equal(uploadCandidate(scene), null)
  }
  assert.match(shareAction(local, base, false).message, /直接发送/)
  assert.match(shareAction(local, base, true).message, /先点/)
})

test('旧请求完成时不会给切换后的场景赋上传地址', async t => {
  const scene = sceneFor('first.glb')
  let current = scene
  let resolve
  t.mock.method(globalThis, 'fetch', () => new Promise(done => { resolve = done }))
  const pending = uploadScene(scene, () => current === scene)
  current = sceneFor('second.glb')
  resolve(Response.json({ ok: true, url: 'models/first.glb' }))
  assert.equal(await pending, false)
  assert.equal(scene.loaded.url, undefined)
  assert.equal(current.loaded.url, undefined)
})

test('上传成功只替换当前文件引用，随后直接分享 ZIP 入口与模型单位', async t => {
  const scene = sceneFor('户型.zip')
  const file = uploadCandidate(scene)
  scene.loaded.entry = '卧室/床头柜 + 灯.glb'
  scene.loaded.sourceUnit = 'in'
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.body, file)
    assert.equal(new URL(url, base).searchParams.get('name'), file.name)
    return Response.json({ ok: true, url: 'models/户型.zip' })
  })
  assert.equal(await uploadScene(scene, () => true), true)
  assert.equal(uploadCandidate(scene), null)
  const action = shareAction(scene, base)
  const url = new URL(action.url)
  assert.equal(url.pathname, '/house-tour/')
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    m: 'models/户型.zip', unit: 'in', entry: scene.loaded.entry,
  })
  assert.equal(url.hash, '')
})

test('上传失败时保留当前文件，允许改名重试', async t => {
  const scene = sceneFor('room.glb')
  const source = uploadCandidate(scene)
  t.mock.method(globalThis, 'fetch', async () => new Response('同名模型已存在', { status: 409 }))
  await assert.rejects(uploadScene(scene, () => true), /同名模型已存在/)
  assert.equal(uploadCandidate(scene), source)
  assert.equal(scene.loaded.url, undefined)
})

test('短户型用原始快照生成链接，超长户型改为可离线导入的 JSON', () => {
  const data = { v: 1, ppm: 56, walls: [{ a: [0, 0], b: [280, 0], t: 7, o: [] }] }
  const scene = { kind: 'plan', planJSON: JSON.stringify(data) }
  const link = new URL(shareAction(scene, base).url)
  assert.deepEqual(JSON.parse(b64decode(link.searchParams.get('p'))), data)
  data.walls = Array(140).fill(data.walls[0])
  scene.planJSON = JSON.stringify(data)
  assert.deepEqual(shareAction(scene, base), { json: scene.planJSON })
})

test('明确区分仅本机地址和可访问的站内示例链接', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(shareAction({ kind: 'sample' }, 'http://' + host + ':5173/').local, true)
  }
  assert.deepEqual(shareAction({ kind: 'sample' }, base), {
    url: 'https://example.org/house-tour/?s=1', local: false,
  })
})
