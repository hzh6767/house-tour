import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as THREE from 'three'
import { loadModelFile, loadModelUrl, normalizeImported, disposeLoaded } from '../src/loader.js'
import { modelEntries, pickEntry, virtualFS } from '../src/zip.js'
import { droppedFiles } from '../src/import-ui.js'

const file = (name, content) => new File([content], name)
const fixture = (name) => readFile(new URL('../models/' + name, import.meta.url))
const triangle = 'v 0 0 0\nv 120 0 0\nv 0 1 0\nf 1 2 3\n'

test('model units preserve real distances and keep legacy mm support', () => {
  for (const [span, unit, expected] of [
    [60, 'auto', 60], [60, 'm', 60], [0.25, 'auto', 0.25], [120, 'in', 3.048],
    [8, 'ft', 2.4384], [400, 'cm', 4], [6000, 'mm', 6], [6000, 'm', 6000],
  ]) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(span, 3, 4))
    const result = normalizeImported(mesh, { unit })
    assert.ok(Math.abs(result.size.x - expected) < 1e-9, span + ' ' + unit)
    assert.equal(result.sourceUnit, unit)
    disposeLoaded(mesh)
  }
})

test('OBJ + MTL loaded together use the named material, not an uploadable partial file', async () => {
  const obj = file('house.obj', 'mtllib red brick.mtl\nusemtl brick\n' + triangle)
  const mtl = file('red brick.mtl', 'newmtl brick\nKd 1 0 0\n')
  const result = await loadModelFile(obj, { files: [mtl, obj], unit: 'in' })
  assert.ok(Math.abs(result.size.x - 3.048) < 1e-9)
  assert.equal(result.object.children[0].material.color.getHex(), 0xff0000)
  assert.equal(result.sourceFile, null)
  assert.equal(result.looseBundle, true)
  disposeLoaded(result)
})

test('loose glTF can resolve its detached binary buffer', async (t) => {
  // Node does not implement the browser ProgressEvent used by THREE.FileLoader.
  if (!globalThis.ProgressEvent) {
    globalThis.ProgressEvent = class { constructor(type, data) { Object.assign(this, data, { type }) } }
    t.after(() => { delete globalThis.ProgressEvent })
  }
  const buffer = new Float32Array([0, 0, 0, 60, 0, 0, 0, 3, 4])
  const model = file('house.gltf', JSON.stringify({
    asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0,
    nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ uri: 'data/room%20mesh.bin', byteLength: buffer.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: buffer.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [60, 3, 4] }],
  }))
  const result = await loadModelFile(model, { files: [file('room mesh.bin', buffer), model] })
  assert.equal(result.size.x, 60)
  assert.equal(result.stats.triangles, 1)
  disposeLoaded(result)
  assert.equal(result._vfs.urls.size, 0)
})

test('resolve textures by their MTL directory; reject ambiguous fallback', async () => {
  const files = new Map(['props/wall tile.png', 'materials/wall tile.png', 'materials/room.mtl', 'wood.png']
    .map((name) => [name, { blob: file(name, name) }]))
  const fs = virtualFS(files, THREE)
  assert.equal(fs.resolve('room/scene.obj', '../materials/room.mtl'), 'materials/room.mtl')
  const texture = fs.manager.resolveURL('materials/./wall%20tile.png')
  assert.equal(await (await fetch(texture)).text(), 'materials/wall tile.png')
  assert.equal(fs.manager.resolveURL('missing/wood.png'), fs.urlFor('wood.png'))
  assert.throws(() => fs.manager.resolveURL('missing/wall tile.png'), /同名/)
  assert.throws(() => fs.manager.resolveURL('missing/unknown.png'), /缺少/)
  fs.revoke()
})

test('multiple model formats allow choice and cancellation; ignore macOS metadata', async () => {
  const paths = new Map([['props/chair.glb'], ['house.obj'], ['__MACOSX/._house.obj']])
  assert.equal(pickEntry(paths), 'house.obj')
  assert.deepEqual(modelEntries(paths), ['house.obj', 'props/chair.glb'])
  const files = [file('house.obj', triangle), file('studio.obj', triangle)]
  const model = await loadModelFile(files[0], { files, chooseEntry: async (entries) => entries[1] })
  assert.equal(model.entry, 'studio.obj')
  disposeLoaded(model)
  await assert.rejects(loadModelFile(files[0], { files, chooseEntry: async () => null }), { name: 'AbortError' })
  await assert.rejects(loadModelFile(files[0], { files, entry: 'missing.obj' }), /找不到指定/)
})

test('local GLB and online ZIP keep millimetre compatibility and share the right source', async (t) => {
  const glb = file('test-room.glb', await fixture('test-room.glb'))
  const model = await loadModelFile(glb)
  assert.equal(model.autoScale, 0.001)
  assert.equal(model.size.x, 6)
  assert.equal(model.sourceFile, glb)
  disposeLoaded(model)

  const url = 'models/test-room.zip'
  const body = await fixture('test-room.zip')
  t.mock.method(globalThis, 'fetch', async (requested) => {
    assert.equal(requested, url)
    return new Response(body)
  })
  const zip = await loadModelUrl(url)
  assert.equal(zip.autoScale, 0.001)
  assert.equal(zip.entry, '户型/test-room.glb')
  assert.equal(zip.url, url)
  assert.equal(zip.sourceFile, null)
  disposeLoaded(zip)
})

test('a dropped directory preserves nested paths across every readEntries batch', async () => {
  const entry = (name) => ({ isFile: true, fullPath: '/floor/' + name, file: (done) => done(file(name, '')) })
  const batches = [[entry('house.gltf')], [entry('house.bin')], []]
  const dir = { isDirectory: true, createReader: () => ({ readEntries: (done) => done(batches.shift()) }) }
  const files = await droppedFiles({ items: [{ kind: 'file', webkitGetAsEntry: () => dir }] })
  assert.deepEqual(files.map((f) => f.webkitRelativePath), ['floor/house.gltf', 'floor/house.bin'])
})
