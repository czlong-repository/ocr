'use strict'

const crypto = require('node:crypto')
const https = require('node:https')
const PROVIDER_PRESETS = require('../shared/providers.json')

const DEFAULT_API_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions'
const REQUEST_TIMEOUT = 60000
const MAX_ATTEMPTS = 4
const RETRY_BASE = 2000
const RETRY_MAX = 20000
const TRANSLATE_MODEL = 'tencent/Hunyuan-MT-7B'
const OCR_ONLY_MODELS = new Set([
  'deepseek-ai/DeepSeek-OCR',
  'PaddlePaddle/PaddleOCR-VL-1.5'
])

const XFYUN_OCR_URL = 'https://cbm01.cn-huabei-1.xf-yun.com/v1/private/se75ocrbm'
const XFYUN_MT_URL = 'https://itrans.xfyun.cn/v2/its'
const XFYUN_OCR_TIMEOUT = 90000
const XFYUN_MT_TIMEOUT = 60000
const XFYUN_MT_CHUNK_BYTES = 700

const LANGUAGE_LABEL = {
  zh: '简体中文',
  en: 'English'
}

// 纯文本翻译用各服务商预设里的 textModel，没配就退回默认模型
function textModelFor(providerId) {
  const preset = PROVIDER_PRESETS.find((item) => item.id === providerId)
  return (preset && (preset.textModel || preset.defaultModel)) || TRANSLATE_MODEL
}

// 文字翻译优先使用设置里填写的模型；只有硅基流动的专用 OCR 模型才需要换成翻译模型
function translationModelFor(providerId, model) {
  const name = String(model || '').trim()
  if (!name) return textModelFor(providerId)
  if (providerId === 'siliconflow' && (OCR_ONLY_MODELS.has(name) || /ocr/i.test(name))) {
    return textModelFor(providerId)
  }
  return name
}

// 判断一段文字以哪种语言为主：汉字数量与拉丁字母数量比较
function dominantLang(text) {
  const value = String(text || '')
  const cjk = (value.match(/[\u4e00-\u9fff]/g) || []).length
  const latin = (value.match(/[A-Za-z]/g) || []).length
  if (!cjk && !latin) return ''
  return cjk >= latin * 0.5 ? 'zh' : 'en'
}

// 混排文本里，模型常顺手改写已是目标语言的行（加「的」、换缩进）。
// 行数一致时按行还原：不含外文的行整行取原文；外文骨架没变的行（说明没真翻）也取原文。
function restoreTargetLines(original, translated, target) {
  const source = String(original || '').split('\n')
  const result = String(translated || '').split('\n')
  if (source.length !== result.length) return translated

  const foreign = target === 'zh' ? /[A-Za-z]{2,}/ : /[\u4e00-\u9fff]/
  const stripTarget =
    target === 'zh'
      ? /[\u4e00-\u9fff\u3000-\u303f\uff01-\uff60]/g
      : /[A-Za-z]/g
  const skeleton = (line) => line.replace(stripTarget, '').replace(/\s+/g, '')
  const squash = (line) => line.replace(/\s+/g, '')

  return result
    .map((line, index) => {
      const origin = source[index]
      if (!foreign.test(origin)) return origin
      if (squash(line) === squash(origin)) return origin
      // 原文和目标语言之外的内容一字未动，说明这行并没有真正翻译，保留原文
      if (skeleton(line) === skeleton(origin)) return origin
      return line
    })
    .join('\n')
}

// 原文本身已经是目标语言时，译文必须原样保留。
// 提示词已经这样要求，但个别模型仍会翻成另一种语言，这里再做一次确定性兜底。
function alignTranslation(original, translation, targetLang) {
  const target = targetLang === 'en' ? 'en' : 'zh'
  const restored = restoreTargetLines(original, translation, target)
  if (dominantLang(original) !== target) return restored
  if (dominantLang(restored) === target) return restored
  return original
}

// 按 \n 拆行，保留中间的空行，去掉末尾多余的空行
function toLines(text) {
  const value = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
  const trimmed = value.replace(/\n+$/, '')
  return trimmed ? trimmed.split('\n') : []
}

function lineCount(text) {
  return toLines(text).length
}

function stripCodeFence(raw) {
  return String(raw || '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim()
}

// 解析逐行翻译结果：优先 JSON 字符串数组，其次接受行数正好对上的纯文本
function parseTranslatedLines(raw, expected) {
  const cleaned = stripCodeFence(raw)
  if (!cleaned) return null

  const asArray = (value) => {
    if (!Array.isArray(value) || value.length !== expected) return null
    if (!value.every((item) => typeof item === 'string')) return null
    return value.map((item) => item.replace(/\r\n?/g, '\n'))
  }

  try {
    const parsed = JSON.parse(cleaned)
    const direct = asArray(parsed)
    if (direct) return direct
    if (parsed && typeof parsed === 'object') {
      for (const key of ['lines', 'translations', 'translation']) {
        const hit = asArray(parsed[key])
        if (hit) return hit
      }
    }
  } catch (err) {
    // 不是完整 JSON，继续尝试从文本里截取数组或按行拆分
  }

  const match = cleaned.match(/\[[\s\S]*\]/)
  if (match) {
    try {
      const hit = asArray(JSON.parse(match[0]))
      if (hit) return hit
    } catch (err) {
      // 忽略，继续按纯文本处理
    }
  }

  const plain = cleaned.replace(/\n+$/, '').split('\n')
  if (plain.length === expected) return plain
  return null
}

function buildLinePrompt(lines, target) {
  return [
    `请把下面的文本翻译成${target}。原文共 ${lines.length} 行，必须逐行翻译，严格保持行数、顺序和换行位置。`,
    `1) 只输出一个 JSON 字符串数组，数组长度必须是 ${lines.length}，第 i 个元素是原文第 i 行的译文。`,
    `2) 已经是${target}的行原样保留，不改写、不润色；空行对应空字符串 ""。`,
    '3) 代码、变量名、URL、数字和标点保持原样；不要合并或拆分任何一行。',
    '4) 不要输出 Markdown 代码块、编号或任何解释。',
    '',
    '原文：',
    lines.join('\n')
  ].join('\n')
}

class OcrError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OcrError'
    this.code = code
  }
}

function buildPrompt(targetLang) {
  const target = LANGUAGE_LABEL[targetLang] || LANGUAGE_LABEL.zh
  return [
    '你是一名严谨的 OCR 与翻译引擎。',
    '第一步：逐字识别图片中的全部可见文字，保持原始阅读顺序；按图片中的视觉行逐行输出，图片里在哪里换行就在哪里换行，不要合并行、不要自行折行，保留空行，不要增删内容，不要描述画面。',
    `第二步：把识别结果逐行翻译为${target}。遇到混合语言时只翻译不是${target}的片段，已经是${target}的字句必须逐字保留，不改写、不润色、不调整顺序，也不合并或拆分行。`,
    '第三步：代码、变量名、命令、URL、数字和标点保持原样；不增删内容，不添加任何解释或总结。',
    '第四步：原文每一行对应译文同一行，两者行数必须完全相同，换行位置必须一一对应。',
    '只输出一个 JSON 对象，不要输出 Markdown 代码块或任何解释：',
    '{"lines":[{"original":"第 1 行原文","translation":"第 1 行译文"},{"original":"第 2 行原文","translation":"第 2 行译文"}],"source_lang":"原文语言代码，如 en、zh、ja"}'
  ].join('\n')
}

// 关闭“思考过程”，只让它直接输出结果，响应通常能从数秒降到 1~2 秒
function fastModeOptions(providerId, model) {
  const name = String(model || '').trim()
  if (providerId === 'zhipu' && /^glm-4\.[5-9]v/i.test(name)) {
    return { thinking: { type: 'disabled' } }
  }
  if (providerId === 'dashscope') {
    if (/^qwen3/i.test(name)) return { enable_thinking: false }
    // 百炼托管的 Kimi K3 / K2.6 默认开启思考，可显式关闭
    if (/^kimi-(k3|k2\.6)/i.test(name)) return { enable_thinking: false }
  }
  return {}
}

// 这些模型的采样参数是固定值，传 temperature: 0 会被平台拒绝
function usesFixedTemperature(providerId, model) {
  const name = String(model || '').trim()
  return providerId === 'dashscope' && /^kimi(?:\/kimi)?-/i.test(name)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 从平台返回体里取出真正的限流原因，避免所有 429 都显示同一句话
function providerReason(detail) {
  try {
    const data = JSON.parse(detail)
    if (data && data.error) {
      if (typeof data.error === 'string') return data.error
      return data.error.message || data.error.code || ''
    }
    if (data && data.detail) {
      return typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)
    }
    return data.message || ''
  } catch (err) {
    const text = String(detail || '').trim()
    return text && text.length <= 200 ? text.replace(/<[^>]+>/g, ' ') : ''
  }
}

function rateLimitWait(response, attempt) {
  const header = Number(response.headers.get('retry-after'))
  if (Number.isFinite(header) && header > 0) {
    return Math.min(header * 1000, RETRY_MAX)
  }
  return Math.min(RETRY_BASE * 2 ** (attempt - 1), RETRY_MAX)
}

// 百炼等平台在“免费额度用完 + 仅使用免费额度”时返回的提示
function isFreeTierExhausted(detail) {
  return /AllocationQuota\.FreeTierOnly|free\s*quota\s*(has\s*been\s*)?exhaust|use\s+free\s+tier\s+only|仅使用免费额度|免费额度.*(用完|耗尽)/i.test(
    String(detail || '')
  )
}

const FREE_TIER_MESSAGE =
  '该模型的免费额度已用完，且平台开启了「仅使用免费额度」。请到服务商控制台关闭该模式并充值，或在设置里换一个仍有额度的模型。'

function extractText(data) {
  let raw = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : ''
  if (Array.isArray(raw)) {
    raw = raw
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part.text === 'string') return part.text
        if (part && typeof part.content === 'string') return part.content
        return ''
      })
      .join('')
  }
  return typeof raw === 'string' ? raw : ''
}

function parseContent(data) {
  const raw = extractText(data)
  if (!raw.trim()) {
    throw new OcrError('EMPTY', '模型没有返回内容，请重新截图。')
  }

  const cleaned = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim()
  let parsed = null
  try {
    parsed = JSON.parse(cleaned)
  } catch (err) {
    const match = cleaned.match(/\{[\s\S]*\}/)
    if (match) {
      try {
        parsed = JSON.parse(match[0])
      } catch (inner) {
        console.error('[glm] JSON 解析失败', inner)
      }
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new OcrError('PARSE', '返回内容无法解析，请重试。')
  }

  let original = typeof parsed.original === 'string' ? parsed.original.trim() : ''
  let translation = typeof parsed.translation === 'string' ? parsed.translation.trim() : ''

  // 新格式：按视觉行成对返回，原文和译文天然逐行对齐
  if (Array.isArray(parsed.lines) && parsed.lines.length) {
    const pairs = parsed.lines.filter(
      (item) => item && typeof item.original === 'string' && typeof item.translation === 'string'
    )
    if (pairs.length === parsed.lines.length) {
      original = pairs.map((item) => item.original).join('\n').trim()
      translation = pairs.map((item) => item.translation).join('\n').trim()
    }
  }

  if (!original) throw new OcrError('EMPTY', '没有识别到文字，换一个区域再试。')
  if (!translation) throw new OcrError('EMPTY', '译文没有生成，请重试。')

  const sourceLang = typeof parsed.source_lang === 'string'
    ? parsed.source_lang.trim().toLowerCase()
    : ''

  return { original, translation, sourceLang: sourceLang || 'unknown' }
}

async function recognize({
  providerId,
  baseURL,
  providerName,
  apiKey,
  model,
  targetLang,
  imageBase64,
  maxAttempts = MAX_ATTEMPTS
}) {
  if (!apiKey) {
    throw new OcrError('NO_KEY', '还没有填写 API Key，请先在设置中填入。')
  }

  const imageUrl = imageBase64.startsWith('data:')
    ? imageBase64
    : `data:image/jpeg;base64,${imageBase64}`
  const prompt = buildPrompt(targetLang)

  const makeBody = () => {
    const content = [
      { type: 'image_url', image_url: { url: imageUrl } },
      { type: 'text', text: prompt }
    ]
    const payload = {
      model,
      messages: [{ role: 'user', content }]
    }
    if (!usesFixedTemperature(providerId, model)) payload.temperature = 0
    Object.assign(payload, fastModeOptions(providerId, model))
    return payload
  }

  const body = makeBody()
  let lastError = null
  const attempts = Math.max(1, Math.min(Number(maxAttempts) || MAX_ATTEMPTS, MAX_ATTEMPTS))

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(baseURL || DEFAULT_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT)
      })

      if (response.status === 401 || response.status === 403) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] AUTH', response.status, detail)
        const reason = providerReason(detail)

        if (isFreeTierExhausted(detail)) {
          throw new OcrError('QUOTA', FREE_TIER_MESSAGE)
        }
        if (/model\s*(is\s*)?disabled|model.*(not.*available|offline)|模型.*(禁用|下线|不可用)/i.test(detail)) {
          throw new OcrError('MODEL', '该模型已被平台禁用或下线，请在设置中换一个模型 ID。')
        }
        if (
          response.status === 403 &&
          /(permission|access|denied|无权|未开通|not authorized)/i.test(detail)
        ) {
          throw new OcrError(
            'PERMISSION',
            reason || '当前账号无权使用该模型，请确认模型已开通或可免费调用。'
          )
        }
        throw new OcrError('AUTH', reason || 'API Key 无效或已过期，请在设置中更新。')
      }

      if (response.status === 429) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] 429', response.headers.get('retry-after') || '', detail)
        const reason = providerReason(detail)

        if (isFreeTierExhausted(detail)) {
          throw new OcrError('QUOTA', FREE_TIER_MESSAGE)
        }
        // 额度用完、欠费这类问题重试没有意义，直接给出明确提示
        if (/(1302|1304|欠费|余额|额度|quota)/i.test(detail)) {
          throw new OcrError('QUOTA', reason || '免费额度已用完或账户受限，请更换服务商。')
        }

        const wait = rateLimitWait(response, attempt)
        lastError = new OcrError('RATE_LIMIT', reason || '免费模型当前并发/频率受限')
        lastError.retryAfter = Math.ceil(wait / 1000)
        if (attempt < attempts) {
          await sleep(wait)
          continue
        }
        throw lastError
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] HTTP', response.status, detail)
        const reason = providerReason(detail)

        if (isFreeTierExhausted(detail)) {
          throw new OcrError('QUOTA', FREE_TIER_MESSAGE)
        }
        // 400/404 属于请求或账户问题，重试没有意义，直接给出可操作的原因
        if (response.status === 400 || response.status === 404) {
          if (/arrearage|overdue|欠费|欠款|余额不足/i.test(detail)) {
            throw new OcrError('ARREARAGE', '账户欠费或服务未开通，请到该平台控制台结清欠费/开通后重试。')
          }
          if (/model\s*(is\s*)?disabled|model.*(not.*available|offline)|模型.*(禁用|下线|不可用)/i.test(detail)) {
            throw new OcrError('MODEL', '该模型已被平台禁用或下线，请在设置中换一个模型 ID。')
          }
          if (
            /(model.*not.*(found|exist|support)|model_not_found|invalid.*model|unsupported.*model|does not exist)/i.test(
              detail
            )
          ) {
            throw new OcrError('MODEL', reason || '模型 ID 不存在或不受支持，请在设置中检查。')
          }
          throw new OcrError(
            'REQUEST',
            reason || `模型服务拒绝了请求（${response.status}），请检查 Key、模型 ID 或账户状态。`
          )
        }

        if (response.status >= 500 && attempt < attempts) {
          await sleep(Math.min(RETRY_BASE * attempt, RETRY_MAX))
          continue
        }
        throw new OcrError('HTTP', reason || `模型服务返回 ${response.status}，请稍后再试。`)
      }

      const data = await response.json()
      const parsed = parseContent(data)
      let translation = alignTranslation(parsed.original, parsed.translation, targetLang)
      // 单次返回行数对不上时，按原文逐行重译一次，保证译文换行与原文一致
      if (lineCount(translation) !== lineCount(parsed.original)) {
        console.warn('[glm] 译文行数与原文不一致，按行重译')
        try {
          translation = await translateText({
            providerId,
            baseURL,
            providerName,
            apiKey,
            targetLang,
            text: parsed.original,
            model
          })
        } catch (repairErr) {
          console.error('[glm] 按行重译失败，保留模型原始译文', repairErr)
        }
      }
      return { ...parsed, translation }
    } catch (err) {
      if (err instanceof OcrError) {
        if (err.code === 'RATE_LIMIT' && attempt < attempts) {
          await sleep(Math.min(RETRY_BASE * attempt, RETRY_MAX))
          continue
        }
        throw err
      }

      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        lastError = new OcrError('TIMEOUT', '请求超时，请检查网络后重试。')
        if (attempt < attempts) continue
        throw lastError
      }

      console.error('[glm] 请求失败', err)
      lastError = new OcrError('NETWORK', `网络异常，无法连接${providerName || '模型'}服务。`)
      if (attempt < attempts) {
        await sleep(RETRY_BASE * attempt)
        continue
      }
      throw lastError
    }
  }

  throw lastError || new OcrError('UNKNOWN', '识别失败，请重试。')
}

async function requestText({ providerId, baseURL, providerName, apiKey, model, messages, maxAttempts = 3 }) {
  let lastError = null
  // 翻译同样要关掉思考模式，否则 qwen3 / glm-4.5v 会先吐一大段思考再给译文
  const fastMode = fastModeOptions(providerId, model) || {}
  // Kimi 等模型的采样参数是固定值，传 temperature 会被平台拒绝
  const payload = { model, messages, ...fastMode }
  if (!usesFixedTemperature(providerId, model)) payload.temperature = 0

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(baseURL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT)
      })

      if (response.status === 401 || response.status === 403) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] AUTH', response.status, detail)
        const reason = providerReason(detail)
        if (isFreeTierExhausted(detail)) {
          throw new OcrError('QUOTA', FREE_TIER_MESSAGE)
        }
        if (/model\s*(is\s*)?disabled|model.*(not.*available|offline)|模型.*(禁用|下线|不可用)/i.test(detail)) {
          throw new OcrError('MODEL', '该模型已被平台禁用或下线，请在设置中换一个模型 ID。')
        }
        throw new OcrError('AUTH', reason || 'API Key 无效或已过期，请在设置中更新。')
      }

      if (response.status === 429) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] 429', response.headers.get('retry-after') || '', detail)
        const reason = providerReason(detail)
        if (isFreeTierExhausted(detail)) {
          throw new OcrError('QUOTA', FREE_TIER_MESSAGE)
        }
        if (/(1302|1304|欠费|余额|额度|quota)/i.test(detail)) {
          throw new OcrError('QUOTA', reason || '免费额度已用完或账户受限，请更换服务商。')
        }
        const wait = rateLimitWait(response, attempt)
        lastError = new OcrError('RATE_LIMIT', reason || '免费模型当前并发/频率受限')
        lastError.retryAfter = Math.ceil(wait / 1000)
        if (attempt < maxAttempts) {
          await sleep(wait)
          continue
        }
        throw lastError
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] HTTP', response.status, detail)
        const reason = providerReason(detail)
        if (isFreeTierExhausted(detail)) {
          throw new OcrError('QUOTA', FREE_TIER_MESSAGE)
        }
        if (/model\s*(is\s*)?disabled|model.*(not.*available|offline)|模型.*(禁用|下线|不可用)/i.test(detail)) {
          throw new OcrError('MODEL', '该模型已被平台禁用或下线，请在设置中换一个模型 ID。')
        }
        if (response.status === 400 || response.status === 404) {
          if (/arrearage|overdue|欠费|欠款|余额不足/i.test(detail)) {
            throw new OcrError('ARREARAGE', '账户欠费或服务未开通，请到该平台控制台结清欠费/开通后重试。')
          }
          throw new OcrError(
            'REQUEST',
            reason || `模型服务拒绝了请求（${response.status}），请检查 Key、模型 ID 或账户状态。`
          )
        }
        if (response.status >= 500 && attempt < maxAttempts) {
          await sleep(Math.min(RETRY_BASE * attempt, RETRY_MAX))
          continue
        }
        throw new OcrError('HTTP', reason || `模型服务返回 ${response.status}，请稍后再试。`)
      }

      const data = await response.json()
      const text = extractText(data).trim()
      if (!text) throw new OcrError('EMPTY', '模型没有返回内容，请重新截图。')
      return text
    } catch (err) {
      if (err instanceof OcrError) {
        if (err.code === 'RATE_LIMIT' && attempt < maxAttempts) {
          await sleep(Math.min(RETRY_BASE * attempt, RETRY_MAX))
          continue
        }
        throw err
      }
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        lastError = new OcrError('TIMEOUT', '请求超时，请检查网络后重试。')
        if (attempt < maxAttempts) continue
        throw lastError
      }
      console.error('[glm] 请求失败', err)
      lastError = new OcrError('NETWORK', `网络异常，无法连接${providerName || '模型'}服务。`)
      if (attempt < maxAttempts) {
        await sleep(RETRY_BASE * attempt)
        continue
      }
      throw lastError
    }
  }

  throw lastError || new OcrError('UNKNOWN', '识别失败，请重试。')
}

async function recognizeOcr({ providerId, baseURL, providerName, apiKey, model, imageBase64 }) {
  // DeepSeek-OCR 是单轮专用 OCR 模型，只认官方预设提示词；
  // 传长中文指令（尤其提到表格）会退化成复读提示词。
  const prompt =
    model === 'deepseek-ai/DeepSeek-OCR'
      ? 'Free OCR.'
      : '请按图片中的视觉行逐行提取全部文字，保持原有顺序和换行：图片里在哪里换行就在哪里换行，不要合并行，不要自行折行，不要翻译，不要解释，只输出文字。'
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
        { type: 'text', text: prompt }
      ]
    }
  ]
  return requestText({ providerId, baseURL, providerName, apiKey, model, messages })
}

async function translateText({ providerId, baseURL, providerName, apiKey, targetLang, text, model = TRANSLATE_MODEL }) {
  const target = LANGUAGE_LABEL[targetLang] || LANGUAGE_LABEL.zh
  const lines = toLines(text)
  if (!lines.length) throw new OcrError('EMPTY', '没有可翻译的文字。')

  const raw = await requestText({
    providerId,
    baseURL,
    providerName,
    apiKey,
    model,
    messages: [{ role: 'user', content: buildLinePrompt(lines, target) }]
  })
  let translatedLines = parseTranslatedLines(raw, lines.length)
  const sourceLang = dominantLang(lines.join('\n'))
  const echoed =
    translatedLines &&
    sourceLang &&
    sourceLang !== target &&
    translatedLines.every((line, index) => line.trim() === lines[index].trim())

  // 模型没有按行数返回时，逐行翻译兜底，确保换行位置不丢
  if (!translatedLines || echoed) {
    console.warn(
      echoed ? '[glm] 模型原样返回未翻译，改为逐行翻译' : '[glm] 译文行数不一致，改为逐行翻译'
    )
    translatedLines = []
    for (const line of lines) {
      if (!line.trim()) {
        translatedLines.push(line)
        continue
      }
      const one = await requestText({
        providerId,
        baseURL,
        providerName,
        apiKey,
        model,
        messages: [
          {
            role: 'user',
            content: `请把下面这一行翻译成${target}。只输出译文，不要解释，不要换行，不要加引号或编号：\n${line}`
          }
        ]
      })
      translatedLines.push(String(one).replace(/\r\n?/g, '\n').replace(/\s*\n+\s*/g, ' ').trim())
    }
  }

  return alignTranslation(text, translatedLines.join('\n'), targetLang)
}

// ---------- 讯飞：OCR 大模型 + 机器翻译 ----------

function xfyunDate() {
  return new Date().toUTCString()
}

function hmacBase64(secret, origin) {
  return crypto.createHmac('sha256', secret).update(origin, 'utf8').digest('base64')
}

// 讯飞 HTTP 接口要求 Host / Date 参与签名，而 fetch 不允许改这两个头，改用 https 模块
function httpsPostJson(urlString, headers, body, timeout) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString)
    const request = https.request(
      {
        method: 'POST',
        hostname: url.hostname,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        timeout
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          resolve({
            status: Number(response.statusCode) || 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    request.on('timeout', () => request.destroy(new Error('TIMEOUT')))
    request.on('error', reject)
    request.write(body)
    request.end()
  })
}

function isTimeoutError(err) {
  return Boolean(err) && (err.message === 'TIMEOUT' || err.code === 'ETIMEDOUT')
}

// 通用文档识别（OCR 大模型）的 URL 签名：host/date/request-line
function signXfyunOcrUrl(baseURL, apiKey, apiSecret) {
  const url = new URL(baseURL)
  const date = xfyunDate()
  const origin = `host: ${url.host}\ndate: ${date}\nPOST ${url.pathname} HTTP/1.1`
  const signature = hmacBase64(apiSecret, origin)
  const authorization = Buffer.from(
    `hmac username="${apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
    'utf8'
  ).toString('base64')
  return `${baseURL}?authorization=${encodeURIComponent(authorization)}&host=${encodeURIComponent(url.host)}&date=${encodeURIComponent(date)}`
}

function stripMarkdown(value) {
  return value
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function collectXfyunText(node, out) {
  if (!node) return
  if (Array.isArray(node)) {
    node.forEach((item) => collectXfyunText(item, out))
    return
  }
  if (typeof node !== 'object') return
  if (typeof node.text === 'string' && node.text.trim()) {
    out.push(node.text.trim())
  } else if (Array.isArray(node.text)) {
    const joined = node.text.filter((part) => typeof part === 'string').join('')
    if (joined.trim()) out.push(joined.trim())
  }
  for (const key of Object.keys(node)) {
    if (key === 'text') continue
    collectXfyunText(node[key], out)
  }
}

// 只取 OCR 结构里的 textline 节点：每个节点就是图片里的一行，按原顺序还原换行
function collectXfyunLines(node, out) {
  if (!node) return
  if (Array.isArray(node)) {
    node.forEach((item) => collectXfyunLines(item, out))
    return
  }
  if (typeof node !== 'object') return
  if (node.type === 'textline') {
    const text = Array.isArray(node.text)
      ? node.text.filter((part) => typeof part === 'string').join('')
      : typeof node.text === 'string'
        ? node.text
        : ''
    if (text.trim()) out.push(text.trim())
    return
  }
  for (const key of Object.keys(node)) {
    if (key === 'text') continue
    collectXfyunLines(node[key], out)
  }
}

// 返回体里的 text 是 base64 编码的 JSON；优先按 textline 还原图片里的逐行布局
function xfyunPlainText(decoded) {
  let parsed = null
  try {
    parsed = JSON.parse(decoded)
  } catch (err) {
    return decoded.trim()
  }

  const pages = Array.isArray(parsed.image) ? parsed.image : []
  const lines = []
  for (const page of pages) collectXfyunLines(page, lines)
  if (lines.length) return lines.join('\n')

  const document = Array.isArray(parsed.document) ? parsed.document : []
  const markdown = document.find(
    (item) => item && item.name === 'markdown' && typeof item.value === 'string'
  )
  if (markdown && markdown.value.trim()) return stripMarkdown(markdown.value)

  const sed = document.find((item) => item && item.name === 'sed')
  if (sed && typeof sed.value === 'string' && sed.value.trim()) return sed.value.trim()

  const chunks = []
  const image = pages[0] || null
  const content = image && image.content
  const candidate = Array.isArray(content) ? content[0] : content
  collectXfyunText(candidate, chunks)
  return chunks.join('\n').trim()
}

async function recognizeXfyun({ appId, apiKey, apiSecret, imageBase64 }) {
  if (!appId || !apiKey || !apiSecret) {
    throw new OcrError('NO_KEY', '讯飞需要 APPID、APIKey、APISecret 三项，请先在设置里填全。')
  }

  const body = JSON.stringify({
    header: { app_id: appId, status: 0 },
    parameter: {
      ocr: {
        result_option: 'normal,no_line_position',
        result_format: 'json,markdown',
        output_type: 'one_shot',
        exif_option: '0',
        json_element_option: '',
        markdown_element_option: 'watermark=0,page_header=0,page_footer=0,page_number=0,graph=0',
        sed_element_option: 'watermark=0,page_header=0,page_footer=0,page_number=0,graph=0',
        alpha_option: '0',
        rotation_min_angle: 5,
        result: { encoding: 'utf8', compress: 'raw', format: 'plain' }
      }
    },
    payload: {
      image: { encoding: 'jpg', image: imageBase64, status: 0, seq: 0 }
    }
  })

  let response
  try {
    response = await httpsPostJson(
      signXfyunOcrUrl(XFYUN_OCR_URL, apiKey, apiSecret),
      { 'Content-Type': 'application/json' },
      body,
      XFYUN_OCR_TIMEOUT
    )
  } catch (err) {
    if (isTimeoutError(err)) throw new OcrError('TIMEOUT', '讯飞识别超时，请检查网络后重试。')
    console.error('[xfyun] 请求失败', err)
    throw new OcrError('NETWORK', '网络异常，无法连接讯飞服务。')
  }

  if (response.status === 401 || response.status === 403) {
    console.error('[xfyun] AUTH', response.status, response.body)
    throw new OcrError(
      'AUTH',
      '讯飞的 APIKey / APISecret 不正确，或本机时间与标准时间相差超过 5 分钟。'
    )
  }

  if (response.status < 200 || response.status >= 300) {
    console.error('[xfyun] HTTP', response.status, response.body)
    throw new OcrError('HTTP', `讯飞服务返回 ${response.status}，请稍后再试。`)
  }

  let data = null
  try {
    data = JSON.parse(response.body)
  } catch (err) {
    throw new OcrError('PARSE', '讯飞返回内容无法解析，请重试。')
  }

  const header = data.header || {}
  const code = Number(header.code)
  if (code !== 0) {
    console.error('[xfyun] OCR 错误', header)
    if (code === 10010) {
      throw new OcrError(
        'PERMISSION',
        '这个 APPID 还没有 OCR 大模型授权或调用量已用完，请在讯飞控制台确认服务已购买并绑定应用。'
      )
    }
    if (code === 10009) {
      throw new OcrError('REQUEST', '讯飞认为图片数据不合法，请重新截图。')
    }
    throw new OcrError('REQUEST', header.message || `讯飞返回错误（${code}）。`)
  }

  const encoded = data.payload && data.payload.result && data.payload.result.text
  if (!encoded) throw new OcrError('EMPTY', '讯飞没有识别到文字，换一个区域再试。')

  const text = xfyunPlainText(Buffer.from(String(encoded), 'base64').toString('utf8'))
  if (!text) throw new OcrError('EMPTY', '没有识别到文字，换一个区域再试。')
  return text
}

function splitXfyunChunks(text, maxBytes) {
  const chunks = []
  let current = ''
  for (const char of text) {
    if (current && Buffer.byteLength(current + char, 'utf8') > maxBytes) {
      chunks.push(current)
      current = ''
    }
    current += char
  }
  if (current.trim()) chunks.push(current)
  return chunks
}

async function xfyunTranslateChunk({ appId, apiKey, apiSecret, from, to, text }) {
  const body = JSON.stringify({
    common: { app_id: appId },
    business: { from, to },
    data: { text: Buffer.from(text, 'utf8').toString('base64') }
  })

  const url = new URL(XFYUN_MT_URL)
  const date = xfyunDate()
  const digest = `SHA-256=${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}`
  const origin = `host: ${url.host}\ndate: ${date}\nPOST ${url.pathname} HTTP/1.1\ndigest: ${digest}`
  const signature = hmacBase64(apiSecret, origin)
  const authorization = `api_key="${apiKey}", algorithm="hmac-sha256", headers="host date request-line digest", signature="${signature}"`

  let response
  try {
    response = await httpsPostJson(
      XFYUN_MT_URL,
      {
        'Content-Type': 'application/json',
        Accept: 'application/json,version=1.0',
        Host: url.host,
        Date: date,
        Digest: digest,
        Authorization: authorization
      },
      body,
      XFYUN_MT_TIMEOUT
    )
  } catch (err) {
    if (isTimeoutError(err)) throw new OcrError('TIMEOUT', '讯飞翻译超时，请检查网络后重试。')
    console.error('[xfyun] 翻译请求失败', err)
    throw new OcrError('NETWORK', '网络异常，无法连接讯飞机器翻译服务。')
  }

  if (response.status === 401 || response.status === 403) {
    console.error('[xfyun] 翻译鉴权失败', response.status, response.body)
    throw new OcrError(
      'AUTH',
      '讯飞机器翻译鉴权失败，请确认 APIKey / APISecret 正确，且本机时间准确。'
    )
  }

  let data = null
  try {
    data = JSON.parse(response.body)
  } catch (err) {
    throw new OcrError('PARSE', '讯飞机器翻译返回内容无法解析，请重试。')
  }

  const code = Number(data.code)
  if (code !== 0) {
    console.error('[xfyun] 翻译错误', data)
    if (code === 10105 || code === 10110 || code === 11200) {
      throw new OcrError(
        'PERMISSION',
        '讯飞机器翻译没有授权（licc failed），请在控制台免费领取「机器翻译」并绑定当前应用后再试。'
      )
    }
    throw new OcrError('REQUEST', data.message || `讯飞机器翻译返回错误（${code}）。`)
  }

  const dst = data.data && data.data.result && data.data.result.trans_result && data.data.result.trans_result.dst
  if (!dst || !String(dst).trim()) {
    throw new OcrError('EMPTY', '讯飞机器翻译没有返回译文，请重试。')
  }
  return String(dst).trim()
}

// 判断一行是否需要翻译以及方向；已是目标语言的整行直接保留
function xfyunLinePlan(line, targetLang) {
  if (!line.trim()) return null
  if (targetLang === 'en') {
    if (!/[\u4e00-\u9fff]/.test(line)) return null
    return { from: 'cn', to: 'en' }
  }
  if (!/[A-Za-z]/.test(line)) return null
  return { from: 'en', to: 'cn' }
}

// 单行翻译：超长行按字节切块，块之间不插入换行，保证输出仍是一行
async function translateXfyunLine({ appId, apiKey, apiSecret, from, to, line }) {
  if (!line.trim()) return line
  const chunks = splitXfyunChunks(line, XFYUN_MT_CHUNK_BYTES)
  if (!chunks.length) return line

  let text = ''
  for (const chunk of chunks) {
    text += await xfyunTranslateChunk({ appId, apiKey, apiSecret, from, to, text: chunk })
  }
  return text.replace(/\r\n?/g, '\n').replace(/\s*\n+\s*/g, ' ').trim()
}

// 多行合并成一次请求；返回行数对不上时退回逐行，避免整组换行错位
async function translateXfyunGroup({ appId, apiKey, apiSecret, from, to, lines }) {
  if (lines.length === 1) {
    return [await translateXfyunLine({ appId, apiKey, apiSecret, from, to, line: lines[0] })]
  }

  const text = lines.join('\n')
  if (Buffer.byteLength(text, 'utf8') <= XFYUN_MT_CHUNK_BYTES) {
    const dst = await xfyunTranslateChunk({ appId, apiKey, apiSecret, from, to, text })
    const parts = String(dst)
      .replace(/\r\n?/g, '\n')
      .replace(/\n+$/, '')
      .split('\n')
    if (parts.length === lines.length) return parts
    console.warn('[xfyun] 整组翻译行数不一致，改为逐行翻译')
  }

  const out = []
  for (const line of lines) {
    out.push(await translateXfyunLine({ appId, apiKey, apiSecret, from, to, line }))
  }
  return out
}

async function translateXfyun({ appId, apiKey, apiSecret, targetLang, text }) {
  if (!appId || !apiKey || !apiSecret) {
    throw new OcrError('NO_KEY', '讯飞需要 APPID、APIKey、APISecret 三项，请先在设置里填全。')
  }

  const lines = toLines(text)
  if (!lines.length) throw new OcrError('EMPTY', '没有可翻译的文字。')

  const out = []
  let group = []
  let groupFrom = ''
  let groupTo = ''
  let groupBytes = 0

  const flush = async () => {
    if (!group.length) return
    const parts = await translateXfyunGroup({
      appId,
      apiKey,
      apiSecret,
      from: groupFrom,
      to: groupTo,
      lines: group
    })
    out.push(...parts)
    group = []
    groupFrom = ''
    groupTo = ''
    groupBytes = 0
  }

  for (const line of lines) {
    const plan = xfyunLinePlan(line, targetLang)
    if (!plan) {
      await flush()
      out.push(line)
      continue
    }

    const bytes = Buffer.byteLength(line, 'utf8')
    if (
      group.length &&
      (plan.from !== groupFrom ||
        plan.to !== groupTo ||
        groupBytes + bytes + 1 > XFYUN_MT_CHUNK_BYTES)
    ) {
      await flush()
    }

    groupFrom = plan.from
    groupTo = plan.to
    group.push(line)
    groupBytes += bytes + (group.length > 1 ? 1 : 0)
  }
  await flush()
  return out.join('\n')
}

// 词性和词性名兜底：模型偶尔只给 n. 不给“名词”，按常见缩写补齐
const POS_NAMES = {
  'n.': '名词',
  'v.': '动词',
  'vt.': '及物动词',
  'vi.': '不及物动词',
  'adj.': '形容词',
  'adv.': '副词',
  'prep.': '介词',
  'conj.': '连词',
  'pron.': '代词',
  'num.': '数词',
  'art.': '冠词',
  'int.': '感叹词',
  'phr.': '短语'
}

// 判断输入像不像一个词或短语（而不是整句）：没有换行和句读标点，词数不超过 5 个
function looksLikeTerm(text) {
  const value = String(text == null ? '' : text).trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
  if (!value || /[\r\n]/.test(value)) return false
  if (value.length > 48) return false
  if (/[.!?。！？；;：:,，、]/.test(value)) return false
  return value.split(/\s+/).length <= 5
}

// 讯飞机器翻译、硅基流动的 Hunyuan-MT 和各类 OCR 专用模型给不了词性和多义项；
// 只有能听结构化指令的大模型才发词典请求
function supportsDictionary(providerId, model) {
  const name = String(model || '').trim()
  if (!name) return false
  if (providerId === 'xfyun') return false
  if (name === TRANSLATE_MODEL) return false
  if (providerId === 'siliconflow' && (OCR_ONLY_MODELS.has(name) || /ocr/i.test(name))) return false
  return true
}

const DICT_UNSUPPORTED_NOTE =
  '当前服务商仅支持整句翻译；词性、多义项需要智谱/通义等大模型。'
const DICT_MISMATCH_NOTE = '词典结果未能对应到原词，已回退为整句翻译；可以再试一次。'

function normalizeTerm(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function buildDictionaryPrompt(text, target, retry) {
  return [
    `你是一部严谨的双语词典。用户输入是一个词或短语，请翻译成${target}，并列出它的词典式释义。`,
    '要求：',
    '1) 列出该词/短语的所有常见词性，例如 n.（名词）、v.（动词）、adj.（形容词）、adv.（副词）、prep.（介词）、conj.（连词）、pron.（代词）、num.（数词）、int.（感叹词）、phr.（短语）；没有常见用法的词性不要列。',
    `2) 每个词性单独一项，meanings 里列全该词性的常见${target}释义，常用义项在前；不要写例句、编号或解释。`,
    `3) 如果原文本身已经是${target}，保留原文并给出另一种语言的对应释义，词性照常标注。`,
    '4) related 列出常见派生词或词形变化（复数、过去式、形容词形式等），每项含 word、pos、meanings；没有就返回空数组。',
    '5) 只写有把握的常见义项，不要编造生僻义。',
    '6) word 字段必须原样返回下面“输入”里的词或短语，不得替换成别的词；entries 和 related 必须围绕这个词条。',
    '只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释：',
    '{"word":"词或短语","entries":[{"pos":"n.","posName":"名词","meanings":["释义1","释义2"]}],"related":[{"word":"相关词","pos":"n.","meanings":["释义1"]}],"translation":"主要译文"}',
    '',
    `输入：${text}`,
    ...(retry ? ['注意：上一次的输出与原词对不上，这次必须只围绕上面的输入作答。'] : [])
  ].join('\n')
}

function normalizeMeanings(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const value = item.trim().replace(/^[-•·]\s*/, '')
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

// 解析词典 JSON；解析不出有效词性义项时返回 null，由调用方回退到整句翻译
function parseDictionary(raw, fallbackWord) {
  const cleaned = stripCodeFence(raw)
  if (!cleaned) return null

  let parsed = null
  try {
    parsed = JSON.parse(cleaned)
  } catch (err) {
    const match = cleaned.match(/\{[\s\S]*\}/)
    if (!match) return null
    try {
      parsed = JSON.parse(match[0])
    } catch (inner) {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object') return null

  const entries = []
  if (Array.isArray(parsed.entries)) {
    for (const item of parsed.entries) {
      if (!item || typeof item !== 'object') continue
      const meanings = normalizeMeanings(item.meanings)
      if (!meanings.length) continue
      const pos = typeof item.pos === 'string' && item.pos.trim() ? item.pos.trim() : ''
      const rawName = typeof item.posName === 'string' && item.posName.trim() ? item.posName.trim() : ''
      if (!pos && !rawName) continue
      entries.push({
        pos: pos || rawName,
        posName: rawName || POS_NAMES[(pos || '').toLowerCase()] || pos,
        meanings
      })
    }
  }
  if (!entries.length) return null

  const related = []
  if (Array.isArray(parsed.related)) {
    for (const item of parsed.related) {
      if (!item || typeof item !== 'object') continue
      const word = typeof item.word === 'string' ? item.word.trim() : ''
      const meanings = normalizeMeanings(item.meanings)
      if (!word || !meanings.length) continue
      related.push({
        word,
        pos: typeof item.pos === 'string' && item.pos.trim() ? item.pos.trim() : '—',
        meanings
      })
    }
  }

  const word = typeof parsed.word === 'string' && parsed.word.trim() ? parsed.word.trim() : fallbackWord
  const translation =
    typeof parsed.translation === 'string' && parsed.translation.trim()
      ? parsed.translation.trim()
      : entries[0].meanings.join('；')
  return { word, translation, entries, related }
}

async function requestDictionary({ providerId, baseURL, providerName, apiKey, model, text, targetLang }) {
  const target = LANGUAGE_LABEL[targetLang] || LANGUAGE_LABEL.zh
  // 模型偶尔会答非所问（返回另一个词的词典），核对 word 是否与原词一致；不一致重试一次，仍不一致就回退
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const raw = await requestText({
      providerId,
      baseURL,
      providerName,
      apiKey,
      model,
      messages: [{ role: 'user', content: buildDictionaryPrompt(text, target, attempt > 1) }]
    })
    const dictionary = parseDictionary(raw, '')
    if (dictionary && normalizeTerm(dictionary.word) === normalizeTerm(text)) {
      return { ...dictionary, word: text }
    }
    console.warn(
      '[translate] 词典结果与原词不一致',
      attempt === 1 ? '重试' : '放弃',
      JSON.stringify(text),
      '->',
      JSON.stringify(dictionary && dictionary.word)
    )
  }
  return null
}

// 纯文本翻译：中文翻成英文，其它语言翻成中文，方向由输入自动决定。
// 输入是词或短语时优先要“词性 + 多义项 + 相关词形”的词典结果；
// 模型给不了（专用翻译接口或 JSON 解析失败）就回退到整句翻译，不丢译文。
async function translatePlain({
  providerId,
  baseURL,
  providerName,
  apiKey,
  appId,
  apiSecret,
  text,
  model
}) {
  const raw = String(text || '').trim()
  if (!raw) throw new OcrError('EMPTY', '请先输入要翻译的内容。')

  const targetLang = /[\u4e00-\u9fff]/.test(raw) ? 'en' : 'zh'
  const sourceLang = targetLang === 'en' ? 'zh' : 'en'
  const term = looksLikeTerm(raw)

  if (providerId === 'xfyun') {
    const translation = await translateXfyun({ appId, apiKey, apiSecret, targetLang, text: raw })
    return {
      sourceLang,
      targetLang,
      translation: alignTranslation(raw, translation, targetLang),
      dictionary: null,
      term,
      dictionaryNote: term ? DICT_UNSUPPORTED_NOTE : ''
    }
  }

  const translationModel = translationModelFor(providerId, model)
  let dictionaryNote = ''

  if (term) {
    if (supportsDictionary(providerId, translationModel)) {
      try {
        const dictionary = await requestDictionary({
          providerId,
          baseURL,
          providerName,
          apiKey,
          model: translationModel,
          text: raw,
          targetLang
        })
        if (dictionary) {
          return {
            sourceLang,
            targetLang,
            translation: dictionary.translation,
            dictionary: {
              word: dictionary.word,
              entries: dictionary.entries,
              related: dictionary.related
            },
            term,
            dictionaryNote: ''
          }
        }
        dictionaryNote = DICT_MISMATCH_NOTE
      } catch (err) {
        // 词典请求解析不出东西才回退；网络、限流、鉴权等错误照常抛给上层提示
        if (!(err instanceof OcrError) || !['PARSE', 'EMPTY'].includes(err.code)) throw err
        console.warn('[translate] 词典结果解析失败，回退整句翻译', err.code)
        dictionaryNote = DICT_MISMATCH_NOTE
      }
    } else {
      dictionaryNote = DICT_UNSUPPORTED_NOTE
    }
  }

  const translation = await translateText({
    providerId,
    baseURL,
    providerName,
    apiKey,
    targetLang,
    text: raw,
    model: translationModel
  })
  return { sourceLang, targetLang, translation, dictionary: null, term, dictionaryNote }
}

module.exports = {
  recognize,
  recognizeOcr,
  translateText,
  translatePlain,
  recognizeXfyun,
  translateXfyun,
  looksLikeTerm,
  parseDictionary,
  OcrError,
  DEFAULT_API_URL,
  OCR_ONLY_MODELS,
  TRANSLATE_MODEL
}
