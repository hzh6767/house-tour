// 操作记录只保存在本页内存中。一串滑块事件视为一步，底图按引用共享。
const MAX_COUNT = 60
const MAX_TEXT = 8_000_000
const MAX_IMAGE_PIXELS = 16_000_000

export function snapshot(plan, includeView = false) {
  const { walls, ppm, wallThickness, wallHeight, doorWidth, calibrated, snap,
    imgScale, imgScaleY, imgOffset, view, image } = plan
  const data = JSON.stringify({
    walls, ppm, wallThickness, wallHeight, doorWidth, calibrated, snap,
    imgScale, imgScaleY, imgOffset, ...(includeView ? { view } : {}),
  })
  return { data, includeView, image }
}

// 限制大户型和多张旧底图的内存占用，在预算内优先保留最近几步。
function remember(stack, entry) {
  stack.push(entry)
  let length = 0
  let pixels = 0
  const images = new Set()
  for (let i = stack.length - 1; i >= 0; i--) {
    const { image, data } = stack[i]
    length += data.length
    if (image && !images.has(image)) {
      images.add(image)
      pixels += image.width * image.height
    }
    if (stack.length - i > MAX_COUNT || (i < stack.length - 1 &&
        (length > MAX_TEXT || (images.size > 1 && pixels > MAX_IMAGE_PIXELS)))) {
      stack.splice(0, i + 1)
      break
    }
  }
}

export class PlanHistory {
  constructor() {
    this.past = []
    this.future = []
    this.field = null
  }

  get length() { return this.past.length }

  clear() {
    this.past.length = this.future.length = 0
    this.finish()
  }

  finish() { this.field = null }

  record(plan, { field = null, includeView = false } = {}) {
    if (field && this.field === field) return
    this.field = field
    this.future.length = 0
    remember(this.past, snapshot(plan, includeView))
  }

  restore(plan, redo = false) {
    this.finish()
    const source = redo ? this.future : this.past
    const target = redo ? this.past : this.future
    const entry = source.pop()
    if (!entry) return false
    const next = JSON.parse(entry.data)
    remember(target, snapshot(plan, entry.includeView))
    Object.assign(plan, next, { image: entry.image })
    return true
  }
}
