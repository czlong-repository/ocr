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
    '第一步：逐字识别图片中的全部可见文字，保持原始阅读顺序和段落换行，不要增删内容，不要描述画面。',
    `第二步：把识别结果翻译为${target}。遇到混合语言时只翻译不是${target}的片段，已经是${target}的字句必须逐字保留，不改写、不润色、不调整顺序，也不合并或拆分行。`,
    '第三步：代码、变量名、命令、URL、数字和标点保持原样；不增删内容，不添加任何解释或总结。',
    '只输出一个 JSON 对象，不要输出 Markdown 代码块或任何解释：',
    '{"original":"原文","translation":"译文","source_lang":"原文语言代码，如 en、zh、ja"}'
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

  const original = typeof parsed.original === 'string' ? parsed.original.trim() : ''
  const translation = typeof parsed.translation === 'string' ? parsed.translation.trim() : ''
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
      return {
        ...parsed,
        translation: alignTranslation(parsed.original, parsed.translation, targetLang)
      }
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

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(baseURL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model, temperature: 0, messages, ...fastMode }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT)
      })

      if (response.status === 401 || response.status === 403) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] AUTH', response.status, detail)
        const reason = providerReason(detail)
        if (/model\s*(is\s*)?disabled|model.*(not.*available|offline)|模型.*(禁用|下线|不可用)/i.test(detail)) {
          throw new OcrError('MODEL', '该模型已被平台禁用或下线，请在设置中换一个模型 ID。')
        }
        throw new OcrError('AUTH', reason || 'API Key 无效或已过期，请在设置中更新。')
      }

      if (response.status === 429) {
        const detail = await response.text().catch(() => '')
        console.error('[glm] 429', response.headers.get('retry-after') || '', detail)
        const reason = providerReason(detail)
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
      : '请提取图片中的全部文字，保持原有顺序和换行，只输出文字。'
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
  const messages = [
    {
      role: 'user',
      content: `请把下面的文本翻译成${target}。要求：1) 逐行输出，行数、顺序与原文完全一致，不得增删行；2) 已经是${target}的行必须逐字保留，不改写、不润色；3) 代码、变量名、URL、数字、标点保持原样；4) 只输出结果，不要解释。\n\n${text}`
    }
  ]
  const translated = await requestText({ providerId, baseURL, providerName, apiKey, model, messages })
  return alignTranslation(text, translated, targetLang)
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

// 返回体里的 text 是 base64 编码的 JSON，优先取 document.markdown
function xfyunPlainText(decoded) {
  let parsed = null
  try {
    parsed = JSON.parse(decoded)
  } catch (err) {
    return decoded.trim()
  }

  const document = Array.isArray(parsed.document) ? parsed.document : []
  const markdown = document.find(
    (item) => item && item.name === 'markdown' && typeof item.value === 'string'
  )
  if (markdown && markdown.value.trim()) return stripMarkdown(markdown.value)

  const sed = document.find((item) => item && item.name === 'sed')
  if (sed && typeof sed.value === 'string' && sed.value.trim()) return sed.value.trim()

  const chunks = []
  const image = Array.isArray(parsed.image) ? parsed.image[0] : null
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

async function translateXfyun({ appId, apiKey, apiSecret, targetLang, text }) {
  if (!appId || !apiKey || !apiSecret) {
    throw new OcrError('NO_KEY', '讯飞需要 APPID、APIKey、APISecret 三项，请先在设置里填全。')
  }

  const from = /[\u4e00-\u9fff]/.test(text) ? 'cn' : 'en'
  const to = targetLang === 'en' ? 'en' : 'cn'
  // 原文已经是目标语言时不调用接口，直接原样保留
  if (from === to) return text

  const chunks = splitXfyunChunks(text, XFYUN_MT_CHUNK_BYTES)
  if (!chunks.length) throw new OcrError('EMPTY', '没有可翻译的文字。')

  const parts = []
  for (const chunk of chunks) {
    parts.push(await xfyunTranslateChunk({ appId, apiKey, apiSecret, from, to, text: chunk }))
  }
  return parts.join('\n')
}

// 纯文本翻译：中文翻成英文，其它语言翻成中文，方向由输入自动决定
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

  if (providerId === 'xfyun') {
    const translation = await translateXfyun({ appId, apiKey, apiSecret, targetLang, text: raw })
    return { sourceLang, targetLang, translation }
  }

  const translation = await translateText({
    providerId,
    baseURL,
    providerName,
    apiKey,
    targetLang,
    text: raw,
    model: model || textModelFor(providerId)
  })
  return { sourceLang, targetLang, translation }
}

module.exports = {
  recognize,
  recognizeOcr,
  translateText,
  translatePlain,
  recognizeXfyun,
  translateXfyun,
  OcrError,
  DEFAULT_API_URL,
  OCR_ONLY_MODELS,
  TRANSLATE_MODEL
}
