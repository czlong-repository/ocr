<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import WindowBar from './components/WindowBar.vue'
import ResultBook from './components/ResultBook.vue'
import HistoryDrawer from './components/HistoryDrawer.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import { api } from './lib/bridge'

// idle 首页 · loading 识别中 · result 结果 · error 出错 · history 历史 · settings 设置
const view = ref('idle')
const current = ref(null)
const history = ref([])
const hasKey = ref(true)
const targetLang = ref('zh')
const holdMs = ref(500)
const triggerType = ref('mouse')
const triggerButton = ref('middle')
const hotkey = ref('Ctrl+Alt+O')
const autoLaunch = ref(true)
const retryLeft = ref(0)
const activeProvider = ref('zhipu')
const providers = ref([])
const errorMessage = ref('')
const errorCode = ref('')
const workingModel = ref('')
const workingProvider = ref('')
const workingNote = ref('')
const workingPhase = ref(1)
const toast = ref('')
const clearArmed = ref(false)
// 结果页是否由历史记录进入；只有这种情况才显示「返回历史」
const resultFromHistory = ref(false)

// 文字翻译：不经过截图，按输入内容自动决定方向
const plainInput = ref('')
const plainOutput = ref('')
const plainBusy = ref(false)
const plainError = ref('')
const plainDirection = computed(() => {
  if (!plainInput.value.trim()) return '中文译成英文，英文译成中文'
  return /[\u4e00-\u9fff]/.test(plainInput.value) ? '中文 → English' : 'English → 简体中文'
})

let toastTimer = null
let retryTimer = null
let armTimer = null
let offOcr = null
let offHistory = null

const BUTTON_LABELS = { middle: '鼠标中键', x1: '鼠标侧键（后退）', x2: '鼠标侧键（前进）' }

const activeProviderInfo = computed(
  () => providers.value.find((item) => item.id === activeProvider.value) || providers.value[0] || null
)
const serviceLabel = computed(() => {
  const info = activeProviderInfo.value
  return info ? `${info.name} / ${info.model}` : '未配置'
})
const langLabel = computed(() => (targetLang.value === 'en' ? 'English' : '简体中文'))
const holdSeconds = computed(() => (holdMs.value / 1000).toFixed(1))
const isKeyboard = computed(() => triggerType.value === 'keyboard')
const triggerButtonLabel = computed(() => BUTTON_LABELS[triggerButton.value] || BUTTON_LABELS.middle)
const hotkeyParts = computed(() =>
  String(hotkey.value || '')
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
)
const needSettings = computed(() =>
  ['NO_KEY', 'AUTH', 'RATE_LIMIT', 'QUOTA', 'ARREARAGE', 'MODEL', 'REQUEST', 'PERMISSION'].includes(
    errorCode.value
  )
)
const errorLink = computed(() => {
  if (errorCode.value === 'SCREEN_PERMISSION') {
    return {
      prefix: '授权后需要重启拾字：',
      text: '打开屏幕录制设置',
      href: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    }
  }
  if (errorCode.value === 'ARREARAGE') {
    return {
      prefix: '在费用中心查看欠费并充值：',
      text: '打开阿里云费用中心',
      href: 'https://usercenter2.aliyun.com/finance/overview'
    }
  }
  return null
})
const workingTitle = computed(() => (workingPhase.value >= 2 ? '正在翻译…' : '正在识别…'))
const workingHint = computed(() => {
  if (workingPhase.value >= 2) return '文字已识别，正在翻译'
  return workingNote.value || '正在识别文字'
})

function stopRetryCountdown() {
  if (retryTimer) {
    clearInterval(retryTimer)
    retryTimer = null
  }
  retryLeft.value = 0
}

function startRetryCountdown(seconds) {
  stopRetryCountdown()
  const total = Math.max(0, Math.ceil(Number(seconds) || 0))
  if (!total) return
  retryLeft.value = total
  retryTimer = setInterval(() => {
    retryLeft.value -= 1
    if (retryLeft.value <= 0) stopRetryCountdown()
  }, 1000)
}

function disarmClear() {
  clearArmed.value = false
  clearTimeout(armTimer)
}

function goHome() {
  stopRetryCountdown()
  current.value = null
  errorMessage.value = ''
  errorCode.value = ''
  resultFromHistory.value = false
  view.value = 'idle'
}

function openTranslate() {
  plainError.value = ''
  view.value = 'text'
}

function resetPlainResult() {
  plainError.value = ''
}

async function runTranslate() {
  if (plainBusy.value) return
  const text = plainInput.value.trim()
  if (!text) {
    plainError.value = '请先输入要翻译的内容。'
    return
  }
  plainBusy.value = true
  plainError.value = ''
  try {
    const res = await api.translatePlain({ text })
    if (!res || !res.ok) {
      plainError.value = (res && res.message) || '翻译失败，请稍后重试。'
      return
    }
    plainOutput.value = res.translation || ''
  } catch (err) {
    plainError.value = (err && err.message) || '翻译失败，请稍后重试。'
  } finally {
    plainBusy.value = false
  }
}

async function copyPlain() {
  if (!plainOutput.value) return
  try {
    await api.copyText(plainOutput.value)
    showToast('已复制译文')
  } catch (err) {
    console.error('[app] 复制失败', err)
    showToast('复制失败')
  }
}

// 回车直接翻译，Shift + 回车换行；输入法选词时的回车不算
function onPlainEnter(event) {
  if (event.isComposing || event.shiftKey) return
  event.preventDefault()
  runTranslate()
}

function showToast(message) {
  toast.value = message
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toast.value = ''
  }, 1600)
}

async function bootstrap() {
  try {
    const state = await api.getState()
    hasKey.value = Boolean(state.hasKey)
    targetLang.value = state.targetLang || 'zh'
    holdMs.value = Number(state.holdMs) || 500
    triggerType.value = state.triggerType === 'keyboard' ? 'keyboard' : 'mouse'
    triggerButton.value = ['middle', 'x1', 'x2'].includes(state.triggerButton)
      ? state.triggerButton
      : 'middle'
    hotkey.value = typeof state.hotkey === 'string' ? state.hotkey : 'Ctrl+Alt+O'
    autoLaunch.value = state.autoLaunch !== false
    activeProvider.value = state.activeProvider || 'zhipu'
    providers.value = Array.isArray(state.providers) ? state.providers : []
    history.value = Array.isArray(state.history) ? state.history : []
  } catch (err) {
    console.error('[app] 读取本地状态失败', err)
    showToast('读取本地设置失败')
  }
}

function handleOcr(event) {
  if (!event) return

  if (event.type === 'working') {
    stopRetryCountdown()
    errorMessage.value = ''
    errorCode.value = ''
    workingModel.value = typeof event.model === 'string' ? event.model : ''
    workingProvider.value =
      typeof event.provider === 'string' && event.provider
        ? event.provider
        : (activeProviderInfo.value && activeProviderInfo.value.name) || ''
    workingNote.value = typeof event.note === 'string' ? event.note : ''
    // 主进程第二次推 working 时说明文字已识别、正在翻译
    workingPhase.value = /正在翻译/.test(workingNote.value) ? 2 : 1
    view.value = 'loading'
    return
  }

  if (event.type === 'result') {
    stopRetryCountdown()
    workingModel.value = ''
    workingProvider.value = ''
    workingNote.value = ''
    current.value = event.record
    resultFromHistory.value = false
    view.value = 'result'
    return
  }

  if (event.type === 'error') {
    workingModel.value = ''
    workingProvider.value = ''
    workingNote.value = ''
    errorMessage.value = event.message || '识别失败，请重试。'
    errorCode.value = event.code || 'UNKNOWN'
    startRetryCountdown(event.retryAfter)
    view.value = 'error'
  }
}

async function startCapture() {
  try {
    await api.startCapture()
  } catch (err) {
    console.error('[app] 启动截图失败', err)
    showToast('无法启动截图')
  }
}

async function copy({ text, label }) {
  if (!text) return
  try {
    await api.copyText(text)
    showToast(label || '已复制')
  } catch (err) {
    console.error('[app] 复制失败', err)
    showToast('复制失败')
  }
}

async function toggleMaximize() {
  try {
    await api.toggleMaximize()
  } catch (err) {
    console.error('[app] 窗口最大化失败', err)
  }
}

function minimize() {
  try {
    api.minimize()
  } catch (err) {
    console.error('[app] 窗口最小化失败', err)
  }
}

function closeWindow() {
  try {
    api.closeWindow()
  } catch (err) {
    console.error('[app] 关闭窗口失败', err)
  }
}

// 只有本窗口拿到焦点时浏览器才会派发 keydown，天然满足「焦点在本程序」才收起
function onWindowKeydown(event) {
  if (event.key !== 'Escape' || event.isComposing) return
  // 设置页录制快捷键时 Esc 用来结束录制，已被上游 preventDefault，交给它处理
  if (event.defaultPrevented) return
  try {
    api.hideToTray()
  } catch (err) {
    console.error('[app] 隐藏到托盘失败', err)
  }
}

function openSettings() {
  disarmClear()
  view.value = 'settings'
}

function openHistory() {
  disarmClear()
  view.value = 'history'
}

function selectHistory(record) {
  current.value = record
  resultFromHistory.value = true
  view.value = 'result'
}

function backToHistory() {
  current.value = null
  resultFromHistory.value = false
  view.value = 'history'
}

// 清空要连点两次：三秒内再点一次才真的清
function requestClear() {
  if (!history.value.length) return
  if (!clearArmed.value) {
    clearArmed.value = true
    clearTimeout(armTimer)
    armTimer = setTimeout(() => {
      clearArmed.value = false
    }, 3000)
    return
  }
  disarmClear()
  clearHistory()
}

async function clearHistory() {
  try {
    const result = await api.clearHistory()
    if (result && result.ok === false) {
      showToast(result.message || '清空失败')
      return
    }
    history.value = result && Array.isArray(result.history) ? result.history : []
    showToast('历史已清空')
  } catch (err) {
    console.error('[app] 清空历史失败', err)
    showToast('清空失败')
  }
}

function handleSaved(config) {
  if (config) {
    hasKey.value = Boolean(config.hasKey)
    targetLang.value = config.targetLang || targetLang.value
    holdMs.value = Number(config.holdMs) || holdMs.value
    if (config.triggerType === 'mouse' || config.triggerType === 'keyboard') {
      triggerType.value = config.triggerType
    }
    if (['middle', 'x1', 'x2'].includes(config.triggerButton)) {
      triggerButton.value = config.triggerButton
    }
    if (typeof config.hotkey === 'string') hotkey.value = config.hotkey
    if (typeof config.autoLaunch === 'boolean') autoLaunch.value = config.autoLaunch
    activeProvider.value = config.activeProvider || activeProvider.value
    if (Array.isArray(config.providers)) providers.value = config.providers
  }
  goHome()
  showToast('设置已保存')
}

onMounted(() => {
  bootstrap()
  offOcr = api.onOcr(handleOcr)
  offHistory = api.onHistory((list) => {
    if (Array.isArray(list)) history.value = list
  })
  window.addEventListener('keydown', onWindowKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onWindowKeydown)
  if (offOcr) offOcr()
  if (offHistory) offHistory()
  clearTimeout(toastTimer)
  clearTimeout(armTimer)
  stopRetryCountdown()
})
</script>

<template>
  <div class="app">
    <WindowBar @minimize="minimize" @maximize="toggleMaximize" @close="closeWindow" />

    <main class="stage">
      <transition name="fade" mode="out-in">
        <div v-if="view === 'idle'" key="idle" class="s-body">
          <section class="s-left">
            <div class="s-standby">
              <div v-if="isKeyboard" class="s-keycaps">
                <template v-for="(key, index) in hotkeyParts" :key="index">
                  <i v-if="index">+</i><kbd>{{ key }}</kbd>
                </template>
                <kbd v-if="!hotkeyParts.length">未设置</kbd>
              </div>
              <svg
                v-else
                class="s-mouse"
                viewBox="0 0 46 66"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                aria-hidden="true"
              >
                <rect x="5" y="2" width="36" height="62" rx="18" />
                <path d="M5 24h36" />
                <rect
                  x="19.5"
                  y="9"
                  width="7"
                  height="13"
                  rx="3.5"
                  :fill="triggerButton === 'middle' ? '#2c4a70' : 'none'"
                  :stroke="triggerButton === 'middle' ? '#2c4a70' : 'currentColor'"
                />
                <template v-if="triggerButton !== 'middle'">
                  <rect
                    x="1.5"
                    y="19"
                    width="3.5"
                    height="14"
                    rx="1.75"
                    :fill="triggerButton === 'x1' ? '#2c4a70' : 'none'"
                    :stroke="triggerButton === 'x1' ? '#2c4a70' : 'currentColor'"
                  />
                  <rect
                    x="41"
                    y="19"
                    width="3.5"
                    height="14"
                    rx="1.75"
                    :fill="triggerButton === 'x2' ? '#2c4a70' : 'none'"
                    :stroke="triggerButton === 'x2' ? '#2c4a70' : 'currentColor'"
                  />
                </template>
              </svg>

              <div>
                <p v-if="isKeyboard" class="s-big">按 <kbd>{{ hotkey || '未设置' }}</kbd> 截屏</p>
                <p v-else class="s-big">长按 <kbd>{{ triggerButtonLabel }}</kbd> {{ holdSeconds }} 秒截屏</p>
                <div v-if="!isKeyboard" class="s-hold"><i></i><i></i><i></i><i></i><i></i></div>
                <p class="s-note">
                  {{ isKeyboard ? '想换成鼠标？到设置里改触发方式。' : '按住所选鼠标键达到该时长即触发，提前松开则取消。' }}
                </p>
              </div>
            </div>

            <div class="s-rule"></div>

            <div class="s-kv">
              <span>服务</span>
              <span>{{ serviceLabel }}</span>
            </div>
            <div class="s-kv">
              <span>译文</span>
              <span>{{ langLabel }}</span>
            </div>
            <div class="s-kv">
              <span>记录</span>
              <span>{{ history.length }} 条</span>
            </div>
            <div v-if="!hasKey" class="s-kv s-warn">
              <span>注意</span>
              <span>API Key 未设置</span>
            </div>

            <div class="s-rule"></div>

            <div class="s-acts">
              <button class="s-btn" type="button" @click="startCapture">截屏</button>
              <button class="s-link" type="button" @click="openTranslate">文字翻译</button>
              <button class="s-link" type="button" @click="openSettings">设置</button>
              <button v-if="!hasKey" class="s-link" type="button" @click="openSettings">去填写</button>
            </div>
          </section>

          <HistoryDrawer
            mode="roll"
            :items="history"
            :armed="clearArmed"
            @select="selectHistory"
            @clear="requestClear"
            @all="openHistory"
          />
        </div>

        <section v-else-if="view === 'text'" key="text" class="s-left s-plain">
          <p class="s-big">文字翻译</p>
          <p class="s-note">{{ plainDirection }} · 回车翻译，Shift + 回车换行</p>

          <textarea
            v-model="plainInput"
            class="s-plain__input"
            rows="6"
            spellcheck="false"
            placeholder="粘贴或输入要翻译的文字"
            @input="resetPlainResult"
            @keydown.enter="onPlainEnter"
          ></textarea>

          <div class="s-acts">
            <button class="s-btn" type="button" :disabled="plainBusy" @click="runTranslate">
              {{ plainBusy ? '翻译中…' : '翻译' }}
            </button>
            <button v-if="plainOutput" class="s-link" type="button" @click="copyPlain">复制译文</button>
            <button class="s-link" type="button" @click="goHome">返回</button>
          </div>

          <p v-if="plainError" class="s-plain__warn">{{ plainError }}</p>
          <div v-if="plainOutput" class="s-plain__out">{{ plainOutput }}</div>
        </section>

        <section v-else-if="view === 'loading'" key="loading" class="s-left">
          <div class="s-print">
            <div class="s-line" style="--i: 0">
              <p class="s-big">{{ workingTitle }}</p>
            </div>
            <div class="s-line" style="--i: 1">
              <div class="s-kv">
                <span>服务</span>
                <span>{{ workingProvider }} / {{ workingModel }}</span>
              </div>
            </div>
            <div class="s-line" style="--i: 2">
              <div class="s-rule"></div>
            </div>
            <div class="s-line" style="--i: 3">
              <ol class="s-steps">
                <li class="is-done"><i>✓</i>截屏</li>
                <li :class="workingPhase >= 2 ? 'is-done' : 'is-now'">
                  <i>{{ workingPhase >= 2 ? '✓' : '●' }}</i>识别
                </li>
                <li :class="{ 'is-now': workingPhase >= 2 }">
                  <i>{{ workingPhase >= 2 ? '●' : '○' }}</i>翻译
                </li>
              </ol>
              <div class="s-pbar"><i></i></div>
              <p class="s-note">{{ workingHint }}</p>
            </div>
          </div>
        </section>

        <section v-else-if="view === 'error'" key="error" class="s-left">
          <div class="s-void">作废</div>
          <p class="s-big">× 这一张没打出来</p>
          <p class="s-msg">{{ errorMessage }}</p>
          <p v-if="errorLink" class="s-note">
            {{ errorLink.prefix }}
            <a :href="errorLink.href" target="_blank" rel="noreferrer">{{ errorLink.text }} →</a>
          </p>
          <p v-if="retryLeft > 0" class="s-note">{{ retryLeft }} 秒后可重试</p>

          <div class="s-bar is-bottom">
            <button class="s-btn" type="button" :disabled="retryLeft > 0" @click="startCapture">
              重新截图<span v-if="retryLeft > 0">（{{ retryLeft }} 秒）</span>
            </button>
            <button v-if="needSettings" class="s-link" type="button" @click="openSettings">打开设置</button>
            <span class="s-bar-r">
              <button class="s-link" type="button" @click="goHome">← 返回首页</button>
            </span>
          </div>
        </section>

        <section v-else-if="view === 'result' && current" key="result" class="s-left">
          <ResultBook
            :record="current"
            :from-history="resultFromHistory"
            @recapture="startCapture"
            @copy="copy"
            @settings="openSettings"
            @home="goHome"
            @back="backToHistory"
          />
        </section>

        <section v-else-if="view === 'history'" key="history" class="s-left">
          <HistoryDrawer
            mode="page"
            :items="history"
            :armed="clearArmed"
            @select="selectHistory"
            @clear="requestClear"
            @home="goHome"
          />
        </section>

        <section v-else-if="view === 'settings'" key="settings" class="s-left">
          <SettingsDialog
            :target-lang="targetLang"
            :hold-ms="holdMs"
            :trigger-type="triggerType"
            :trigger-button="triggerButton"
            :hotkey="hotkey"
            :auto-launch="autoLaunch"
            :active-provider="activeProvider"
            :providers="providers"
            @close="goHome"
            @saved="handleSaved"
          />
        </section>
      </transition>
    </main>

    <transition name="toast">
      <div v-if="toast" class="toast">{{ toast }}</div>
    </transition>
  </div>
</template>
