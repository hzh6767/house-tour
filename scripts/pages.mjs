// 只打包浏览器所需的公开文件。永远不复制整个 models/ 或仓库根目录。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SAMPLES = ['models/test-room.glb', 'models/test-room.zip']
const ENTRIES = ['index.html', 'styles.css', 'src', 'vendor', 'assets']
const REQUIRED = [
  'index.html', 'styles.css', 'src/main.js', 'assets/favicon.png',
  'vendor/three/build/three.module.js', 'vendor/three/build/three.core.js',
  'vendor/three-mesh-bvh/index.module.js',
  ...[
    'loaders/GLTFLoader.js', 'loaders/DRACOLoader.js', 'loaders/KTX2Loader.js',
    'libs/draco/gltf/draco_decoder.js', 'libs/draco/gltf/draco_decoder.wasm',
    'libs/draco/gltf/draco_wasm_wrapper.js', 'libs/basis/basis_transcoder.js',
    'libs/basis/basis_transcoder.wasm', 'libs/meshopt_decoder.module.js',
  ].map(file => 'vendor/three/examples/jsm/' + file),
]

// 测试服务也使用同一份文件清单，但它的 models/ 另行生成。
export function copyClient(out) {
  fs.mkdirSync(out) // 拒绝覆盖已有目录或把旧文件混进发布包
  for (const entry of ENTRIES) {
    fs.cpSync(path.join(ROOT, entry), path.join(out, entry), {
      recursive: true,
      filter: src => !fs.lstatSync(src).isSymbolicLink(),
    })
  }
}

export function assemblePages(out) {
  copyClient(out)
  fs.mkdirSync(path.join(out, 'models'))
  for (const file of SAMPLES) {
    fs.copyFileSync(path.join(ROOT, file), path.join(out, file))
  }
  fs.writeFileSync(path.join(out, '.nojekyll'), '')
  verifyPages(out)
}

export function verifyPages(out) {
  for (const file of [...REQUIRED, ...SAMPLES]) {
    const stat = fs.lstatSync(path.join(out, file))
    if (!stat.isFile() || !stat.size) throw new Error('缺少或空的静态文件: ' + file)
  }
  for (const file of fs.readdirSync(out)) {
    if (![...ENTRIES, 'models', '.nojekyll'].includes(file)) throw new Error('意外的发布文件: ' + file)
  }
  for (const file of fs.readdirSync(path.join(out, 'models'))) {
    if (!SAMPLES.includes('models/' + file)) throw new Error('拒绝发布未列入清单的模型: ' + file)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = path.resolve(ROOT, process.argv[2] || 'dist')
  assemblePages(out)
  console.log('静态文件已验证：' + out)
}
