'use strict'

const {
  app,
  BrowserWindow,
  ipcMain,
  clipboard,
  globalShortcut,
  Tray,
  Menu,
  screen,
  desktopCapturer,
  nativeImage,
  systemPreferences,
  Notification,
  dialog,
  shell
} = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const storage = require('./storage')
const {
  recognize,
  recognizeOcr,
  translateText,
  translatePlain,
  recognizeXfyun,
  translateXfyun,
  OCR_ONLY_MODELS,
  TRANSLATE_MODEL
} = require('./glm')

const MAIN_WIDTH = 900
const MAIN_HEIGHT = 580
const MAX_IMAGE_EDGE = 1600
const MIN_IMAGE_EDGE = 48
const JPEG_QUALITY = 85
const MIN_SELECTION = 8
const HIDE_DELAY = 100
const TRIGGER_BUTTON_CODES = { middle: 3, x1: 4, x2: 5 }
const ESC_KEY = 1
const DEFAULT_HOLD_MS = 500
// 开机自启时带上这个参数，启动后只留在托盘，不弹主窗口
const HIDDEN_ARG = '--hidden'

const devUrl = (process.env.ELECTRON_START_URL || '').replace(/\/$/, '')
const launchHidden = process.argv.includes(HIDDEN_ARG)

let mainWindow = null
let captureWindow = null
let captureWindowReady = false
let tray = null
let pendingShot = null
let isQuitting = false
let trayHintShown = false
let uiohook = null
let holdTimer = null
let holdThreshold = DEFAULT_HOLD_MS
let triggerType = 'mouse'
let triggerButton = 'middle'
let ocrInFlight = false
let registeredHotkey = ''
let registeredWakeHotkey = ''
let registeredTranslateHotkey = ''
// 截图开始前主窗口是否在前台：决定取消截图后要不要把它叫回来
let mainWasOnScreen = false

function preloadPath() {
  return path.join(__dirname, 'preload.js')
}

function iconPath(file) {
  return path.join(__dirname, 'assets', file)
}

// 窗口与托盘用同一枚线装图标；托盘尺寸小，单独用 32px 那份
function windowIcon() {
  return nativeImage.createFromPath(iconPath('icon.png'))
}

function trayIcon() {
  const image = nativeImage.createFromPath(iconPath('tray.png'))
  // macOS 菜单栏图标通常按 18px 显示，直接放 32px 会偏大
  return process.platform === 'darwin' ? image.resize({ width: 18, height: 18 }) : image
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function linuxAutostartFile() {
  return path.join(app.getPath('home'), '.config', 'autostart', 'shizi.desktop')
}

// Linux 没有 setLoginItemSettings，按 freedesktop 规范写 ~/.config/autostart 下的 desktop 文件
function writeLinuxAutostart(enabled) {
  const file = linuxAutostartFile()
  if (!enabled) {
    fs.rmSync(file, { force: true })
    return
  }
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=拾字',
    `Exec="${process.execPath}" ${HIDDEN_ARG}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, entry, 'utf8')
}

function applyAutoLaunch(enabled) {
  // 开发模式下 process.execPath 是 electron.exe，注册进开机项只会开机弹出空 Electron
  if (!app.isPackaged) return
  try {
    if (process.platform === 'linux') {
      writeLinuxAutostart(enabled)
      return
    }
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: enabled && process.platform === 'darwin',
      path: process.execPath,
      args: [HIDDEN_ARG]
    })
  } catch (err) {
    console.error('[autostart] 开机启动设置失败', err)
  }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

// 页面还没加载完时先排队，等 did-finish-load 再发，避免快捷键在启动瞬间按下的通知丢失
function sendWhenReady(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
    })
    return
  }
  mainWindow.webContents.send(channel, payload)
}

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

// 全局唤醒：无论窗口在托盘、最小化还是被其它窗口挡住，都把它提到前台
function wakeMain() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (process.platform === 'win32') {
    // Windows 会限制后台进程抢前台，临时置顶一下更稳，随即恢复
    mainWindow.setAlwaysOnTop(true)
    mainWindow.show()
    mainWindow.focus()
    mainWindow.setAlwaysOnTop(false)
    return
  }
  if (process.platform === 'darwin') {
    showMain()
    app.focus({ steal: true })
    return
  }
  showMain()
}

// 翻译快捷键：把窗口唤到前台，并让页面切到文字翻译界面
function openTranslateView() {
  wakeMain()
  sendWhenReady('app:open-translate')
}

// 仅隐藏窗口、保留托盘图标；没有托盘时退回普通最小化，避免窗口再也找不回来
function hideToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!tray) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.minimize()
    return
  }
  mainWindow.hide()
  if (!trayHintShown) {
    trayHintShown = true
    notifyTrayHint()
  }
}

function notifyTrayHint() {
  const title = '拾字已收进托盘'
  const body = '长按鼠标中键随时截屏，右键托盘可退出。'
  if (process.platform === 'win32' && tray) {
    tray.displayBalloon({ title, content: body })
    return
  }
  if (Notification.isSupported()) {
    try {
      new Notification({ title, body }).show()
    } catch (err) {
      console.error('[notify] 托盘提示失败', err)
    }
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: MAIN_WIDTH,
    height: MAIN_HEIGHT,
    minWidth: 820,
    minHeight: 520,
    show: false,
    frame: false,
    backgroundColor: '#f4f1e9',
    title: '拾字',
    icon: windowIcon(),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  mainWindow.setMenuBarVisibility(false)

  if (devUrl) {
    mainWindow.loadURL(devUrl)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  mainWindow.once('ready-to-show', () => {
    // 开机自启只驻留托盘，等用户主动唤起
    if (!launchHidden) mainWindow.show()
  })

  mainWindow.on('close', (event) => {
    if (isQuitting) return
    // 没有托盘可用时（部分 Linux 桌面），关闭窗口即退出，避免窗口再也打不开
    if (!tray) {
      isQuitting = true
      return
    }
    event.preventDefault()
    mainWindow.hide()
    if (!trayHintShown) {
      trayHintShown = true
      notifyTrayHint()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) || url.startsWith('x-apple.systempreferences:')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })
}

function createTray() {
  try {
    tray = new Tray(trayIcon())
    tray.setToolTip('拾字 · 长按鼠标中键截屏')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '开始截图', click: () => { startCapture() } },
      { label: '显示主窗口', click: () => { showMain() } },
      { type: 'separator' },
      { label: '退出拾字', click: () => { isQuitting = true; app.quit() } }
    ]))
    tray.on('click', () => {
      if (mainWindow && mainWindow.isVisible()) {
        mainWindow.hide()
      } else {
        showMain()
      }
    })
  } catch (err) {
    console.error('[tray] 托盘不可用', err)
    tray = null
  }
}

function hideCaptureWindow() {
  if (captureWindow && !captureWindow.isDestroyed()) captureWindow.hide()
}

function cancelCapture() {
  pendingShot = null
  hideCaptureWindow()
  // 截图前主窗口就在托盘里时，取消后保持隐形，不要把前台抢回来
  if (mainWasOnScreen) showMain()
  mainWasOnScreen = false
}

// 遮罩窗口只创建一次并常驻内存，截图时只需换图并显示，省掉创建窗口 + 加载页面的耗时
function createCaptureWindow(bounds) {
  captureWindowReady = false
  captureWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    backgroundColor: '#000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  captureWindow.setAlwaysOnTop(true, 'screen-saver')
  // Windows 创建窗口时会把普通窗口压到工作区高度，导致截图图片被纵向压缩、任务栏重复
  captureWindow.setBounds(bounds, false)

  captureWindow.on('closed', () => {
    captureWindow = null
    captureWindowReady = false
    if (pendingShot) {
      pendingShot = null
      if (mainWasOnScreen) showMain()
      mainWasOnScreen = false
    }
  })

  captureWindow.webContents.on('did-finish-load', () => {
    captureWindowReady = true
  })

  if (devUrl) {
    captureWindow.loadURL(`${devUrl}/capture.html`)
  } else {
    captureWindow.loadFile(path.join(__dirname, '../dist/capture.html'))
  }
}

function prewarmCaptureWindow() {
  if (captureWindow && !captureWindow.isDestroyed()) return
  createCaptureWindow(screen.getPrimaryDisplay().bounds)
}

function sendCaptureInit() {
  if (!captureWindow || captureWindow.isDestroyed() || !pendingShot) return
  captureWindow.webContents.send('capture:init', {
    dataUrl: pendingShot.displayUrl,
    width: pendingShot.bounds.width,
    height: pendingShot.bounds.height
  })
}

function showCaptureWindow(display) {
  const { bounds } = display
  captureWindow.setBounds(bounds, false)
  // 预热窗口的页面已经加载完，这里直接把截图推过去；若还没加载完，等加载后再补发
  if (captureWindowReady) sendCaptureInit()
  else captureWindow.webContents.once('did-finish-load', sendCaptureInit)
  captureWindow.show()
  captureWindow.focus()
  captureWindow.webContents.focus()
  captureWindow.setBounds(bounds, false)
  captureWindow.setAlwaysOnTop(true, 'screen-saver')
}

function openCaptureWindow(display) {
  if (captureWindow && !captureWindow.isDestroyed()) {
    showCaptureWindow(display)
    return
  }

  const { bounds } = screen.getPrimaryDisplay()
  createCaptureWindow(bounds)
  captureWindow.once('ready-to-show', () => {
    if (captureWindow) showCaptureWindow(display)
  })
}

async function startCapture() {
  if (ocrInFlight) {
    showMain()
    return
  }
  if (pendingShot || (captureWindow && captureWindow.isVisible())) {
    if (captureWindow && captureWindow.isVisible()) captureWindow.focus()
    return
  }

  if (process.platform === 'darwin') {
    const status = systemPreferences.getMediaAccessStatus('screen')
    if (status === 'denied' || status === 'restricted') {
      showMain()
      send('ocr:event', {
        type: 'error',
        code: 'SCREEN_PERMISSION',
        message: 'macOS 需要「屏幕录制」权限：到系统设置 → 隐私与安全性 → 屏幕录制，勾选拾字后重启应用。'
      })
      return
    }
  }

  try {
    const point = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(point)
    const size = {
      width: Math.round(display.size.width * display.scaleFactor),
      height: Math.round(display.size.height * display.scaleFactor)
    }

    if (mainWindow && mainWindow.isVisible()) {
      // 最小化也算不在前台，取消截图时不该顺带还原窗口
      mainWasOnScreen = !mainWindow.isMinimized()
      mainWindow.hide()
    } else {
      mainWasOnScreen = false
    }
    await delay(HIDE_DELAY)

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: size,
      fetchWindowIcons: false
    })
    const source = sources.find((item) => String(item.display_id) === String(display.id)) || sources[0]

    if (!source || source.thumbnail.isEmpty()) {
      throw new Error('桌面画面为空')
    }

    pendingShot = {
      // 原始位图留着做裁剪（无损）；遮罩层只传体积更小的 JPEG，
      // 避免 2K/4K 全屏 PNG 的编码与 IPC 传输卡顿
      image: source.thumbnail,
      displayUrl: `data:image/jpeg;base64,${source.thumbnail.toJPEG(92).toString('base64')}`,
      bounds: display.bounds
    }
    openCaptureWindow(display)
  } catch (err) {
    console.error('[capture] 截屏失败', err)
    pendingShot = null
    showMain()
    // macOS 首次截图会弹权限申请；若被拒绝，给出可操作提示而不是笼统的失败
    if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      send('ocr:event', {
        type: 'error',
        code: 'SCREEN_PERMISSION',
        message: 'macOS 需要「屏幕录制」权限：到系统设置 → 隐私与安全性 → 屏幕录制，勾选拾字后重启应用。'
      })
      return
    }
    send('ocr:event', { type: 'error', code: 'CAPTURE', message: '没能抓取屏幕画面，请再试一次。' })
  }
}

function clearHoldTimer() {
  if (holdTimer) {
    clearTimeout(holdTimer)
    holdTimer = null
  }
}

function setupMouseHook() {
  if (process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland') {
    console.warn('[platform] Wayland 会话下全局鼠标/键盘监听可能不可用，可用托盘菜单「开始截图」')
  }

  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
    // 传 true 会弹出系统的「辅助功能」授权引导
    console.warn('[platform] 未获得辅助功能权限，全局鼠标监听可能无效')
    systemPreferences.isTrustedAccessibilityClient(true)
  }

  try {
    const { uIOhook } = require('uiohook-napi')
    uiohook = uIOhook

    uIOhook.on('mousedown', (event) => {
      if (triggerType !== 'mouse') return
      if (event.button !== TRIGGER_BUTTON_CODES[triggerButton]) return
      if (captureWindow && captureWindow.isVisible()) return
      clearHoldTimer()
      holdTimer = setTimeout(() => {
        holdTimer = null
        startCapture()
      }, holdThreshold)
    })

    uIOhook.on('mouseup', (event) => {
      if (triggerType !== 'mouse') return
      if (event.button !== TRIGGER_BUTTON_CODES[triggerButton]) return
      clearHoldTimer()
    })

    // 兜底：遮罩不一定能拿到系统键盘焦点，用全局钩子保证 Esc 随时可取消
    uIOhook.on('keydown', (event) => {
      if (event.keycode !== ESC_KEY) return
      if (captureWindow && captureWindow.isVisible()) cancelCapture()
    })

    uIOhook.start()
  } catch (err) {
    console.error('[mouse] 全局鼠标监听启动失败', err)
    if (Notification.isSupported()) {
      try {
        new Notification({
          title: '全局按键监听未启用',
          body: '当前系统不支持全局鼠标监听，请用托盘菜单「开始截图」。'
        }).show()
      } catch (notifyErr) {
        console.error('[notify] 监听失败提示未发出', notifyErr)
      }
    }
  }
}

function stopMouseHook() {
  clearHoldTimer()
  if (!uiohook) return
  try {
    uiohook.stop()
  } catch (err) {
    console.error('[mouse] 全局鼠标监听停止失败', err)
  }
  uiohook = null
}

function unregisterHotkey(accelerator) {
  if (!accelerator) return
  try {
    globalShortcut.unregister(accelerator)
  } catch (err) {
    console.error('[hotkey] 注销失败', accelerator, err)
  }
}

function registerHotkey(accelerator, handler) {
  if (!accelerator) return true
  try {
    return globalShortcut.register(accelerator, handler)
  } catch (err) {
    console.error('[hotkey] 注册失败', accelerator, err)
    return false
  }
}

// 截屏、唤醒、翻译三个全局快捷键一起更新：先注销旧的，任一注册失败就完整回滚，
// 避免快捷键互换或冲突时出现“旧的没了、新的没生效”。
function applyShortcuts(shotAccelerator, wakeAccelerator, translateAccelerator) {
  const nextShot = typeof shotAccelerator === 'string' ? shotAccelerator.trim() : ''
  const nextWake = typeof wakeAccelerator === 'string' ? wakeAccelerator.trim() : ''
  const nextTranslate = typeof translateAccelerator === 'string' ? translateAccelerator.trim() : ''
  const used = [nextShot, nextWake, nextTranslate].filter(Boolean).map((item) => item.toLowerCase())
  if (new Set(used).size !== used.length) {
    return { ok: false, message: '快捷键不能重复，请为截屏、唤醒、翻译分别设置不同的组合。' }
  }
  if (
    nextShot === registeredHotkey &&
    nextWake === registeredWakeHotkey &&
    nextTranslate === registeredTranslateHotkey
  ) {
    return { ok: true }
  }

  const prevShot = registeredHotkey
  const prevWake = registeredWakeHotkey
  const prevTranslate = registeredTranslateHotkey
  unregisterHotkey(prevShot)
  unregisterHotkey(prevWake)
  unregisterHotkey(prevTranslate)

  let ok = registerHotkey(nextShot, () => startCapture())
  if (ok) ok = registerHotkey(nextWake, () => wakeMain())
  if (ok) ok = registerHotkey(nextTranslate, () => openTranslateView())
  if (!ok) {
    unregisterHotkey(nextShot)
    unregisterHotkey(nextWake)
    unregisterHotkey(nextTranslate)
    registerHotkey(prevShot, () => startCapture())
    registerHotkey(prevWake, () => wakeMain())
    registerHotkey(prevTranslate, () => openTranslateView())
    return { ok: false, message: '该快捷键已被其他程序占用，请换一个组合。' }
  }

  registeredHotkey = nextShot
  registeredWakeHotkey = nextWake
  registeredTranslateHotkey = nextTranslate
  return { ok: true }
}

function fitLongEdge(image, maxEdge) {
  const { width, height } = image.getSize()
  const longEdge = Math.max(width, height)
  if (longEdge <= maxEdge) return image
  const ratio = maxEdge / longEdge
  return image.resize({
    width: Math.round(width * ratio),
    height: Math.round(height * ratio),
    quality: 'good'
  })
}

// DeepSeek-OCR 要求宽高都大于 28px，过矮的单行文字会被直接拒绝
function ensureMinEdge(image, minEdge) {
  const { width, height } = image.getSize()
  if (width >= minEdge && height >= minEdge) return image
  const shortEdge = Math.max(1, Math.min(width, height))
  const longEdge = Math.max(1, Math.max(width, height))
  const ratio = Math.min(minEdge / shortEdge, MAX_IMAGE_EDGE / longEdge)
  if (ratio <= 1) return image
  return image.resize({
    width: Math.round(width * ratio),
    height: Math.round(height * ratio),
    quality: 'best'
  })
}

function sanitizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null
  const x = Number(rect.x)
  const y = Number(rect.y)
  const width = Number(rect.width)
  const height = Number(rect.height)
  if (![x, y, width, height].every(Number.isFinite)) return null
  if (width < MIN_SELECTION || height < MIN_SELECTION) return null

  // 框选坐标是相对遮罩视口的，而视口可能因系统缩放/任务栏被压缩，不能直接用屏幕 bounds 换算
  const viewportWidth = Number(rect.viewportWidth)
  const viewportHeight = Number(rect.viewportHeight)
  return {
    x,
    y,
    width,
    height,
    viewportWidth: Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0,
    viewportHeight: Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0
  }
}

const FALLBACK_CODES = new Set(['RATE_LIMIT', 'QUOTA', 'MODEL', 'HTTP', 'EMPTY', 'REQUEST'])

async function handleCrop(rect) {
  const shot = pendingShot
  pendingShot = null
  hideCaptureWindow()

  if (!shot) return
  showMain()

  const selection = sanitizeRect(rect)
  if (!selection) {
    send('ocr:event', { type: 'error', code: 'SELECTION', message: '框选区域太小，请重新截图。' })
    return
  }

  let imageBase64 = ''
  try {
    const image = shot.image || nativeImage.createFromDataURL(shot.displayUrl)
    const imageSize = image.getSize()
    const viewportWidth = selection.viewportWidth || shot.bounds.width
    const viewportHeight = selection.viewportHeight || shot.bounds.height
    const scaleX = imageSize.width / viewportWidth
    const scaleY = imageSize.height / viewportHeight

    const cropRect = {
      x: Math.max(0, Math.round(selection.x * scaleX)),
      y: Math.max(0, Math.round(selection.y * scaleY)),
      width: Math.round(selection.width * scaleX),
      height: Math.round(selection.height * scaleY)
    }
    cropRect.width = Math.min(cropRect.width, imageSize.width - cropRect.x)
    cropRect.height = Math.min(cropRect.height, imageSize.height - cropRect.y)

    if (cropRect.width < 1 || cropRect.height < 1) {
      send('ocr:event', { type: 'error', code: 'SELECTION', message: '框选区域无效，请重新截图。' })
      return
    }

    const cropped = image.crop(cropRect)
    const prepared = ensureMinEdge(fitLongEdge(cropped, MAX_IMAGE_EDGE), MIN_IMAGE_EDGE)
    imageBase64 = prepared.toJPEG(JPEG_QUALITY).toString('base64')
  } catch (err) {
    console.error('[capture] 图像处理失败', err)
    send('ocr:event', { type: 'error', code: 'IMAGE', message: '图像处理失败，请重新截图。' })
    return
  }

  const config = storage.runtimeConfig()
  const xfyunMode = config.providerId === 'xfyun'
  const missingCredentials = xfyunMode
    ? !config.appId || !config.apiKey || !config.apiSecret
    : !config.apiKey
  if (missingCredentials) {
    send('ocr:event', {
      type: 'error',
      code: 'NO_KEY',
      message: xfyunMode
        ? '讯飞的 APPID、APIKey、APISecret 还没填全，先在设置里补齐。'
        : `还没有填写${config.providerName}的 API Key，先在设置里填好，再截屏。`
    })
    return
  }

  if (ocrInFlight) {
    send('ocr:event', {
      type: 'error',
      code: 'BUSY',
      message: '上一张还在识别，请稍候再试。'
    })
    return
  }

  const fallbackModel =
    config.providerId === 'zhipu' && config.model === 'glm-4.6v-flash' ? 'glm-4v-flash' : ''
  const twoStep =
    config.providerId === 'siliconflow' &&
    (OCR_ONLY_MODELS.has(config.model) || /ocr/i.test(config.model))

  send('ocr:event', {
    type: 'working',
    model: config.model,
    provider: config.providerName,
    note: xfyunMode ? '正在识别文字（讯飞 OCR）' : twoStep ? '正在识别文字（OCR）' : ''
  })
  ocrInFlight = true

  try {
    let result
    if (xfyunMode) {
      const original = await recognizeXfyun({
        appId: config.appId,
        apiKey: config.apiKey,
        apiSecret: config.apiSecret,
        imageBase64
      })
      send('ocr:event', {
        type: 'working',
        model: '讯飞机器翻译',
        provider: config.providerName,
        note: '文字已识别，正在翻译'
      })
      try {
        const translation = await translateXfyun({
          appId: config.appId,
          apiKey: config.apiKey,
          apiSecret: config.apiSecret,
          targetLang: config.targetLang,
          text: original
        })
        result = {
          original,
          translation,
          sourceLang: /[\u4e00-\u9fff]/.test(original) ? 'zh' : 'en'
        }
      } catch (err) {
        // 翻译失败不影响看原文：照常进入结果页，由结果页提示原因
        console.warn('[ocr] 讯飞翻译失败，仅返回原文', err)
        result = {
          original,
          translation: '',
          sourceLang: /[\u4e00-\u9fff]/.test(original) ? 'zh' : 'en',
          translationError: err.message || '翻译失败，请稍后重试。'
        }
      }
    } else if (twoStep) {
      const original = await recognizeOcr({
        providerId: config.providerId,
        baseURL: config.baseURL,
        providerName: config.providerName,
        apiKey: config.apiKey,
        model: config.model,
        imageBase64
      })
      send('ocr:event', {
        type: 'working',
        model: TRANSLATE_MODEL,
        provider: config.providerName,
        note: '文字已识别，正在翻译'
      })
      try {
        const translation = await translateText({
          providerId: config.providerId,
          baseURL: config.baseURL,
          providerName: config.providerName,
          apiKey: config.apiKey,
          targetLang: config.targetLang,
          text: original
        })
        result = {
          original,
          translation,
          sourceLang: /[\u4e00-\u9fff]/.test(original) ? 'zh' : 'en'
        }
      } catch (err) {
        console.warn('[ocr] 翻译失败，仅返回原文', err)
        result = {
          original,
          translation: '',
          sourceLang: /[\u4e00-\u9fff]/.test(original) ? 'zh' : 'en',
          translationError: err.message || '翻译失败，请稍后重试。'
        }
      }
    } else {
      try {
        result = await recognize({
          providerId: config.providerId,
          baseURL: config.baseURL,
          providerName: config.providerName,
          apiKey: config.apiKey,
          model: config.model,
          targetLang: config.targetLang,
          imageBase64,
          maxAttempts: fallbackModel ? 2 : undefined
        })
      } catch (err) {
        if (!fallbackModel || !FALLBACK_CODES.has(err.code)) throw err
        console.warn('[ocr]', config.model, '失败，改用', fallbackModel, err.code)
        send('ocr:event', {
          type: 'working',
          model: fallbackModel,
          provider: config.providerName,
          note: `${config.model} 暂时不可用，改用 ${fallbackModel} 重试`
        })
        try {
          result = await recognize({
            providerId: config.providerId,
            baseURL: config.baseURL,
            providerName: config.providerName,
            apiKey: config.apiKey,
            model: fallbackModel,
            targetLang: config.targetLang,
            imageBase64
          })
        } catch (fallbackErr) {
          fallbackErr.message = `${config.model} 失败后已改用 ${fallbackModel}，仍失败：${fallbackErr.message}`
          throw fallbackErr
        }
      }
    }

    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: Date.now(),
      original: result.original,
      translation: result.translation,
      sourceLang: result.sourceLang
    }
    if (result.translationError) record.translationError = result.translationError

    let list = []
    try {
      list = storage.addHistory(record)
    } catch (err) {
      console.error('[history] 写入失败', err)
      list = storage.loadHistory()
    }

    send('ocr:event', { type: 'result', record })
    send('history:changed', list)
  } catch (err) {
    console.error('[ocr] 识别失败', err)
    send('ocr:event', {
      type: 'error',
      code: err.code || 'UNKNOWN',
      message: err.message || '识别失败，请重试。',
      retryAfter: Number(err.retryAfter) || 0
    })
  } finally {
    ocrInFlight = false
  }
}

function registerIpc() {
  ipcMain.on('win:minimize', () => {
    if (mainWindow) mainWindow.minimize()
  })

  ipcMain.handle('win:toggle-maximize', () => {
    if (!mainWindow) return false
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
    return mainWindow.isMaximized()
  })

  ipcMain.on('win:close', () => {
    if (mainWindow) mainWindow.close()
  })

  ipcMain.on('win:hide-to-tray', () => {
    hideToTray()
  })

  ipcMain.handle('app:get-state', () => ({
    ...storage.publicConfig(),
    history: storage.loadHistory(),
    textHistory: storage.loadTextHistory()
  }))

  // 剪贴板只能在主进程访问：沙箱化的 preload 里没有 clipboard 模块
  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text == null ? '' : text))
    return true
  })

  ipcMain.handle('text:translate', async (_event, payload) => {
    const config = storage.runtimeConfig()
    const text = String((payload && payload.text) || '').trim()
    if (!text) return { ok: false, code: 'EMPTY', message: '请先输入要翻译的内容。' }
    if (config.providerId === 'xfyun') {
      if (!config.appId || !config.apiKey || !config.apiSecret) {
        return { ok: false, code: 'NO_KEY', message: '还没填 API Key，翻译需要先在设置里配置服务商。' }
      }
    } else if (!config.apiKey) {
      return { ok: false, code: 'NO_KEY', message: '还没填 API Key，翻译需要先在设置里配置服务商。' }
    }
    try {
      const result = await translatePlain({
        providerId: config.providerId,
        baseURL: config.baseURL,
        providerName: config.providerName,
        apiKey: config.apiKey,
        appId: config.appId,
        apiSecret: config.apiSecret,
        model: config.model,
        text
      })
      const record = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        at: Date.now(),
        original: text,
        translation: result.translation || '',
        sourceLang: result.sourceLang || '',
        targetLang: result.targetLang || '',
        dictionary: result.dictionary || null,
        term: Boolean(result.term),
        dictionaryNote: result.dictionaryNote || ''
      }
      // 文字翻译无论词/句都记一份历史；写盘失败不影响本次译文返回
      let list = []
      try {
        list = storage.addTextHistory(record)
      } catch (err) {
        console.error('[text-history] 写入失败', err)
        list = storage.loadTextHistory()
      }
      send('text-history:changed', list)
      return { ok: true, record, history: list }
    } catch (err) {
      return { ok: false, code: err.code || 'REQUEST', message: err.message || '翻译失败，请稍后重试。' }
    }
  })

  ipcMain.handle('text-history:clear', () => {
    try {
      const list = storage.clearTextHistory()
      send('text-history:changed', list)
      return { ok: true, history: list }
    } catch (err) {
      console.error('[text-history] 清空失败', err)
      return { ok: false, message: '翻译历史清空失败。' }
    }
  })

  ipcMain.handle('settings:save', (_event, payload) => {
    try {
      const nextTriggerType = payload && payload.triggerType === 'keyboard' ? 'keyboard' : 'mouse'
      const nextTriggerButton =
        payload && ['middle', 'x1', 'x2'].includes(payload.triggerButton)
          ? payload.triggerButton
          : triggerButton
      const nextHotkey = payload && typeof payload.hotkey === 'string' ? payload.hotkey.trim() : undefined
      const nextWakeHotkey =
        payload && typeof payload.wakeHotkey === 'string' ? payload.wakeHotkey.trim() : undefined
      const nextTranslateHotkey =
        payload && typeof payload.translateHotkey === 'string'
          ? payload.translateHotkey.trim()
          : undefined
      const nextAutoLaunch =
        payload && typeof payload.autoLaunch === 'boolean' ? payload.autoLaunch : undefined
      const previousShortcuts = {
        shot: registeredHotkey,
        wake: registeredWakeHotkey,
        translate: registeredTranslateHotkey
      }

      // 鼠标触发时不注册截屏快捷键，但配置里仍保留键盘组合，方便以后切回键盘
      const currentConfig = storage.publicConfig()
      const shotHotkey =
        nextTriggerType === 'keyboard'
          ? nextHotkey !== undefined
            ? nextHotkey
            : registeredHotkey || currentConfig.hotkey
          : ''
      const wakeHotkey = nextWakeHotkey !== undefined ? nextWakeHotkey : registeredWakeHotkey
      const translateHotkey =
        nextTranslateHotkey !== undefined ? nextTranslateHotkey : registeredTranslateHotkey

      const used = [shotHotkey, wakeHotkey, translateHotkey]
        .filter(Boolean)
        .map((item) => item.toLowerCase())
      if (new Set(used).size !== used.length) {
        return { ok: false, message: '快捷键不能重复，请为截屏、唤醒、翻译分别设置不同的组合。' }
      }

      const shortcutResult = applyShortcuts(shotHotkey, wakeHotkey, translateHotkey)
      if (!shortcutResult.ok) {
        return { ok: false, message: shortcutResult.message }
      }

      let config
      try {
        config = storage.saveConfig({
          targetLang: payload && payload.targetLang,
          holdMs: payload && payload.holdMs,
          triggerType: nextTriggerType,
          triggerButton: nextTriggerButton,
          hotkey: nextHotkey,
          wakeHotkey: nextWakeHotkey,
          translateHotkey: nextTranslateHotkey,
          activeProvider: payload && payload.activeProvider,
          providers: payload && payload.providers,
          autoLaunch: nextAutoLaunch
        })
      } catch (err) {
        // 配置没写成功，快捷键也恢复到旧状态
        applyShortcuts(previousShortcuts.shot, previousShortcuts.wake, previousShortcuts.translate)
        throw err
      }

      triggerType = config.triggerType
      triggerButton = config.triggerButton
      holdThreshold = config.holdMs || DEFAULT_HOLD_MS
      if (nextAutoLaunch !== undefined) applyAutoLaunch(config.autoLaunch)
      return { ok: true, config }
    } catch (err) {
      console.error('[settings] 保存失败', err)
      return { ok: false, message: err && err.message ? err.message : '设置保存失败，请检查磁盘权限。' }
    }
  })

  ipcMain.handle('history:clear', () => {
    try {
      const list = storage.clearHistory()
      send('history:changed', list)
      return { ok: true, history: list }
    } catch (err) {
      console.error('[history] 清空失败', err)
      return { ok: false, message: '历史记录清空失败。' }
    }
  })

  ipcMain.on('capture:start', () => {
    startCapture()
  })

  ipcMain.on('capture:ready', () => {
    sendCaptureInit()
  })

  ipcMain.on('capture:confirm', (_event, rect) => {
    handleCrop(rect)
  })

  ipcMain.on('capture:cancel', () => {
    cancelCapture()
  })
}

const hasLock = app.requestSingleInstanceLock()

if (!hasLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMain()
  })

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('com.shizi.ocr')

    if (process.platform === 'darwin') {
      // macOS 需要应用菜单，否则 Cmd+C / Cmd+V / Cmd+Q 等标准快捷键会失效
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' }
      ]))
    } else {
      Menu.setApplicationMenu(null)
    }

    registerIpc()
    createMainWindow()
    createTray()
    prewarmCaptureWindow()

    const saved = storage.publicConfig()
    holdThreshold = saved.holdMs || DEFAULT_HOLD_MS
    triggerType = saved.triggerType === 'keyboard' ? 'keyboard' : 'mouse'
    triggerButton = ['middle', 'x1', 'x2'].includes(saved.triggerButton) ? saved.triggerButton : 'middle'
    const shortcuts = applyShortcuts(
      triggerType === 'keyboard' ? saved.hotkey : '',
      saved.wakeHotkey,
      saved.translateHotkey
    )
    if (!shortcuts.ok) console.warn('[hotkey] 启动时注册失败：', shortcuts.message)
    setupMouseHook()
    // 每次启动按配置对齐系统开机项：程序被移动/重装后路径也能更新
    applyAutoLaunch(saved.autoLaunch)
    if (launchHidden) {
      trayHintShown = true
      notifyTrayHint()
    }
  }).catch((err) => {
    console.error('[app] 启动失败', err)
    dialog.showErrorBox('拾字启动失败', String(err && err.message ? err.message : err))
  })

  app.on('activate', () => {
    showMain()
  })

  app.on('before-quit', () => {
    isQuitting = true
  })

  app.on('will-quit', () => {
    stopMouseHook()
    globalShortcut.unregisterAll()
  })

  app.on('window-all-closed', () => {
    // 托盘常驻，不随窗口关闭退出
  })
}
