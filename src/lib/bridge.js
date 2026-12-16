const native = typeof window !== 'undefined' ? window.shizi : null

export const isNative = Boolean(native)

const SAMPLE = {
  original: 'Typography is the craft of endowing human language with a durable visual form, and thus with an independent life.',
  translation: '排版，是赋予人类语言以持久的视觉形态，并因此让它获得独立生命的手艺。',
  sourceLang: 'en'
}

let mockHistory = [
  {
    id: 'sample-2',
    at: Date.now() - 1000 * 60 * 60 * 26,
    original: 'A book is a machine to think with, a way of holding a conversation across time.',
    translation: '书是一台用来思考的机器，是一种跨越时间进行对话的方式。',
    sourceLang: 'en'
  },
  {
    id: 'sample-1',
    at: Date.now() - 1000 * 60 * 60 * 3,
    original: SAMPLE.original,
    translation: SAMPLE.translation,
    sourceLang: 'en'
  }
]

let ocrHandler = null
let historyHandler = null

const mockProviders = [
  {
    id: 'zhipu',
    name: '智谱',
    model: 'glm-4.6v-flash',
    defaultModel: 'glm-4.6v-flash',
    hasKey: true,
    hasApiKey: true,
    hasSecret: false,
    appId: '',
    keyUrl: 'https://bigmodel.cn/apikey/platform',
    note: 'glm-4.6v-flash 免费，128K 上下文。'
  },
  {
    id: 'dashscope',
    name: '通义百炼',
    model: 'qwen3.8-omni-flash',
    defaultModel: 'qwen3.8-omni-flash',
    hasKey: false,
    hasApiKey: false,
    hasSecret: false,
    appId: '',
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1#/api-key',
    note: 'qwen3.8-omni-flash 有 100 万试用 tokens（90 天），到期后按量计费；支持识图。'
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    model: 'deepseek-ai/DeepSeek-OCR',
    defaultModel: 'deepseek-ai/DeepSeek-OCR',
    hasKey: false,
    hasApiKey: false,
    hasSecret: false,
    appId: '',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: '免费 OCR，自动用 Hunyuan-MT 翻译。'
  },
  {
    id: 'xfyun',
    name: '讯飞',
    model: 'OCR 大模型',
    defaultModel: 'OCR 大模型',
    hasKey: false,
    hasApiKey: false,
    hasSecret: false,
    appId: '',
    keyUrl: 'https://console.xfyun.cn/services/se75ocrbm',
    note: '通用文档识别（OCR 大模型）；翻译用同一应用的机器翻译，可在控制台免费领取 200 万字符。'
  }
]

// 与设置页保持一致的服务商顺序
const MOCK_PROVIDER_ORDER = ['xfyun', 'siliconflow', 'zhipu', 'dashscope']
mockProviders.sort(
  (a, b) => MOCK_PROVIDER_ORDER.indexOf(a.id) - MOCK_PROVIDER_ORDER.indexOf(b.id)
)

let mockActiveProvider = 'zhipu'
let mockHoldMs = 500
let mockTriggerType = 'mouse'
let mockTriggerButton = 'middle'
let mockHotkey = 'Ctrl+Alt+O'
let mockAutoLaunch = true

function mockProviderCopy() {
  return mockProviders.map((provider) => ({ ...provider }))
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const mock = {
  async getState() {
    const active = mockProviders.find((provider) => provider.id === mockActiveProvider) || mockProviders[0]
    return {
      hasKey: active.hasKey,
      targetLang: 'zh',
      holdMs: mockHoldMs,
      triggerType: mockTriggerType,
      triggerButton: mockTriggerButton,
      hotkey: mockHotkey,
      autoLaunch: mockAutoLaunch,
      activeProvider: active.id,
      model: active.model,
      providers: mockProviderCopy(),
      history: mockHistory.slice()
    }
  },

  async saveSettings(payload) {
    const incoming = payload && Array.isArray(payload.providers) ? payload.providers : []
    for (const provider of mockProviders) {
      const patch = incoming.find((item) => item && item.id === provider.id)
      if (!patch) continue
      if (typeof patch.model === 'string' && patch.model.trim()) provider.model = patch.model.trim()
      if (typeof patch.appId === 'string' && patch.appId.trim()) provider.appId = patch.appId.trim()
      if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
        provider.hasApiKey = true
        provider.hasKey = true
      }
      if (typeof patch.apiSecret === 'string' && patch.apiSecret.trim()) provider.hasSecret = true
      if (provider.id === 'xfyun') {
        provider.hasKey = Boolean(provider.appId && provider.hasApiKey && provider.hasSecret)
      }
    }

    const active = mockProviders.find((provider) => provider.id === (payload && payload.activeProvider)) || mockProviders[0]
    if (!active.hasKey) {
      return {
        ok: false,
        message:
          active.id === 'xfyun'
            ? '讯飞需要填写 APPID、APIKey、APISecret 三项。'
            : '当前使用的服务商还没有填写 API Key。'
      }
    }

    mockActiveProvider = active.id
    mockHoldMs = Number(payload && payload.holdMs) || mockHoldMs
    mockTriggerType = payload && payload.triggerType === 'keyboard' ? 'keyboard' : 'mouse'
    if (payload && ['middle', 'x1', 'x2'].includes(payload.triggerButton)) {
      mockTriggerButton = payload.triggerButton
    }
    if (payload && typeof payload.hotkey === 'string') mockHotkey = payload.hotkey
    if (payload && typeof payload.autoLaunch === 'boolean') mockAutoLaunch = payload.autoLaunch
    return {
      ok: true,
      config: {
        hasKey: active.hasKey,
        targetLang: (payload && payload.targetLang) || 'zh',
        holdMs: mockHoldMs,
        triggerType: mockTriggerType,
        triggerButton: mockTriggerButton,
        hotkey: mockHotkey,
        autoLaunch: mockAutoLaunch,
        activeProvider: active.id,
        model: active.model,
        providers: mockProviderCopy()
      }
    }
  },

  async clearHistory() {
    mockHistory = []
    return { ok: true, history: [] }
  },

  async startCapture() {
    if (!ocrHandler) return
    ocrHandler({ type: 'working' })
    await wait(1200)
    const record = { id: `mock-${Date.now()}`, at: Date.now(), ...SAMPLE }
    mockHistory = [record, ...mockHistory].slice(0, 200)
    ocrHandler({ type: 'result', record })
    if (historyHandler) historyHandler(mockHistory.slice())
  },

  async translatePlain(payload) {
    const text = String((payload && payload.text) || '').trim()
    if (!text) return { ok: false, code: 'EMPTY', message: '请先输入要翻译的内容。' }
    const targetLang = /[\u4e00-\u9fff]/.test(text) ? 'en' : 'zh'
    await wait(600)
    return {
      ok: true,
      sourceLang: targetLang === 'en' ? 'zh' : 'en',
      targetLang,
      translation: targetLang === 'en' ? `[mock] ${text} (translated to English)` : `[mock] ${text}（已译为简体中文）`
    }
  },

  async copyText(text) {
    try {
      await navigator.clipboard.writeText(String(text == null ? '' : text))
    } catch (err) {
      console.warn('[mock] 剪贴板不可用', err)
    }
  },

  onOcr(handler) {
    ocrHandler = handler
    return () => {
      ocrHandler = null
    }
  },

  onHistory(handler) {
    historyHandler = handler
    return () => {
      historyHandler = null
    }
  }
}

export const api = native || {
  minimize: () => {},
  toggleMaximize: async () => false,
  closeWindow: () => {},
  hideToTray: () => {},
  ...mock
}
