import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { copyClient, assemblePages, verifyPages } from './pages.mjs'
import { writeTestAssets } from './make-test-assets.mjs'
import { makeRuntime } from './test-runtime.mjs'

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-fixture-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('测试模型只能写入新目录，同名文件必须原样保留', t => {
  const root = temp(t)
  const existing = path.join(root, 'test-room.glb')
  fs.writeFileSync(existing, 'not a fixture')
  assert.throws(() => writeTestAssets(root), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(existing, 'utf8'), 'not a fixture')
  assert.deepEqual(fs.readdirSync(root), ['test-room.glb'])
  const generated = path.join(root, 'generated')
  writeTestAssets(generated)
  assert.deepEqual(fs.readdirSync(generated).sort(), ['test-room.glb', 'test-room.zip'])
})

test('Pages 包缺少解码器、有多余私有模型或旧目录都不能静默发布', t => {
  const root = path.join(temp(t), 'site')
  copyClient(root)
  writeTestAssets(path.join(root, 'models'))
  verifyPages(root)
  assert.throws(() => assemblePages(root), { code: 'EEXIST' })
  const privateModel = path.join(root, 'models', 'private.glb')
  fs.writeFileSync(privateModel, 'not public')
  assert.throws(() => verifyPages(root), /未列入清单/)
  fs.unlinkSync(privateModel)
  fs.unlinkSync(path.join(root, 'vendor/three/examples/jsm/libs/basis/basis_transcoder.wasm'))
  assert.throws(() => verifyPages(root), { code: 'ENOENT' })
})

test('独立的测试服务不复用开发端口、不能看到彼此上传的文件', async t => {
  const a = makeRuntime(), b = makeRuntime()
  t.after(async () => Promise.all([a.close(), b.close()]))
  const [url, other] = await Promise.all([a.serveApp(), b.serveApp()])
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.notEqual(url, other)
  const payload = 'fixture only'
  const added = await fetch(url + '/_upload?name=only-in-first.glb', { method: 'POST', body: payload })
  assert.equal(added.status, 200)
  await added.text()
  const inFirst = await fetch(url + '/models/only-in-first.glb')
  assert.equal(await inFirst.text(), payload)
  const inSecond = await fetch(other + '/models/only-in-first.glb')
  assert.equal(inSecond.status, 404)
  await inSecond.text()
})
