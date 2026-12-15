// 选择入口的对话框不依赖 WebGL。只在一个导入包里存在多个模型时弹出。
export function chooseEntry(paths) {
  const dialog = document.getElementById('model-picker')
  if (dialog.open) throw new Error('请先完成当前模型选择')
  const select = dialog.querySelector('select')
  select.replaceChildren(...paths.map((path) => new Option(path, path)))
  dialog.returnValue = ''
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'open' ? select.value : null)
      select.replaceChildren()
    }, { once: true })
    dialog.showModal()
  })
}

// DataTransfer 只能在 drop 事件期间读取，先同步收集操作句柄再遍历文件夹。
// Chromium 每次 readEntries 只返回一批，所以不能只读一次。
export async function droppedFiles(transfer) {
  const files = Array.from(transfer.files || [])
  const entries = Array.from(transfer.items || [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry?.())
  if (!entries.some((e) => e?.isDirectory)) return files
  if (entries.some((e) => !e)) throw new Error('浏览器无法读取整个目录，请打包 ZIP 后导入')

  const out = []
  async function visit(entry) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
      // 不复制文件内容。目录 API 的 File 没有 webkitRelativePath。
      Object.defineProperty(file, 'webkitRelativePath', { value: entry.fullPath.replace(/^\//, '') })
      out.push(file)
      return
    }
    const reader = entry.createReader()
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) break
      for (const child of batch) await visit(child)
    }
  }
  for (const entry of entries) await visit(entry)
  return out
}
