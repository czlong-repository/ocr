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
let textHistoryHandler = null
let openTranslateHandler = null

// 文字翻译的独立历史（与截图 OCR 历史分开）
let mockTextHistory = [
  {
    id: 'text-sample-1',
    at: Date.now() - 1000 * 60 * 18,
    original: 'wire',
    translation: '金属丝；电线',
    sourceLang: 'en',
    targetLang: 'zh',
    term: true,
    dictionary: {
      word: 'wire',
      entries: [
        {
          pos: 'n.',
          posName: '名词',
          meanings: ['金属丝', '金属线', '细长金属材料', '电线', '导线', '电缆', '电报']
        },
        { pos: 'v.', posName: '动词', meanings: ['给…装电线', '用铁丝串起', '发电报'] },
        { pos: 'adj.', posName: '形容词', meanings: ['金属线的', '用金属线制成的'] }
      ],
      related: [
        { word: 'wireless', pos: 'n.', meanings: ['无线电', '无线通信', '无线电收音机'] },
        { word: 'wired', pos: 'adj.', meanings: ['联网的', '通过计算机网络连接的', '有线的'] }
      ]
    }
  },
  {
    id: 'text-sample-2',
    at: Date.now() - 1000 * 60 * 60 * 4,
    original: 'Typography is the craft of endowing human language with a durable visual form.',
    translation: '排版，是赋予人类语言以持久的视觉形态的手艺。',
    sourceLang: 'en',
    targetLang: 'zh',
    term: false,
    dictionary: null
  }
]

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
    note: ''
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
const MOCK_PROVIDER_ORDER = ['zhipu', 'xfyun', 'siliconflow', 'dashscope']
mockProviders.sort(
  (a, b) => MOCK_PROVIDER_ORDER.indexOf(a.id) - MOCK_PROVIDER_ORDER.indexOf(b.id)
)

let mockActiveProvider = 'zhipu'
let mockHoldMs = 500
let mockTriggerType = 'mouse'
let mockTriggerButton = 'middle'
let mockHotkey = 'Ctrl+Alt+O'
let mockWakeHotkey = 'Alt+O'
let mockTranslateHotkey = 'Alt+T'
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
      wakeHotkey: mockWakeHotkey,
      translateHotkey: mockTranslateHotkey,
      autoLaunch: mockAutoLaunch,
      activeProvider: active.id,
      model: active.model,
      providers: mockProviderCopy(),
      history: mockHistory.slice(),
      textHistory: mockTextHistory.slice()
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

    const nextTriggerType = payload && payload.triggerType === 'keyboard' ? 'keyboard' : 'mouse'
    const nextHotkey =
      payload && typeof payload.hotkey === 'string' ? payload.hotkey.trim() : mockHotkey
    const nextWakeHotkey =
      payload && typeof payload.wakeHotkey === 'string'
        ? payload.wakeHotkey.trim()
        : mockWakeHotkey
    const nextTranslateHotkey =
      payload && typeof payload.translateHotkey === 'string'
        ? payload.translateHotkey.trim()
        : mockTranslateHotkey
    const used = [
      nextTriggerType === 'keyboard' ? nextHotkey : '',
      nextWakeHotkey,
      nextTranslateHotkey
    ]
      .filter(Boolean)
      .map((item) => item.toLowerCase())
    if (new Set(used).size !== used.length) {
      return { ok: false, message: '快捷键不能重复，请为截屏、唤醒、翻译分别设置不同的组合。' }
    }
    mockActiveProvider = active.id
    mockHoldMs = Number(payload && payload.holdMs) || mockHoldMs
    mockTriggerType = nextTriggerType
    if (payload && ['middle', 'x1', 'x2'].includes(payload.triggerButton)) {
      mockTriggerButton = payload.triggerButton
    }
    mockHotkey = nextHotkey
    mockWakeHotkey = nextWakeHotkey
    mockTranslateHotkey = nextTranslateHotkey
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
        wakeHotkey: mockWakeHotkey,
        translateHotkey: mockTranslateHotkey,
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
    const sourceLang = targetLang === 'en' ? 'zh' : 'en'
    const term =
      !/[\r\n.!?。！？；;：:,，、]/.test(text) && text.length <= 48 && text.split(/\s+/).length <= 5
    await wait(600)
    const known = mockTextHistory.find((item) => item.original === text)
    let translation = ''
    let dictionary = null
    if (known) {
      translation = known.translation
      dictionary = known.dictionary || null
    } else if (term && targetLang === 'zh') {
      dictionary = {
        word: text,
        entries: [
          { pos: 'n.', posName: '名词', meanings: [`（示意）${text} 的常见释义`, '（示意）另一条释义'] },
          { pos: 'v.', posName: '动词', meanings: ['（示意）动词义'] }
        ],
        related: []
      }
      translation = dictionary.entries[0].meanings[0]
    } else {
      translation =
        targetLang === 'en'
          ? `[mock] ${text} (translated to English)`
          : `[mock] ${text}（已译为简体中文）`
    }
    const record = {
      id: `mock-text-${Date.now()}`,
      at: Date.now(),
      original: text,
      translation,
      sourceLang,
      targetLang,
      term,
      dictionary
    }
    mockTextHistory = [record, ...mockTextHistory.filter((item) => item.original !== text)].slice(0, 200)
    if (textHistoryHandler) textHistoryHandler(mockTextHistory.slice())
    return { ok: true, record, history: mockTextHistory.slice() }
  },

  async clearTextHistory() {
    mockTextHistory = []
    return { ok: true, history: [] }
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
  },

  onTextHistory(handler) {
    textHistoryHandler = handler
    return () => {
      textHistoryHandler = null
    }
  },

  onOpenTranslate(handler) {
    openTranslateHandler = handler
    return () => {
      openTranslateHandler = null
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
