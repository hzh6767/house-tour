// 总装。把渲染、玩家、碰撞、小地图、UI 串起来。
import * as THREE from 'three'
import { $, $$, toast, clamp, damp, b64decode, downloadBlob, isTouch, isMobile, detectQuality, formatBytes, copyText, baseName, stripExt } from './util.js'
import { Environment } from './env.js'
import { CollisionWorld, initCollisionBackend, hasBVH } from './collision.js'
import { Player, Joystick } from './player.js'
import { Minimap, planFromGrid, planFromWalls } from './minimap.js'
import { buildHouse } from './walls.js'
import { buildSampleHouse, SAMPLE_NAME } from './sample.js'
import { PlanEditor } from './plan.js'
import { bakeFootprint } from './raster.js'
import { loadModelFile, loadModelUrl, disposeLoaded, setRenderer, MODEL_EXT } from './loader.js'
import { chooseEntry, droppedFiles } from './import-ui.js'

import { MAX_PLAN_BYTES, isModelPath, shareAction, uploadCandidate, uploadScene } from './sharing.js'

const QUALITY_NAMES = ['自动', '流畅', '均衡', '精细']

class App {
  constructor() {
    this.canvas = $('#view')
    if (!this.canvas) throw new Error('Canvas element #view not found')
    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color(0x0b0d10)

    this.quality = detectQuality()
    this.autoQuality = true

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: !isMobile(),
      powerPreference: 'high-performance',
      stencil: false,
      alpha: false,
    })
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.05
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    setRenderer(this.renderer)

    this.camera = new THREE.PerspectiveCamera(72, 1, 0.06, 900)
    this.camera.userData.domElement = this.canvas

    this.env = new Environment(this.renderer, this.scene)
    this.collision = new CollisionWorld()
    this.player = new Player(this.camera, this.collision, {
      walkSpeed: 3.2,
      eyeHeight: 1.65,
    })

    this.sceneRoot = new THREE.Group()
    this.sceneRoot.name = 'content'
    this.scene.add(this.sceneRoot)

    this.current = null // { root, kind:'sample'|'model'|'plan', walls?, spawn? }
    this.plan = new PlanEditor(this)
    this.minimap = new Minimap($('#minimap'))

    this.fps = 0
    this._frameTimes = []
    this._autoTuneAt = 0
    this._tuneIdx = 0

    this._last = performance.now()
    this._hinted = new Set()
    this._footprintCell = 0.1
    this.ready = false
    // 太阳位置的基准偏移，finalizeScene 里会按场景尺寸重算
    this._sunOffset = new THREE.Vector3(18, 26, 12)

    this.settings = this.loadSettings()
  }

  /* ══════════════ 初始化 ══════════════ */

  async init() {
    await initCollisionBackend()

    this.renderer.setPixelRatio(this.pixelRatio())
    this.resize()
    window.addEventListener('resize', () => this.resize())

    this.env.buildIBL()
    this.env.buildSky(this.camera.far)
    this.env.buildGround(220)
    this.applySettings()
    this.bindUI()
    this.bindMinimap()
    this.bindJoystick()

    const note = $('#runtime-note')
    if (note) {
      note.textContent = `渲染器就绪 · 碰撞${hasBVH() ? '已加速(BVH)' : '未加速'} · 画质档位 ${QUALITY_NAMES[this.quality]}${isTouch() ? ' · 触屏模式' : ''}`
    }

    this.player.enabled = false
    this.renderer.setAnimationLoop(() => this.frame())

    // 从 URL 直接载入（分享链接用）
    await this.handleDeepLink()

    // 拉一下服务器上已有的模型
    this.refreshRecent()

    this.updateStatsLine()
  }

  pixelRatio() {
    const cap = this.quality <= 1 ? 1.15 : this.quality === 2 ? 1.6 : 2
    return Math.min(window.devicePixelRatio || 1, cap)
  }

  resize() {
    const w = this.canvas.clientWidth || window.innerWidth
    const h = this.canvas.clientHeight || window.innerHeight
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this.minimap?.resize()
  }

  /* ══════════════ 主循环 ══════════════ */

  frame() {
    const now = performance.now()
    const elapsed = (now - this._last) / 1000
    this._last = now

    // 帧率必须用实际经过的时间；物理步长的上限不能掩盖卡顿。
    if (elapsed > 0) {
      this._frameTimes.push(elapsed)
      if (this._frameTimes.length > 60) this._frameTimes.shift()
      let sum = 0
      for (const f of this._frameTimes) sum += f
      this.fps = this._frameTimes.length / sum
    }

    this.player.update(Math.min(elapsed, 0.1))

    // 让太阳的阴影相机跟着玩家走，走到哪阴影都在
    const p = this.player.position
    this.env.sun.position.set(p.x + this._sunOffset.x, this._sunOffset.y, p.z + this._sunOffset.z)
    this.env.sun.target.position.set(p.x, p.y, p.z)
    this.env.sun.target.updateMatrixWorld()
    if (this.env.sky) this.env.sky.position.copy(this.camera.position)

    this.renderer.render(this.scene, this.camera)

    if (this.ready && !$('#minimap-wrap').hidden) {
      this.minimap.draw(this.player.position, this.player.yaw, { fov: this.camera.fov })
    }

    this.autoTune(now)
  }

  autoTune(now) {
    if (!this.ready || !this.autoQuality || now < this._autoTuneAt) return
    if (this._frameTimes.length < 45) return
    this._autoTuneAt = now + 2200

    if (this.fps < 26 && this.quality > 1) {
      this.setQuality(this.quality - 1, { auto: true })
    } else if (this.fps > 58 && this.quality < 3) {
      // 慢慢往上试，别来回抖
      this._tuneIdx++
      if (this._tuneIdx >= 3) {
        this._tuneIdx = 0
        this.setQuality(this.quality + 1, { auto: true })
      }
    } else {
      this._tuneIdx = 0
    }
    this.updateStatsLine()
  }

  setQuality(level, { auto = false, force = false, save = true } = {}) {
    // 0 仅代表用户选择了自动；实际渲染档位始终为 1–3。
    const selected = clamp(Math.round(level), 0, 3)
    if (!auto) {
      this.autoQuality = selected === 0
      this.settings.quality = selected
      if (save) this.saveSettings()
    }
    const actual = selected || detectQuality()
    if (actual !== this.quality || force) {
      this.quality = actual
      this.renderer.setPixelRatio(this.pixelRatio())
      this.resize()
      this.applyShadows()
      this._frameTimes.length = 0
      this._autoTuneAt = performance.now() + 2200
    }
    this._tuneIdx = 0
    $('#s-q').value = this.autoQuality ? '0' : String(actual)
    $('#v-q').textContent = this.autoQuality ? `自动（${QUALITY_NAMES[actual]}）` : QUALITY_NAMES[actual] + ' (手动)'
    this.updateStatsLine()
  }

  applyShadows() {
    this.env.setQuality(this.quality, $('#s-shadow').checked)
    this.scene.traverse((o) => {
      const list = Array.isArray(o.material) ? o.material : [o.material]
      for (const m of list) if (m) m.needsUpdate = true
    })
  }

  /* ══════════════ 场景装载 ══════════════ */

  _clearScene() {
    if (this.current) {
      disposeLoaded(this.current.loaded ?? this.current)
      this.sceneRoot.remove(this.current.root)
      this.current = null
    }
    this.env.ground?.removeFromParent()
    this.collision.clear()
    this.player.enabled = false
    $('#toolbar').hidden = true
    this.minimap.setPlan(null)
    $('#minimap-wrap').hidden = true
    // 不清掉的话，返回启动页后面板里还会显示上一个模型的尺寸和面数
    this.sceneInfo = null
    this.ready = false
  }

  /** 通用：把 root 装进场景并做碰撞、地图、出生点 */
  finalizeScene(data) {
    // 延迟加载可能在同一帧完成。先收回旧场景，并在任何步骤失败时清理新场景。
    if (this.current) this._clearScene()
    const { root, kind, name, walls = null, loaded = null } = data
    this.current = { root, kind, name, walls, loaded }
    try {
      this._mountScene(data)
    } catch (err) {
      this._clearScene()
      throw err
    }
  }

  _mountScene({ root, kind, name, walls = null, spawn = null, loaded = null, footprint = null }) {
    root.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(root)
    if (box.isEmpty() || ![...box.min, ...box.max].every(Number.isFinite)) {
      throw new Error('场景里没有可用的几何体')
    }
    this.sceneRoot.add(root)
    const size = box.getSize(new THREE.Vector3())

    const center = box.getCenter(new THREE.Vector3())

    // 外景地面。做成能踩的：从门口走出去应该站在院子里，而不是掉进虚空。
    // 高度贴着房子底部再下移 3cm，避免与室内地板共面时闪面。
    const groundMesh = this.env.moveGroundTo(
      center,
      Math.max(180, Math.max(size.x, size.z) * 6),
      box.min.y - 0.03
    )
    this.sceneRoot.add(groundMesh)

    // 碰撞集合（连地面一起收进来）
    this.collision.clear()
    this.collision.add(this.sceneRoot)

    // 光照范围
    this.env.fitToBounds(box)
    this._sunOffset = new THREE.Vector3(
      box.min.x - center.x + Math.max(size.x, 8) * 0.9,
      Math.max(14, size.y + 16),
      Math.max(size.z, 8) * 0.7
    )

    // 保留通过净高检查的楼层。不能再从屋顶向下投射，否则会落在屋面。
    const sp = this.collision.findSpawn(box, this.player.radius, this.player.height, spawn)
    this.collision.pushOut(sp, this.player.radius, this.player.height)
    const floor = this.collision.groundAt(sp.x, sp.z, sp.y, 0.55, 0.05)
    if (floor !== null) sp.y = floor
    this.player.placeAt(sp, spawn?.yaw ?? 0)

    // 小地图数据
    if (walls && walls.length) {
      this.minimap.setPlan(planFromWalls(walls))
      $('#minimap-wrap').hidden = !$('#s-map').checked
    } else if (footprint) {
      this.minimap.setPlan(planFromGrid(footprint.grid, footprint.bounds))
      $('#minimap-wrap').hidden = !$('#s-map').checked
    } else {
      $('#minimap-wrap').hidden = true
    }

    this._frameTimes.length = 0
    this._tuneIdx = 0
    this._autoTuneAt = performance.now() + 2200
    this.ready = true

    // 名字
    const placeName = $('#place-name')
    if (placeName) placeName.textContent = name || '未命名空间'

    // 天花板显示开关
    this.applyCeilingVisibility()

    // 更新面板里的信息
    this.sceneInfo = {
      kind,
      name,
      size,
      triangles: this.collision.triangles,
      meshes: this.collision.meshes.length,
      stats: loaded?.stats || null,
      autoScale: loaded?.autoScale || 1,
      bytes: loaded?.sizeBytes ?? loaded?.rawBytes ?? null,
    }
    this.updateStatsLine()

    // 隐藏启动面板，开始走
    this.hideSheets()
    this.player.enabled = true
    this.showHint(isTouch() ? '左侧移动 · 右侧滑动转头' : '点击画面锁定鼠标，WASD 走动')
  }

  loadSample() {
    this.showLoading('正在搭建样品房…')
    this._clearScene()
    setTimeout(() => {
      try {
        const s = buildSampleHouse()
        this.finalizeScene({
          root: s.root,
          kind: 'sample',
          name: SAMPLE_NAME,
          walls: s.walls,
          spawn: s.spawn,
        })
        this.hideLoading()
        toast('样板间已就绪 · 试试从客厅走到主卧')
      } catch (err) {
        this.hideLoading()
        this.fail(err)
      }
    }, 30)
  }

  buildFromPlan(walls, opts = {}) {
    // 保存与本轮几何体对应的墙段，而不是日后再次打开编辑器时的草稿。
    const planJSON = JSON.stringify(this.plan.serialize())
    this.showLoading('正在生成 3D 空间…')
    this._clearScene()
    setTimeout(() => {
      try {
        const height = opts.height ?? this.plan.wallHeight
        const { root, slab } = buildHouse(walls, {
          height,
          floorKind: opts.floorKind || 'wood',
          cell: 0.08,
          thickness: opts.thickness || 0.12,
        })

        if (!slab.interiorTiles) {
          // 墙没围成一个封闭空间，铺一层包围盒大小的大地板兜底
          const g = new THREE.PlaneGeometry(
            (slab.bounds.maxX - slab.bounds.minX) + 2,
            (slab.bounds.maxZ - slab.bounds.minZ) + 2
          )
          g.rotateX(-Math.PI / 2)
          const m = new THREE.Mesh(
            g,
            new THREE.MeshStandardMaterial({ color: 0xb9b3a8, roughness: 0.9, metalness: 0 })
          )
          m.position.set(
            (slab.bounds.minX + slab.bounds.maxX) / 2,
            -0.01,
            (slab.bounds.minZ + slab.bounds.maxZ) / 2
          )
          m.receiveShadow = true
          root.add(m)
        }

        root.name = opts.name || '自建户型'
        this.finalizeScene({
          root,
          kind: 'plan',
          name: opts.name || '自建户型',
          walls,
          spawn: null,
        })
        this.current.planJSON = planJSON
        this.hideLoading()
        toast(`已生成 ${walls.length} 段墙 · 面积约 ${((slab.bounds.maxX - slab.bounds.minX) * (slab.bounds.maxZ - slab.bounds.minZ)).toFixed(1)} ㎡`)
      } catch (err) {
        this.hideLoading()
        this.fail(err)
      }
    }, 30)
  }

  /* ══════════════ 载入模型 ══════════════ */

  async loadFiles(files) {
    const list = Array.from(files || []).filter(Boolean)
    if (!list.length) return
    if (list.length === 1 && extOf(list[0].name) === '.json') return this.loadPlanFile(list[0])

    // 多个文件：可能是 obj + mtl + 贴图，或者被拆开的 gltf
    const main = list.find((f) => MODEL_EXT.includes(extOf(f.name))) || list.find((f) => extOf(f.name) === '.zip')
    if (!main) {
      toast('没找到模型文件，请选择 .glb / .gltf / .obj / .fbx / .zip 等')
      return
    }

    this.showLoading(`准备载入 ${main.name}`)
    const t0 = performance.now()

    try {
      const loaded = await loadModelFile(main, {
        files: list,
        unit: $('#model-unit').value,
        chooseEntry,
        onStage: (t) => this.setLoadingText(t, ''),
        onProgress: (p, label) => this.setLoadingProgress(p, label),
      })

      this._clearScene()
      this.setLoadingText('整理场景…', '')
      this.setLoadingProgress(96, '')

      this.finalizeScene({
        root: loaded.object,
        kind: 'model',
        name: stripExt(loaded.sourceName || main.name),
        loaded,
      })

      const secs = (performance.now() - t0) / 1000
      this.showHint(`载入完成，用时 ${secs.toFixed(1)} 秒`)
      if (loaded.autoScale !== 1) {
        toast(`已按${loaded.sourceUnit === 'auto' ? '自动估计的毫米' : '所选单位'}换算，缩放 ${loaded.autoScale} 倍`)
      }
      this.hideLoading()

      // 后台烘俯视图给小地图
      setTimeout(() => this.bakeFootprintAsync(loaded.object), 400)
    } catch (err) {
      this.hideLoading()
      if (err?.name !== 'AbortError') this.fail(err, '模型载入失败')
    }
  }

  async loadUrl(url, opts = {}) {
    this.showLoading(`载入 ${baseName(url)}`)
    try {
      const loaded = await loadModelUrl(url, {
        unit: opts.unit ?? $('#model-unit').value,
        entry: opts.entry,
        chooseEntry,
        onStage: (t) => this.setLoadingText(t, ''),
        onProgress: (p, label) => this.setLoadingProgress(p, label),
      })
      this._clearScene()
      this.finalizeScene({
        root: loaded.object,
        kind: 'model',
        name: stripExt(decodeURIComponent(baseName(url))),
        loaded,
      })
      this.hideLoading()
      setTimeout(() => this.bakeFootprintAsync(loaded.object), 400)
    } catch (err) {
      this.hideLoading()
      if (err?.name !== 'AbortError') this.fail(err, '载入失败')
      else if (!this.current) this.showSheet('#start')
    }
  }

  bakeFootprintAsync(root) {
    if (!root || this.current?.root !== root) return
    const run = () => {
      if (this.current?.root !== root) return
      try {
        const fp = bakeFootprint(root, Math.max(0.06, this._footprintCell || 0.1))
        if (!fp) return
        if (this.current?.root !== root) return
        this.minimap.setPlan(planFromGrid(fp.grid, fp.bounds))
        $('#minimap-wrap').hidden = !$('#s-map').checked
      } catch (err) {
        console.warn('[footprint] 生成俯视图失败:', err?.message || err)
      }
    }
    // 用 requestIdleCallback 让出主线程
    if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 2500 })
    else setTimeout(run, 200)
  }

  fail(err, title = '出错了') {
    console.error(err)
    const msg = err?.message || String(err)
    toast(`${title}：${msg}`, 5200)
    this.showHint(`${title} · ${msg}`, 6000)
    if (!this.current) {
      this.showSheet('#start')
      $('#loading').hidden = true
    }
  }

  /* ══════════════ 加载界面 ══════════════ */

  showLoading(text = '正在载入') {
    $('#loading').hidden = false
    $('#ld-pct').textContent = '0%'
    $('#ld-fill').style.width = '0%'
    $('#ld-file').textContent = ''
    this.setLoadingText(text, '')
  }

  setLoadingText(text, sub) {
    $('#loading').hidden = false
    $('#loading .ld-title').textContent = text
    if (sub !== undefined && sub !== '') $('#ld-file').textContent = sub
  }

  setLoadingProgress(pct, label) {
    const p = clamp(Math.round(pct), 0, 100)
    $('#ld-fill').style.width = p + '%'
    $('#ld-pct').textContent = p + '%'
    if (label) $('#ld-file').textContent = label
  }

  hideLoading() {
    $('#loading').hidden = true
  }

  /* ══════════════ 提示 ══════════════ */

  showHint(text, ms = 4200) {
    const el = $('#hintbar')
    el.hidden = false
    el.classList.remove('fade')
    el.textContent = text
    clearTimeout(this._hintTimer)
    this._hintTimer = setTimeout(() => {
      el.classList.add('fade')
      setTimeout(() => {
        if (el.classList.contains('fade')) el.hidden = true
      }, 400)
    }, ms)
  }

  /* ══════════════ 面板 ══════════════ */

  showSheet(sel) {
    const sheet = $(sel)
    if (!sheet) return
    const dialog = sheet.getAttribute('role') === 'dialog'
    const stage = $('#stage')
    if (dialog && stage.contains(document.activeElement)) this._dialogOpener = document.activeElement
    if (!dialog) this._dialogOpener = null
    this.player.exitLock()
    this.player.enabled = false
    stage.inert = true
    for (const el of $$('.sheet')) el.hidden = el !== sheet
    if (dialog) {
      sheet.scrollTop = 0
      $('.x', sheet)?.focus({ preventScroll: true })
    } else if (sel === '#start' && !$('#start-options').inert) {
      $('[data-go="sample"]', sheet)?.focus()
    }
  }

  hideSheets() {
    for (const el of $$('.sheet')) el.hidden = true
    $('#stage').inert = false
    $('#toolbar').hidden = false
    this.player.enabled = true
    const opener = this._dialogOpener
    this._dialogOpener = null
    const target = opener?.getClientRects().length ? opener : this.canvas
    target.focus({ preventScroll: true })
  }

  updateStatsLine() {
    const el = $('#perf')
    if (!el) return
    const parts = []
    parts.push(`${this.fps.toFixed(0)} FPS`)
    parts.push(`档位 ${QUALITY_NAMES[this.quality]}${this.autoQuality ? '(自动)' : ''}`)
    parts.push(`DPR ${this.renderer.getPixelRatio().toFixed(2)}`)
    if (this.collision.triangles) parts.push(`碰撞面 ${(this.collision.triangles / 1000).toFixed(0)}k`)
    if (this.sceneInfo) {
      const { size, autoScale, stats } = this.sceneInfo
      parts.push(`空间 ${size.x.toFixed(1)}×${size.z.toFixed(1)}×${size.y.toFixed(1)} m`)
      if (autoScale && autoScale !== 1) parts.push(`单位换算 ${autoScale}×`)
      if (stats) parts.push(`${(stats.triangles / 1000).toFixed(1)}k 面 / ${stats.textures} 贴图`)
    }
    parts.push(isTouch() ? '触屏' : '键鼠')
    el.textContent = parts.join('  ·  ')
  }

  /* ══════════════ UI 绑定 ══════════════ */

  bindUI() {
    // 启动页
    $$('[data-go]').forEach((b) =>
      b.addEventListener('click', () => {
        const go = b.dataset.go
        const fi = $('#file-input')
        if (go === 'model' && fi) fi.click()
        else if (go === 'plan') this.openPlanEditor()
        else if (go === 'sample') this.loadSample()
      })
    )

    const fileInput = $('#file-input')
    if (fileInput) {
      fileInput.addEventListener('change', () => {
        this.loadFiles(fileInput.files)
        fileInput.value = ''
      })
    }

    const dz = $('#dropzone')
    if (dz && fileInput) {
      dz.addEventListener('click', () => fileInput.click())
    }
    for (const type of ['dragenter', 'dragover']) {
      dz.addEventListener(type, (e) => {
        e.preventDefault()
        dz.classList.add('drag')
      })
    }
    for (const type of ['dragleave', 'drop']) {
      dz.addEventListener(type, () => dz.classList.remove('drag'))
    }
    // 整页拖放
    window.addEventListener('dragover', (e) => {
      e.preventDefault()
      $('#start').hidden = false
      dz.classList.add('drag')
    })
    window.addEventListener('drop', (e) => {
      e.preventDefault()
      dz.classList.remove('drag')
      if (e.dataTransfer?.files?.length) {
        droppedFiles(e.dataTransfer).then((files) => this.loadFiles(files))
          .catch((err) => this.fail(err, '无法读取拖入的文件'))
      }
    })

    // 工具条
    $$('#toolbar [data-act]').forEach((b) => b.addEventListener('click', () => this.act(b.dataset.act)))
    $$('#menu [data-act]').forEach((b) => b.addEventListener('click', () => this.act(b.dataset.act)))
    $$('#help [data-act]').forEach((b) => b.addEventListener('click', () => this.act(b.dataset.act)))

    // 设置滑块
    const s = $('#s-speed')
    s.addEventListener('input', () => {
      this.player.walkSpeed = Number(s.value)
      $('#v-speed').textContent = Number(s.value).toFixed(1)
      this.settings.speed = Number(s.value)
      this.saveSettings()
    })
    const fov = $('#s-fov')
    fov.addEventListener('input', () => {
      this.camera.fov = Number(fov.value)
      this.camera.updateProjectionMatrix()
      $('#v-fov').textContent = fov.value
      this.settings.fov = Number(fov.value)
      this.saveSettings()
    })
    const sens = $('#s-sens')
    sens.addEventListener('input', () => {
      this.player.sensitivity = Number(sens.value)
      $('#v-sens').textContent = Number(sens.value).toFixed(1)
      this.settings.sens = Number(sens.value)
      this.saveSettings()
    })
    const eye = $('#s-eye')
    eye.addEventListener('input', () => {
      this.player.eyeHeight = Number(eye.value)
      $('#v-eye').textContent = Number(eye.value).toFixed(2)
      this.settings.eye = Number(eye.value)
      this.saveSettings()
    })
    const q = $('#s-q')
    q.addEventListener('input', () => this.setQuality(Number(q.value)))

    const bind = (id, fn) => {
      const el = $(id)
      el.addEventListener('change', () => {
        fn(el.checked)
        this.settings[id.replace(/^#s-/, '')] = el.checked
        this.saveSettings()
      })
    }
    bind('#s-shadow', () => this.applyShadows())
    bind('#s-bob', (v) => {
      this.player.bobEnabled = v
    })
    bind('#s-map', (v) => {
      $('#minimap-wrap').hidden = !v || !this.minimap.plan
    })
    bind('#s-ceiling', () => this.applyCeilingVisibility())

    // 小地图切换
    $('#mm-mode').addEventListener('click', (e) => {
      e.stopPropagation()
      const m = this.minimap
      const modes = ['俯视', '跟随朝向']
      const cur = m.rotateWithPlayer ? 1 : 0
      const next = (cur + 1) % 2
      m.rotateWithPlayer = next === 1
      $('#mm-mode').textContent = modes[next]
      m.fit()
    })
    $('#minimap').addEventListener('click', (e) => {
      const w = $('#minimap-wrap')
      if (e.shiftKey) {
        w.classList.toggle('big')
        this.minimap.fit()
      }
    })

    // 画布点击 → 锁鼠标
    // 只在用户主动点画面时锁定。初次进入时点工具栏不能抢走焦点。
    this.canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !this.ready || !this.player.enabled || isTouch()) return
      this.canvas.focus({ preventScroll: true })
      if (!this.player.locked) this.player.requestLock()
    })

    // 玩家回调
    this.player.onPointerLockChange = (locked) => {
      $('#crosshair').hidden = !locked
      if (locked && !this._hinted.has('lock')) {
        this._hinted.add('lock')
        this.showHint('WASD 走动 · Shift 快走 · Q/E 升降 · 按 H 看全部操作')
      }
    }
    this.player.onGroundFail = () => toast('掉下去了，已把你送回起点')

    // 键盘快捷键
    window.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || e.isComposing || !$('#plan-editor').hidden) return
      const dialog = $('.sheet[role="dialog"]:not([hidden])')
      if (dialog) {
        // 设置中的滑块、复选框也应能用 Esc 关闭，对话框内不触发漫游快捷键。
        if (e.key === 'Escape' || (dialog.id === 'help' && e.code === 'KeyH' && !e.repeat)) {
          e.preventDefault()
          this.act(dialog.id === 'menu' ? 'close-menu' : 'close-help')
        } else if (e.key === 'Tab') {
          const controls = $$('button, input, select, textarea, a[href]', dialog)
            .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length)
          const first = controls[0]
          const last = controls[controls.length - 1]
          if (first && document.activeElement === (e.shiftKey ? first : last)) {
            e.preventDefault()
            ;(e.shiftKey ? last : first).focus()
          }
        }
        return
      }
      if (!this.ready || !this.player.enabled || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return
      if (e.target?.matches?.('input, textarea, select, [contenteditable="true"]')) return
      switch (e.code) {
        case 'KeyH':
          this.act('help')
          break
        case 'KeyR':
          this.player.respawn()
          toast('已回到起点')
          break
        case 'KeyM': {
          const w = $('#minimap-wrap')
          if (w.hidden) {
            w.hidden = false
            this.minimap.fit()
          } else {
            const order = ['', 'mini', 'big']
            const cur = w.classList.contains('big') ? 2 : w.classList.contains('mini') ? 1 : 0
            const next = (cur + 1) % 3
            w.classList.remove('big', 'mini')
            if (order[next]) w.classList.add(order[next])
            this.minimap.fit()
          }
          break
        }
        case 'KeyF':
          this.player.setFly(!this.player.fly)
          toast(this.player.fly ? '自由飞行：Q 下降 / E 上升' : '回到步行模式')
          break
        default:
          break
      }
    })
  }

  applyCeilingVisibility() {
    const el = $('#s-ceiling')
    const show = el ? el.checked : false
    this.sceneRoot.traverse((o) => {
      if (o.userData && (o.userData.isCeiling || o.userData.hideWithCeiling)) o.visible = show
    })
  }

  act(name) {
    switch (name) {
      case 'menu':
        this.updateShareControls()
        this.showSheet('#menu')
        break
      case 'close-menu':
        if (this.current) this.hideSheets()
        else this.showSheet('#start')
        break
      case 'help':
        this.showSheet('#help')
        break
      case 'close-help':
        if (this.current) this.hideSheets()
        else this.showSheet('#start')
        break
      case 'reset':
        this.player.respawn()
        toast('已回到起点')
        break
      case 'shot':
        this.snapshot()
        break
      case 'full':
        this.toggleFullscreen()
        break
      case 'share':
        this.share()
        break
      case 'upload':
        this.uploadCurrent()
        break
      case 'back':
        this._clearScene()
        this.player.enabled = false
        $('#toolbar').hidden = true
        this.showSheet('#start')
        break
      default:
        break
    }
  }

  /* ══════════════ 截图 / 分享 / 上传 ══════════════ */

  snapshot() {
    try {
      this.renderer.render(this.scene, this.camera)
      const url = this.renderer.domElement.toDataURL('image/png')
      const a = document.createElement('a')
      a.href = url
      a.download = `${(this.current?.name || '看房').replace(/[\\/:*?"<>|]/g, '_')}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`
      a.click()
      toast('截图已保存')
    } catch (err) {
      toast('截图失败：' + (err?.message || err))
    }
  }

  toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => toast('该浏览器不支持全屏'))
    } else {
      document.exitFullscreen?.()
    }
  }

  updateShareControls() {
    const upload = $('#menu [data-act="upload"]')
    if (upload) {
      upload.hidden = !this.canUpload || !uploadCandidate(this.current)
      upload.disabled = !!this.current?.uploading
      upload.textContent = upload.disabled ? '正在上传…' : '上传到服务器'
    }
    const share = $('#menu [data-act="share"]')
    if (share) {
      const action = shareAction(this.current, location.href, this.canUpload)
      share.textContent = action.json ? '导出户型 JSON' : action.url ? '复制分享链接' : '如何分享'
    }
  }

  async share() {
    const { url, local, json, message } = shareAction(this.current, location.href, this.canUpload)
    if (message) return toast(message, 5500)
    if (json) {
      const blob = new Blob([json], { type: 'application/json' })
      if (blob.size > MAX_PLAN_BYTES) return toast('户型数据超过 32 MB，请减少墙段后再导出')
      downloadBlob(blob, 'house-tour-plan.json')
      toast('户型已导出，不含底图。对方把 JSON 拖进首页即可打开。', 5500)
      return
    }
    const ok = await copyText(url)
    if (!ok) window.prompt('请手动复制完整链接：', url)
    if (local) {
      toast((ok ? '已复制本机链接。' : '') + '此地址仅本机可用。分享给同一 Wi-Fi 下的设备，请用终端显示的局域网地址打开后再复制。', 7200)
    } else if (ok) toast('分享链接已复制到剪贴板')
  }

  async uploadCurrent() {
    const scene = this.current
    if (!this.canUpload) return toast('当前页面不支持上传。请在运行服务器的电脑上打开 localhost。', 5000)
    if (scene?.uploading) return
    if (!uploadCandidate(scene)) return toast('请先导入单个本机模型或包含全部贴图的 ZIP。')
    scene.uploading = true
    this.updateShareControls()
    try {
      if (await uploadScene(scene, () => this.current === scene)) {
        toast('已上传，可以复制此模型的分享链接。')
        this.refreshRecent()
      }
    } catch (err) {
      if (scene === this.current) toast('上传失败：' + (err?.message || err), 5000)
    } finally {
      scene.uploading = false
      if (scene === this.current) this.updateShareControls()
    }
  }

  openSharedPlan(json) {
    const payload = JSON.parse(json)
    if (payload?.v !== 1 || !Array.isArray(payload.walls) || payload.walls.length > 5000 ||
        payload.walls.some(w => w?.o?.length > 64)) {
      throw new Error('需要 v1 户型 JSON，最多 5000 段墙、每段最多 64 个洞口')
    }
    const data = PlanEditor.deserialize(payload)
    if (!data.walls.some(w => Math.hypot(w.bx - w.ax, w.bz - w.az) > 0.2 * data.ppm)) {
      throw new Error('户型里没有可生成的墙段')
    }
    this.plan.restore(data)
    this.buildFromPlan(this.plan.toWalls(), { height: data.wallHeight, name: '分享的户型' })
  }

  async loadPlanFile(file) {
    try {
      if (file.size > MAX_PLAN_BYTES) throw new Error('户型 JSON 不能超过 32 MB')
      this.openSharedPlan(await file.text())
    } catch (err) {
      toast('导入户型失败：' + (err?.message || err), 5200)
    }
  }

  /* ══════════════ 最近模型 ══════════════ */

  async refreshRecent() {
    const wrap = $('#recent')
    const list = $('#recent-list')
    try {
      // 静态站不会提供模型列表或上传接口，不向 Pages 请求不存在的 API。
      const head = await fetch('./index.html', { method: 'HEAD', cache: 'no-store' })
      if (head.headers.get('X-House-Tour-Api') !== '1') {
        this.canUpload = false
        wrap.hidden = true
        return
      }
      const res = await fetch('./_models', { cache: 'no-store' })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const { models, canUpload } = await res.json()
      this.canUpload = canUpload === true
      if (!models?.length) {
        wrap.hidden = true
        return
      }
      wrap.hidden = false
      list.innerHTML = ''
      for (const m of models.slice(0, 14)) {
        const b = document.createElement('button')
        b.className = 'rchip'
        const name = document.createElement('span')
        name.textContent = m.name
        const sz = document.createElement('span')
        sz.className = 'sz'
        sz.textContent = formatBytes(m.size)
        b.append(name, sz)
        b.addEventListener('click', () => this.loadUrl(m.url))
        list.appendChild(b)
      }
    } catch {
      this.canUpload = false
      wrap.hidden = true
    } finally {
      this.updateShareControls()
    }
  }

  /* ══════════════ 户型图编辑器 ══════════════ */

  openPlanEditor() {
    this.showSheet('#plan-editor')
    const side = $('.pe-side')
    const toggle = $('[data-pe="side-toggle"]')
    const syncDrawer = () => {
      const narrow = window.matchMedia('(max-width: 760px)').matches
      const open = side.classList.contains('open')
      side.inert = narrow && !open
      toggle.setAttribute('aria-expanded', String(open))
    }
    syncDrawer()
    const first = side.inert ? toggle : $('[data-pe="pick-image"]')
    first?.focus({ preventScroll: true })
    this.plan.resize()
    this.plan.fitView()
    this.plan.setTool(this.plan.tool)
    this.plan._changed()

    // 绑定一次
    if (!this._planBound) {
      this._planBound = true
      const pe = this.plan
      window.matchMedia('(max-width: 760px)').addEventListener('change', syncDrawer)
      const closeDrawer = () => {
        if (!side.classList.contains('open')) return
        side.classList.remove('open')
        syncDrawer()
        if (side.inert) toggle.focus({ preventScroll: true })
      }

      $$('[data-pe]').forEach((b) =>
        b.addEventListener('click', async () => {
          const a = b.dataset.pe
          if (a === 'pick-image') $('#plan-file').click()
          else if (a === 'gen-demo') pe.loadDemo()
          else if (a === 'undo') pe.undo()
          else if (a === 'clear') {
            pe.push()
            pe.walls = []
            pe._changed()
          } else if (a === 'calib-apply') this.applyCalibration()
          else if (a === 'side-toggle') {
            side.classList.toggle('open')
            syncDrawer()
            if (!side.inert) $('[data-pe="pick-image"]').focus({ preventScroll: true })
          } else if (a === 'close') this.closePlanEditor()
          else if (a === 'build') this.buildFromPlanEditor()
          else if (a === 'fit') {
            pe.fitView()
            pe.draw()
          }
        })
      )

      $$('.tool').forEach((b) => b.addEventListener('click', () => {
        pe.setTool(b.dataset.tool)
        closeDrawer()
      }))
      $('#plan-file').addEventListener('change', (e) => {
        const f = e.target.files?.[0]
        if (f) pe.loadImageFile(f)
        e.target.value = ''
      })

      // 拖动滑块只记一次撤销，避免一次调节挤掉整段描墙历史。
      const bindDimension = (id, apply) => {
        const input = $('#' + id)
        let editing = false
        input.addEventListener('input', () => {
          if (!editing) pe.push()
          editing = true
          apply(Number(input.value))
          pe._changed()
        })
        input.addEventListener('change', () => { editing = false })
        input.addEventListener('blur', () => { editing = false })
      }
      bindDimension('pe-h', value => { pe.wallHeight = value })
      bindDimension('pe-t', value => {
        pe.wallThickness = value * pe.ppm
        for (const w of pe.walls) w.t = pe.wallThickness
      })
      bindDimension('pe-d', value => { pe.doorWidth = value * pe.ppm })
      $('#pe-calb').addEventListener('input', () => {
        if (pe.calib) pe.draw()
      })
      $('#pe-snap').addEventListener('change', (e) => {
        pe.snap = e.target.checked
      })
      // 有的版本没有这个开关，存在才绑定
      const floorToggle = $('#pe-floor')
      if (floorToggle) {
        floorToggle.addEventListener('change', (e) => {
          pe.makeFloor = e.target.checked
        })
      }

      // 侧栏里额外标定工具按钮（和画布上的「标定」是同一个工具）
      $$('[data-tool="calibrate"]').forEach((b) =>
        b.addEventListener('click', () => {
          pe.calib = null
          pe.setTool('calibrate')
          closeDrawer()
          toast('在图上点两处已知距离的两端，再填实际米数并点「应用」')
        })
      )

      // 点门洞工具时，先让用户在墙上点一下
      pe.canvas.addEventListener('click', (e) => {
        if (pe.tool !== 'door') return
        const r = pe.canvas.getBoundingClientRect()
        const p = pe.toWorld(e.clientX - r.left, e.clientY - r.top)
        const i = pe.hitWall(p, 14 / pe.view.k)
        if (i === null) {
          toast('请点在墙上')
          return
        }
        const w = pe.walls[i]
        const len = Math.hypot(w.bx - w.ax, w.bz - w.az)
        const c = pe._distOn(w, p)
        const dw = Math.min(pe.doorWidth, len * 0.7)
        if (len - dw < 0.4 * pe.ppm) {
          toast('这段墙太短，开不了门洞')
          return
        }
        pe.push()
        w.openings = w.openings || []
        // 位置和已有的重叠就往旁边挪
        let place = clamp(c, dw / 2 + 0.1 * pe.ppm, len - dw / 2 - 0.1 * pe.ppm)
        for (const o of w.openings) {
          if (Math.abs(o.c - place) < (o.w + dw) / 2) {
            place = clamp(o.c + (o.w + dw) / 2, dw / 2, len - dw / 2)
          }
        }
        w.openings.push({ type: 'door', c: place, w: dw, head: 2.1 })
        pe._changed()
        toast('已开门洞')
      })
    }
    void this
  }

  /** 把用户在图上点的两处距离换算成比例尺 */
  applyCalibration() {
    const pe = this.plan
    const c = pe.calib
    if (!c || !c.a || !c.b) {
      toast('先在图上点两处已知距离的两端（左侧「比例标定」按钮，或按 5）')
      return
    }
    const input = $('#pe-calb')
    const meters = input.valueAsNumber
    if (!Number.isFinite(meters) || meters < Number(input.min) || meters > Number(input.max)) {
      toast(`请填写 ${input.min} 到 ${input.max} 米之间的实际距离`)
      input.focus()
      return
    }
    const px = Math.hypot(c.b.x - c.a.x, c.b.z - c.a.z)
    if (px < 8) {
      toast('两点太近了，重新点一下更远的两处')
      return
    }
    const newPpm = px / meters
    try {
      pe.calibrate(newPpm)
    } catch (err) {
      if (!(err instanceof RangeError)) throw err
      toast(err.message)
      return
    }
    toast(`比例尺已设定：1 米 ≈ ${newPpm.toFixed(1)} 像素（图上 ${px.toFixed(0)}px = ${meters} 米）`)
  }

  closePlanEditor() {
    $('#plan-editor').hidden = true
    if (!this.current) this.showSheet('#start')
    else this.hideSheets()
  }

  buildFromPlanEditor() {
    const walls = this.plan.toWalls()
    if (!walls.length) {
      toast('先描几段墙')
      return
    }
    $('#plan-editor').hidden = true
    this.buildFromPlan(walls, {
      height: this.plan.wallHeight,
      thickness: this.plan.wallThickness / this.plan.ppm,
      name: this.plan.image ? '户型图 · ' + (this.plan.image.name || '自建') : '自建户型',
    })
  }

  /* ══════════════ 小地图 ══════════════ */

  bindMinimap() {
    // 画布尺寸跟随 CSS 盒子；点小地图把玩家挪过去
    this.minimap.resize()
    this.minimap.onPick = ({ x, z }) => {
      if (!this.ready) return
      const p = new THREE.Vector3(x, this.player.position.y, z)
      if (!this.collision.empty) {
        const g = this.collision.groundAt(x, z, p.y, 400, this.player.stepUp)
        if (g === null || this.collision.ceilingAt(x, z, g + 0.005, this.player.height - 0.006) !== null) {
          this.showHint('此处空间不足，请选择其他位置')
          return
        }
        p.y = g
        this.collision.pushOut(p, this.player.radius, this.player.height)
      }
      this.player.placeAt(p, this.player.yaw, false)
      this.showHint('已移动到点击位置')
    }
  }

  /* ══════════════ 触屏 ══════════════ */

  bindJoystick() {
    if (!isTouch()) return
    $('#joystick').hidden = false
    $('#touch-actions').hidden = false
    $('.touch-only')?.classList.remove('hide')
    const joy = new Joystick($('#joystick'), $('#joy-base'), $('#joy-nub'), (x, y) => {
      this.player.joy.x = x
      this.player.joy.y = y
    })
    this.joystick = joy
    $$('#touch-actions [data-act]').forEach((b) =>
      b.addEventListener('pointerdown', () => {
        const a = b.dataset.act
        if (a === 'run') {
          this.player.running = !this.player.running
          b.classList.toggle('on', this.player.running)
        } else if (a === 'up') {
          this.player.keys.add('KeyE')
        } else if (a === 'down') {
          this.player.keys.add('KeyQ')
        }
      })
    )
    $$('#touch-actions [data-act]').forEach((b) => {
      const release = () => {
        const a = b.dataset.act
        if (a === 'up') this.player.keys.delete('KeyE')
        if (a === 'down') this.player.keys.delete('KeyQ')
        if (a !== 'run') b.classList.remove('on')
      }
      b.addEventListener('pointerup', release)
      // 手指被系统手势/来电打断时不会收到 pointerup，按键会一直卡住，这里兜住
      b.addEventListener('pointercancel', release)
      b.addEventListener('pointerleave', release)
      b.addEventListener('lostpointercapture', release)
    })
  }

  /* ══════════════ 设置持久化 ══════════════ */

  loadSettings() {
    try {
      return JSON.parse(localStorage.getItem('house-tour-settings') || '{}')
    } catch {
      return {}
    }
  }

  saveSettings() {
    try {
      localStorage.setItem('house-tour-settings', JSON.stringify(this.settings))
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
  }

  applySettings() {
    const s = this.settings
    if (s.speed) {
      this.player.walkSpeed = s.speed
      $('#s-speed').value = s.speed
      $('#v-speed').textContent = Number(s.speed).toFixed(1)
    }
    if (s.fov) {
      this.camera.fov = s.fov
      this.camera.updateProjectionMatrix()
      $('#s-fov').value = s.fov
      $('#v-fov').textContent = s.fov
    }
    if (s.sens) {
      this.player.sensitivity = s.sens
      $('#s-sens').value = s.sens
      $('#v-sens').textContent = Number(s.sens).toFixed(1)
    }
    if (s.eye) {
      this.player.eyeHeight = s.eye
      $('#s-eye').value = s.eye
      $('#v-eye').textContent = Number(s.eye).toFixed(2)
    }
    for (const [k, id] of [
      ['#s-shadow', 'shadow'],
      ['#s-bob', 'bob'],
      ['#s-map', 'map'],
      ['#s-ceiling', 'ceiling'],
    ]) {
      if (s[id] !== undefined) $(k).checked = s[id]
    }
    this.player.bobEnabled = $('#s-bob').checked
    this.setQuality(s.quality ?? 0, { force: true, save: false })
  }

  /* ══════════════ 深链接 ══════════════ */

  async handleDeepLink() {
    const p = new URLSearchParams(location.search)
    if (p.get('s') === '1') {
      this.loadSample()
      return
    }
    // 只允许加载本站 models/ 目录里的文件。不限制的话 ?m=//evil.com/x.glb 这种
    // 协议相对地址也能过正则，等于让链接随便指去外部地址加载内容。
    const m = p.get('m')
    if (isModelPath(m)) {
      await this.loadUrl(m, { unit: p.get('unit') || 'auto', entry: p.get('entry') })
      return
    } else if (m) {
      toast('分享链接里的模型地址不合法，只能是 models/ 下的文件')
    }
    const planStr = p.get('p')
    if (planStr) {
      try {
        this.openSharedPlan(b64decode(planStr))
        return
      } catch (err) {
        toast('分享链接里的户型数据解析失败：' + (err?.message || err))
      }
    }
    this.showSheet('#start')
  }
}

function extOf(name) {
  const i = String(name).lastIndexOf('.')
  return i < 0 ? '' : String(name).slice(i).toLowerCase()
}

// 由页面入口统一处理模块加载、构造、异步初始化三个阶段的异常。
export async function start() {
  const app = new App()
  window.__tour = app
  await app.init()
}

// 方便排查
window.addEventListener('error', (e) => {
  console.error('[window error]', e.message)
})
window.addEventListener('unhandledrejection', (e) => {
  console.error('[unhandled]', e.reason)
})
