// 分享仅使用已成功挂载的场景，不读上一次拖入的文件或仍在编辑的草稿。
import { b64encode } from './util.js'

export const MAX_PLAN_BYTES = 32 * 1024 * 1024
const MAX_LINK_LENGTH = 6000

export function isModelPath(path) {
  return typeof path === 'string' && /^models\/[\w.一-龥-]{1,120}$/.test(path)
    && !path.startsWith('models/.') && !path.includes('..')
}

export function uploadCandidate(scene) {
  const loaded = scene?.kind === 'model' && scene.loaded
  if (!loaded || loaded.url || loaded.looseBundle) return null
  return loaded.sourceFile || null
}

/** 区分「复制链接」「下载文件」和「仅能给出操作说明」，让按钮和点击行为一致。 */
export function shareAction(scene, href, canUpload = false) {
  const link = new URL(href)
  link.search = ''
  link.hash = ''
  const params = link.searchParams
  if (scene?.kind === 'sample') {
    params.set('s', '1')
  } else if (scene?.kind === 'plan') {
    const json = scene.planJSON
    if (!json) return { message: '请先从户型编辑器生成 3D 空间' }
    // 超长户型不构建大段临时 base64，也不要求上传到底图服务器。
    if (json.length >= MAX_LINK_LENGTH) return { json }
    params.set('p', b64encode(json))
    if (link.href.length >= MAX_LINK_LENGTH) return { json }
  } else if (isModelPath(scene?.loaded?.url)) {
    const { url, sourceUnit, entry } = scene.loaded
    params.set('m', url)
    if (sourceUnit && sourceUnit !== 'auto') params.set('unit', sourceUnit)
    if (entry && /\.zip$/i.test(url)) params.set('entry', entry)
  } else if (scene?.loaded?.looseBundle) {
    return { message: '模型依赖多个文件。请把模型和贴图打包成 ZIP 再分享，避免丢失贴图。' }
  } else if (canUpload && uploadCandidate(scene)) {
    return { message: '此模型只在本机。先点「上传到服务器」，再复制链接。' }
  } else {
    return { message: '当前页面无法上传本机模型。请直接发送模型文件，或用 ZIP 一起发送贴图。' }
  }
  const local = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/i.test(link.hostname)
  return { url: link.href, local }
}

export async function uploadScene(scene, isCurrent) {
  const file = uploadCandidate(scene)
  if (!file || !isCurrent()) return false
  const res = await fetch('./_upload?name=' + encodeURIComponent(file.name), {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': 'application/octet-stream' },
  })
  const text = await res.text()
  // 上传期间可换场景。旧请求不能更改新场景、显示成功提示或关闭新的加载层。
  if (!isCurrent() || uploadCandidate(scene) !== file) return false
  if (!res.ok) throw new Error(text || `HTTP ${res.status}`)
  const json = JSON.parse(text)
  if (!json.ok || !isModelPath(json.url)) throw new Error('服务器没有返回有效的模型地址')
  scene.loaded.url = json.url
  scene.loaded.sourceFile = null
  return true
}
