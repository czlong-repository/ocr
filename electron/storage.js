'use strict'

const { app, safeStorage } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const PRESETS = require('../shared/providers.json')

const MAX_HISTORY = 200
const LEGACY_PROVIDER = 'zhipu'
const DEFAULT_HOLD_MS = 500
const MIN_HOLD_MS = 300
const MAX_HOLD_MS = 1200
const DEFAULT_HOTKEY = 'Ctrl+Alt+O'
const DEFAULT_WAKE_HOTKEY = 'Alt+O'
const DEFAULT_TRANSLATE_HOTKEY = 'Alt+T'
const DEFAULT_TRIGGER_TYPE = 'mouse'
const DEFAULT_TRIGGER_BUTTON = 'middle'
const DEFAULT_AUTO_LAUNCH = true
const TRIGGER_BUTTONS = ['middle', 'x1', 'x2']

function normalizeHoldMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return DEFAULT_HOLD_MS
  return Math.min(MAX_HOLD_MS, Math.max(MIN_HOLD_MS, Math.round(ms / 50) * 50))
}

let configCache = null
let historyCache = null
let textHistoryCache = null

function configFile() {
  return path.join(app.getPath('userData'), 'config.json')
}

function historyFile() {
  return path.join(app.getPath('userData'), 'history.json')
}

function textHistoryFile() {
  return path.join(app.getPath('userData'), 'text-history.json')
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[storage] 读取失败', file, err)
    return fallback
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
}

function presetById(id) {
  return PRESETS.find((preset) => preset.id === id) || null
}

// 讯飞同时需要 APPID、APIKey、APISecret；其它服务商只需要 API Key
function isProviderReady(id, entry) {
  if (!entry) return false
  if (id === 'xfyun') return Boolean(entry.appId && entry.apiKeyEnc && entry.apiSecretEnc)
  return Boolean(entry.apiKeyEnc)
}

function normalizeProviders(stored) {
  const source = stored && typeof stored === 'object' ? stored : {}
  const providers = {}
  for (const preset of PRESETS) {
    const entry = source[preset.id] && typeof source[preset.id] === 'object' ? source[preset.id] : {}
    const model = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : preset.defaultModel
    providers[preset.id] = { model }
    if (entry.apiKeyEnc) {
      providers[preset.id].apiKeyEnc = entry.apiKeyEnc
      providers[preset.id].apiKeySecured = Boolean(entry.apiKeySecured)
    }
    if (typeof entry.appId === 'string' && entry.appId.trim()) {
      providers[preset.id].appId = entry.appId.trim()
    }
    if (entry.apiSecretEnc) {
      providers[preset.id].apiSecretEnc = entry.apiSecretEnc
      providers[preset.id].apiSecretSecured = Boolean(entry.apiSecretSecured)
    }
  }
  return providers
}

function loadConfig() {
  if (configCache) return configCache

  const stored = readJson(configFile(), {})
  const hasProviders = stored && stored.providers && typeof stored.providers === 'object'
  const config = {
    targetLang: stored.targetLang === 'en' ? 'en' : 'zh',
    holdMs: normalizeHoldMs(stored.holdMs),
    // 兼容上一版的 triggerMode：hotkey → keyboard
    triggerType:
      stored.triggerType === 'keyboard' || stored.triggerMode === 'hotkey'
        ? 'keyboard'
        : stored.triggerType === 'mouse' || stored.triggerMode === 'mouse'
          ? 'mouse'
          : DEFAULT_TRIGGER_TYPE,
    triggerButton: TRIGGER_BUTTONS.includes(stored.triggerButton)
      ? stored.triggerButton
      : DEFAULT_TRIGGER_BUTTON,
    hotkey: typeof stored.hotkey === 'string' ? stored.hotkey.trim() : DEFAULT_HOTKEY,
    // 唤醒前台快捷键：空字符串表示不启用
    wakeHotkey:
      typeof stored.wakeHotkey === 'string' ? stored.wakeHotkey.trim() : DEFAULT_WAKE_HOTKEY,
    // 直接打开文字翻译的快捷键：空字符串表示不启用
    translateHotkey:
      typeof stored.translateHotkey === 'string'
        ? stored.translateHotkey.trim()
        : DEFAULT_TRANSLATE_HOTKEY,
    // 老配置文件里没有这一项，按默认值当作开启
    autoLaunch: stored.autoLaunch === undefined ? DEFAULT_AUTO_LAUNCH : Boolean(stored.autoLaunch),
    activeProvider: presetById(stored.activeProvider) ? stored.activeProvider : LEGACY_PROVIDER,
    providers: normalizeProviders(hasProviders ? stored.providers : {})
  }

  // 兼容旧版单 Key 配置：把顶层 Key / 模型迁移到智谱名下
  if (!hasProviders && stored.apiKeyEnc) {
    const zhipu = config.providers[LEGACY_PROVIDER]
    zhipu.apiKeyEnc = stored.apiKeyEnc
    zhipu.apiKeySecured = Boolean(stored.apiKeySecured)
    if (typeof stored.model === 'string' && stored.model.trim()) {
      zhipu.model = stored.model.trim()
    }
  }

  configCache = config
  return config
}

// 优先使用系统级加密；不可用时退化为 base64，仅用于密钥不丢失
function encryptKey(key) {
  if (safeStorage.isEncryptionAvailable()) {
    return { apiKeyEnc: safeStorage.encryptString(key).toString('base64'), apiKeySecured: true }
  }
  return { apiKeyEnc: Buffer.from(key, 'utf8').toString('base64'), apiKeySecured: false }
}

function decryptKey(entry) {
  if (!entry || !entry.apiKeyEnc) return ''
  try {
    const buffer = Buffer.from(entry.apiKeyEnc, 'base64')
    return entry.apiKeySecured ? safeStorage.decryptString(buffer) : buffer.toString('utf8')
  } catch (err) {
    console.error('[storage] API Key 解密失败', err)
    return ''
  }
}

// 当前服务商没填 Key 时，优先落到第一个已配置 Key 的服务商
function effectiveProvider(config) {
  const active = config.providers[config.activeProvider]
  if (active && isProviderReady(config.activeProvider, active)) return config.activeProvider
  const fallback = PRESETS.find((preset) => isProviderReady(preset.id, config.providers[preset.id]))
  return fallback ? fallback.id : config.activeProvider
}

function publicConfig() {
  const config = loadConfig()
  const activeProvider = effectiveProvider(config)
  const providers = PRESETS.map((preset) => {
    const entry = config.providers[preset.id] || {}
    return {
      id: preset.id,
      name: preset.name,
      model: entry.model || preset.defaultModel,
      defaultModel: preset.defaultModel,
      hasKey: isProviderReady(preset.id, entry),
      hasApiKey: Boolean(entry.apiKeyEnc),
      hasSecret: Boolean(entry.apiSecretEnc),
      appId: typeof entry.appId === 'string' ? entry.appId : '',
      keyUrl: preset.keyUrl,
      note: preset.note
    }
  })
  const active = providers.find((item) => item.id === activeProvider) || providers[0]
  return {
    hasKey: active.hasKey,
    targetLang: config.targetLang,
    holdMs: config.holdMs,
    triggerType: config.triggerType,
    triggerButton: config.triggerButton,
    hotkey: config.hotkey,
    wakeHotkey: config.wakeHotkey,
    translateHotkey: config.translateHotkey,
    autoLaunch: config.autoLaunch,
    activeProvider: active.id,
    model: active.model,
    providers
  }
}

function saveConfig({
  targetLang,
  holdMs,
  triggerType,
  triggerButton,
  hotkey,
  wakeHotkey,
  translateHotkey,
  activeProvider,
  providers,
  autoLaunch
} = {}) {
  const current = loadConfig()
  const incoming = Array.isArray(providers) ? providers : []
  const next = {
    targetLang: targetLang === 'en' ? 'en' : 'zh',
    holdMs: normalizeHoldMs(holdMs === undefined ? current.holdMs : holdMs),
    triggerType:
      triggerType === 'keyboard' ? 'keyboard' : triggerType === 'mouse' ? 'mouse' : current.triggerType,
    triggerButton: TRIGGER_BUTTONS.includes(triggerButton) ? triggerButton : current.triggerButton,
    hotkey: typeof hotkey === 'string' ? hotkey.trim() : current.hotkey,
    wakeHotkey:
      typeof wakeHotkey === 'string' ? wakeHotkey.trim() : current.wakeHotkey,
    translateHotkey:
      typeof translateHotkey === 'string' ? translateHotkey.trim() : current.translateHotkey,
    autoLaunch: typeof autoLaunch === 'boolean' ? autoLaunch : current.autoLaunch,
    activeProvider: presetById(activeProvider) ? activeProvider : current.activeProvider,
    providers: {}
  }

  if (next.triggerType === 'keyboard' && !next.hotkey) {
    throw new Error('请先设置键盘快捷键。')
  }

  for (const preset of PRESETS) {
    const existing = current.providers[preset.id] || {}
    const entry = { model: existing.model || preset.defaultModel }
    if (existing.apiKeyEnc) {
      entry.apiKeyEnc = existing.apiKeyEnc
      entry.apiKeySecured = existing.apiKeySecured
    }
    if (existing.appId) entry.appId = existing.appId
    if (existing.apiSecretEnc) {
      entry.apiSecretEnc = existing.apiSecretEnc
      entry.apiSecretSecured = existing.apiSecretSecured
    }

    const patch = incoming.find((item) => item && item.id === preset.id)
    if (patch) {
      if (typeof patch.model === 'string' && patch.model.trim()) entry.model = patch.model.trim()
      if (typeof patch.appId === 'string' && patch.appId.trim()) entry.appId = patch.appId.trim()
      if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
        Object.assign(entry, encryptKey(patch.apiKey.trim()))
      }
      if (typeof patch.apiSecret === 'string' && patch.apiSecret.trim()) {
        const encrypted = encryptKey(patch.apiSecret.trim())
        entry.apiSecretEnc = encrypted.apiKeyEnc
        entry.apiSecretSecured = encrypted.apiKeySecured
      }
    }
    next.providers[preset.id] = entry
  }

  const activeEntry = next.providers[next.activeProvider]
  if (!activeEntry || !isProviderReady(next.activeProvider, activeEntry)) {
    throw new Error(
      next.activeProvider === 'xfyun'
        ? '讯飞需要填写 APPID、APIKey、APISecret 三项。'
        : '当前使用的服务商还没有填写 API Key。'
    )
  }

  writeJson(configFile(), next)
  configCache = next
  return publicConfig()
}

function runtimeConfig() {
  const config = loadConfig()
  const providerId = effectiveProvider(config)
  const preset = presetById(providerId) || PRESETS[0]
  const entry = config.providers[preset.id] || {}
  return {
    providerId: preset.id,
    providerName: preset.name,
    baseURL: preset.baseURL,
    apiKey: decryptKey(entry),
    appId: typeof entry.appId === 'string' ? entry.appId : '',
    apiSecret: decryptKey({ apiKeyEnc: entry.apiSecretEnc, apiKeySecured: entry.apiSecretSecured }),
    model: entry.model || preset.defaultModel,
    targetLang: config.targetLang
  }
}

function loadHistory() {
  if (!historyCache) {
    const stored = readJson(historyFile(), [])
    historyCache = Array.isArray(stored) ? stored : []
  }
  return historyCache
}

function addHistory(record) {
  const list = [record, ...loadHistory()].slice(0, MAX_HISTORY)
  historyCache = list
  writeJson(historyFile(), list)
  return list
}

function clearHistory() {
  historyCache = []
  writeJson(historyFile(), historyCache)
  return historyCache
}

// 旧版本词典提示词漏传了原词，模型可能返回别的词的释义；
// 这类“原文与词典词对不上”的记录直接丢掉，避免继续展示错位的译文
function isMismatchedTextRecord(record) {
  const dictionary = record && record.dictionary
  if (!dictionary || typeof dictionary.word !== 'string' || !dictionary.word.trim()) return false
  const normalize = (value) =>
    String(value == null ? '' : value)
      .trim()
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
      .replace(/\s+/g, ' ')
      .toLowerCase()
  const original = normalize(record.original)
  const word = normalize(dictionary.word)
  return Boolean(original) && word !== original
}

// 文字翻译的历史与截图 OCR 历史分开存，互不影响
function loadTextHistory() {
  if (!textHistoryCache) {
    const stored = readJson(textHistoryFile(), [])
    const list = Array.isArray(stored) ? stored : []
    const clean = list.filter((item) => !isMismatchedTextRecord(item))
    if (clean.length !== list.length) {
      console.warn('[text-history] 丢弃 %d 条词典与原词不一致的旧记录', list.length - clean.length)
      textHistoryCache = clean
      try {
        writeJson(textHistoryFile(), clean)
      } catch (err) {
        console.error('[text-history] 清理旧记录写回失败', err)
      }
    } else {
      textHistoryCache = list
    }
  }
  return textHistoryCache
}

function addTextHistory(record) {
  const list = [record, ...loadTextHistory()].slice(0, MAX_HISTORY)
  textHistoryCache = list
  writeJson(textHistoryFile(), list)
  return list
}

function clearTextHistory() {
  textHistoryCache = []
  writeJson(textHistoryFile(), textHistoryCache)
  return textHistoryCache
}

module.exports = {
  MAX_HISTORY,
  normalizeHoldMs,
  publicConfig,
  saveConfig,
  runtimeConfig,
  loadHistory,
  addHistory,
  clearHistory,
  loadTextHistory,
  addTextHistory,
  clearTextHistory
}
