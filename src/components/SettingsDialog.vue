<script setup>
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { api } from '../lib/bridge'

const props = defineProps({
  targetLang: { type: String, default: 'zh' },
  holdMs: { type: Number, default: 500 },
  triggerType: { type: String, default: 'mouse' },
  triggerButton: { type: String, default: 'middle' },
  hotkey: { type: String, default: 'Ctrl+Alt+O' },
  wakeHotkey: { type: String, default: 'Alt+O' },
  translateHotkey: { type: String, default: 'Alt+T' },
  autoLaunch: { type: Boolean, default: true },
  activeProvider: { type: String, default: 'zhipu' },
  providers: { type: Array, default: () => [] }
})

const emit = defineEmits(['close', 'saved'])

const MOUSE_BUTTONS = { 1: 'middle', 3: 'x1', 4: 'x2' }
const BUTTONS = [
  { value: 'middle', label: '中键' },
  { value: 'x1', label: '侧键（后退）' },
  { value: 'x2', label: '侧键（前进）' }
]
const BUTTON_LABELS = { middle: '鼠标中键', x1: '鼠标侧键（后退）', x2: '鼠标侧键（前进）' }

// 模型：input = 可手填模型 ID；none = 不显示模型项
const MODEL_FIELDS = {
  dashscope: {
    kind: 'input',
    hint: '填写百炼模型 ID，例如 qwen3.8-omni-flash（需支持识图）；额度以百炼控制台为准。'
  },
  siliconflow: {
    kind: 'input',
    hint: '填写硅基流动模型 ID，如 deepseek-ai/DeepSeek-OCR、PaddlePaddle/PaddleOCR-VL-1.5（先识别再用 Hunyuan-MT 翻译）。'
  },
  zhipu: {
    kind: 'input',
    hint: '默认 glm-4.6v-flash；失败自动改用 glm-4v-flash，Key 共用。'
  },
  xfyun: { kind: 'none' }
}

const form = reactive({
  activeProvider: 'zhipu',
  targetLang: 'zh',
  holdMs: 500,
  triggerType: 'mouse',
  triggerButton: 'middle',
  hotkey: '',
  wakeHotkey: 'Alt+O',
  translateHotkey: 'Alt+T',
  autoLaunch: true,
  keys: {},
  appIds: {},
  secrets: {},
  models: {}
})

const error = ref('')
const saving = ref(false)
// '' 未在录制；'trigger' 录制截屏快捷键；'wake' 录制唤醒快捷键；'translate' 录制翻译快捷键
const recording = ref('')
const touched = ref(false)
let recordHandler = null
let recordMouseHandler = null

const current = computed(() => {
  return (
    props.providers.find((item) => item.id === form.activeProvider) ||
    props.providers[0] || {
      id: '',
      name: '',
      hasKey: false,
      hasApiKey: false,
      hasSecret: false,
      appId: '',
      model: '',
      defaultModel: '',
      note: '',
      keyUrl: ''
    }
  )
})

const isXfyun = computed(() => form.activeProvider === 'xfyun')
const keyLinkLabel = computed(() => (isXfyun.value ? '打开控制台' : '获取 Key'))

const field = computed(() => MODEL_FIELDS[current.value.id] || { kind: 'input', hint: '' })

function isReady(provider) {
  if (provider.id === 'xfyun') {
    const appId = (form.appIds[provider.id] || '').trim() || provider.appId || ''
    const key = (form.keys[provider.id] || '').trim() || provider.hasApiKey
    const secret = (form.secrets[provider.id] || '').trim() || provider.hasSecret
    return Boolean(appId && key && secret)
  }
  return Boolean(provider.hasKey || (form.keys[provider.id] || '').trim())
}

const providerRows = computed(() =>
  props.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    on: provider.id === form.activeProvider,
    status: provider.id === form.activeProvider ? '使用中' : isReady(provider) ? '已配置' : '未配置'
  }))
)

const triggerLabel = computed(() =>
  form.triggerType === 'keyboard'
    ? form.hotkey || '未设置'
    : BUTTON_LABELS[form.triggerButton] || BUTTON_LABELS.middle
)

function initForm() {
  form.activeProvider = props.activeProvider || (props.providers[0] && props.providers[0].id) || 'zhipu'
  form.targetLang = props.targetLang === 'en' ? 'en' : 'zh'
  form.holdMs = Number(props.holdMs) || 500
  form.triggerType = props.triggerType === 'keyboard' ? 'keyboard' : 'mouse'
  form.triggerButton = ['middle', 'x1', 'x2'].includes(props.triggerButton) ? props.triggerButton : 'middle'
  form.hotkey = typeof props.hotkey === 'string' ? props.hotkey : ''
  form.wakeHotkey = typeof props.wakeHotkey === 'string' ? props.wakeHotkey : 'Alt+O'
  form.translateHotkey =
    typeof props.translateHotkey === 'string' ? props.translateHotkey : 'Alt+T'
  form.autoLaunch = props.autoLaunch !== false
  form.keys = {}
  form.appIds = {}
  form.secrets = {}
  form.models = {}
  for (const provider of props.providers) {
    form.models[provider.id] = provider.model || provider.defaultModel || ''
    form.appIds[provider.id] = provider.appId || ''
  }
  error.value = ''
  saving.value = false
  touched.value = false
}

initForm()

// 状态还没读回来就进了设置页：providers 到了再填一次（用户已经动过就不覆盖）
watch(
  () => props.providers,
  (list) => {
    if (!touched.value && list.length) initForm()
  }
)

function markTouched() {
  touched.value = true
}

function stopRecord() {
  recording.value = ''
  if (recordHandler) {
    window.removeEventListener('keydown', recordHandler, true)
    recordHandler = null
  }
  if (recordMouseHandler) {
    window.removeEventListener('mousedown', recordMouseHandler, true)
    recordMouseHandler = null
  }
}

function toAccelerator(event) {
  const key = event.key
  if (!key || ['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return ''

  const modifiers = []
  if (event.ctrlKey) modifiers.push('Ctrl')
  if (event.altKey) modifiers.push('Alt')
  if (event.shiftKey) modifiers.push('Shift')
  if (event.metaKey) modifiers.push('Super')

  const named = {
    ' ': 'Space',
    Enter: 'Return',
    Escape: 'Escape',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right'
  }

  let main = named[key] || ''
  if (!main && /^[a-z0-9]$/i.test(key)) main = key.toUpperCase()
  if (!main && /^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) main = key.toUpperCase()
  if (!main) return ''
  if (!modifiers.length && !/^F\d+$/.test(main)) return ''

  return [...modifiers, main].join('+')
}

function startRecord(target = 'trigger') {
  stopRecord()
  recording.value = target
  recordHandler = (event) => {
    if (event.repeat) return
    if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      stopRecord()
      return
    }
    const accelerator = toAccelerator(event)
    if (!accelerator) return
    event.preventDefault()
    event.stopPropagation()
    if (recording.value === 'wake') {
      form.wakeHotkey = accelerator
    } else if (recording.value === 'translate') {
      form.translateHotkey = accelerator
    } else {
      form.hotkey = accelerator
      form.triggerType = 'keyboard'
    }
    stopRecord()
  }
  window.addEventListener('keydown', recordHandler, true)

  // 唤醒快捷键只接受键盘组合；截屏触发方式还允许用鼠标键
  if (target === 'trigger') {
    recordMouseHandler = (event) => {
      const button = MOUSE_BUTTONS[event.button]
      if (!button) return
      event.preventDefault()
      event.stopPropagation()
      form.triggerType = 'mouse'
      form.triggerButton = button
      stopRecord()
    }
    window.addEventListener('mousedown', recordMouseHandler, true)
  }
}

onUnmounted(stopRecord)

async function submit() {
  if (saving.value) return
  stopRecord()

  if (form.targetLang !== 'zh' && form.targetLang !== 'en') {
    error.value = '目标语言不可用'
    return
  }

  if (form.triggerType === 'keyboard' && !form.hotkey.trim()) {
    error.value = '请先按下一个键盘组合键，或改为鼠标按键触发。'
    return
  }
  const hotkeys = [
    form.triggerType === 'keyboard' ? form.hotkey.trim() : '',
    form.wakeHotkey.trim(),
    form.translateHotkey.trim()
  ].filter(Boolean)
  if (new Set(hotkeys.map((item) => item.toLowerCase())).size !== hotkeys.length) {
    error.value = '快捷键不能重复，请为截屏、唤醒、翻译分别设置不同的组合。'
    return
  }

  const active = current.value

  if (isXfyun.value) {
    const appId = (form.appIds.xfyun || '').trim() || active.appId
    const apiKey = (form.keys.xfyun || '').trim() || active.hasApiKey
    const apiSecret = (form.secrets.xfyun || '').trim() || active.hasSecret
    if (!appId) {
      error.value = '请填写讯飞 APPID'
      return
    }
    if (!apiKey) {
      error.value = '请填写讯飞 APIKey'
      return
    }
    if (!apiSecret) {
      error.value = '请填写讯飞 APISecret'
      return
    }
  } else {
    const typedKey = (form.keys[form.activeProvider] || '').trim()
    if (!active.hasKey && !typedKey) {
      error.value = `请先填写${active.name}的 API Key`
      return
    }
  }

  saving.value = true
  error.value = ''

  try {
    const result = await api.saveSettings({
      targetLang: form.targetLang,
      holdMs: form.holdMs,
      triggerType: form.triggerType,
      triggerButton: form.triggerButton,
      hotkey: form.hotkey,
      wakeHotkey: form.wakeHotkey.trim(),
      translateHotkey: form.translateHotkey.trim(),
      autoLaunch: form.autoLaunch,
      activeProvider: form.activeProvider,
      providers: props.providers.map((provider) => ({
        id: provider.id,
        apiKey: (form.keys[provider.id] || '').trim(),
        appId: (form.appIds[provider.id] || '').trim(),
        apiSecret: (form.secrets[provider.id] || '').trim(),
        model: (form.models[provider.id] || '').trim()
      }))
    })

    if (!result || result.ok === false) {
      error.value = (result && result.message) || '保存失败，请重试'
      return
    }

    emit('saved', result.config)
  } catch (err) {
    console.error('[settings] 保存失败', err)
    error.value = '保存失败，请检查磁盘权限'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <form class="s-settings" @submit.prevent="submit" @input="markTouched" @click="markTouched">
    <div class="s-set">
      <div class="s-group">
      <div class="s-row s-row--top">
        <span>识别服务</span>
        <div>
          <div class="s-prov-grid">
            <button
              v-for="provider in providerRows"
              :key="provider.id"
              class="s-prov-btn"
              :class="{ 'is-on': provider.on }"
              type="button"
              @click="form.activeProvider = provider.id"
            >
              <span>{{ provider.name }}</span>
              <em>{{ provider.status }}</em>
            </button>
          </div>
        </div>
      </div>

      <div v-if="isXfyun" class="s-row">
        <span>讯飞凭证</span>
        <div>
          <div class="s-inrow">
            <label>APPID</label>
            <input
              v-model="form.appIds.xfyun"
              class="s-in"
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="控制台里的 APPID"
            />
          </div>
          <div class="s-inrow">
            <label>APIKey</label>
            <input
              v-model="form.keys.xfyun"
              class="s-in"
              type="password"
              autocomplete="off"
              spellcheck="false"
              :placeholder="current.hasApiKey ? '已保存，留空不改' : '粘贴 APIKey'"
            />
          </div>
          <div class="s-inrow">
            <label>APISecret</label>
            <input
              v-model="form.secrets.xfyun"
              class="s-in"
              type="password"
              autocomplete="off"
              spellcheck="false"
              :placeholder="current.hasSecret ? '已保存，留空不改' : '粘贴 APISecret'"
            />
          </div>
          <p class="s-note">
            {{ current.note }}
            <a :href="current.keyUrl" target="_blank" rel="noreferrer">{{ keyLinkLabel }} →</a>
          </p>
        </div>
      </div>

      <div v-else class="s-row">
        <span>API Key</span>
        <div>
          <input
            v-model="form.keys[form.activeProvider]"
            class="s-in"
            type="password"
            autocomplete="off"
            spellcheck="false"
            :placeholder="current.hasKey ? '已保存，留空不改' : '粘贴你的 API Key'"
          />
          <p class="s-note">
            {{ current.note }}
            <a :href="current.keyUrl" target="_blank" rel="noreferrer">{{ keyLinkLabel }} →</a>
          </p>
        </div>
      </div>

      <div v-if="field.kind !== 'none'" class="s-row">
        <span>模型</span>
        <div>
          <input
            v-model="form.models[form.activeProvider]"
            class="s-in"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="current.defaultModel || current.model || '模型 ID'"
          />
          <p v-if="field.hint" class="s-note">{{ field.hint }}</p>
        </div>
      </div>
      </div>

      <div class="s-group">
        <div class="s-row">
          <span>译文</span>
          <div>
            <div class="s-seg">
              <button
                type="button"
                :class="{ 'is-on': form.targetLang === 'zh' }"
                @click="form.targetLang = 'zh'"
              >
                简体中文
              </button>
              <button
                type="button"
                :class="{ 'is-on': form.targetLang === 'en' }"
                @click="form.targetLang = 'en'"
              >
                English
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="s-group">
      <div class="s-row is-inline">
        <span>触发方式</span>
        <div>
          <div class="s-seg">
            <button
              type="button"
              :class="{ 'is-on': form.triggerType === 'mouse' }"
              @click="form.triggerType = 'mouse'"
            >
              鼠标按键
            </button>
            <button
              type="button"
              :class="{ 'is-on': form.triggerType === 'keyboard' }"
              @click="form.triggerType = 'keyboard'"
            >
              键盘快捷键
            </button>
          </div>
          <span class="s-cur">
            <span v-if="recording === 'trigger'" class="s-rec">请按下组合键，或按一个鼠标键…</span>
            <span v-else>当前 <b>{{ triggerLabel }}</b></span>
            <button
              class="s-link"
              type="button"
              @click="recording === 'trigger' ? stopRecord() : startRecord('trigger')"
            >
              {{ recording === 'trigger' ? '取消' : '修改' }}
            </button>
          </span>
        </div>
      </div>

      <template v-if="form.triggerType === 'mouse'">
        <div class="s-row">
          <span>鼠标按键</span>
          <div>
            <div class="s-seg">
              <button
                v-for="button in BUTTONS"
                :key="button.value"
                type="button"
                :class="{ 'is-on': form.triggerButton === button.value }"
                @click="form.triggerButton = button.value"
              >
                {{ button.label }}
              </button>
            </div>
          </div>
        </div>

        <div class="s-row">
          <span>按住时长</span>
          <div>
            <div class="s-range">
              <input
                v-model.number="form.holdMs"
                type="range"
                min="300"
                max="1200"
                step="50"
                aria-label="长按鼠标触发时长"
                :style="{ '--r': ((form.holdMs - 300) / 900).toFixed(4) }"
              />
              <output>{{ (form.holdMs / 1000).toFixed(1) }} 秒</output>
            </div>
            <p class="s-note">按住达到该时长即触发，提前松开则取消。</p>
          </div>
        </div>
      </template>
      </div>

      <div class="s-group">
        <div class="s-row is-inline">
          <span>唤醒快捷键</span>
          <div>
            <span class="s-cur">
              <span v-if="recording === 'wake'" class="s-rec">请按下唤醒组合键…</span>
              <span v-else>当前 <b>{{ form.wakeHotkey || '未启用' }}</b></span>
              <button
                class="s-link"
                type="button"
                @click="recording === 'wake' ? stopRecord() : startRecord('wake')"
              >
                {{ recording === 'wake' ? '取消' : '修改' }}
              </button>
              <button
                v-if="form.wakeHotkey && recording !== 'wake'"
                class="s-link"
                type="button"
                @click="form.wakeHotkey = ''"
              >
                停用
              </button>
            </span>
            <p class="s-note">任意界面按下该组合键，把拾字窗口唤到前台；默认 Alt+O，留空即停用。</p>
          </div>
        </div>
      </div>

      <div class="s-group">
        <div class="s-row is-inline">
          <span>翻译快捷键</span>
          <div>
            <span class="s-cur">
              <span v-if="recording === 'translate'" class="s-rec">请按下翻译组合键…</span>
              <span v-else>当前 <b>{{ form.translateHotkey || '未启用' }}</b></span>
              <button
                class="s-link"
                type="button"
                @click="recording === 'translate' ? stopRecord() : startRecord('translate')"
              >
                {{ recording === 'translate' ? '取消' : '修改' }}
              </button>
              <button
                v-if="form.translateHotkey && recording !== 'translate'"
                class="s-link"
                type="button"
                @click="form.translateHotkey = ''"
              >
                停用
              </button>
            </span>
            <p class="s-note">任意界面按下该组合键，把拾字窗口唤到前台并打开文字翻译；默认 Alt+T，留空即停用。</p>
          </div>
        </div>
      </div>

      <div class="s-group">
        <div class="s-row">
          <span>开机启动</span>
          <div>
            <div class="s-seg">
              <button
                type="button"
                :class="{ 'is-on': form.autoLaunch }"
                @click="form.autoLaunch = true"
              >
                开启
              </button>
              <button
                type="button"
                :class="{ 'is-on': !form.autoLaunch }"
                @click="form.autoLaunch = false"
              >
                关闭
              </button>
            </div>
            <p class="s-note">开机后在托盘静默启动，不弹出主窗口。</p>
          </div>
        </div>
      </div>
    </div>

    <p v-if="error" class="s-fail s-set-err">× {{ error }}</p>

    <div class="s-acts s-set-foot">
      <button class="s-btn" type="submit" :disabled="saving">{{ saving ? '保存中…' : '保存' }}</button>
      <button class="s-link" type="button" @click="$emit('close')">取消</button>
      <span class="s-fine">Key 加密存在本机 config.json · 历史最多 200 条 · 关闭窗口收进托盘</span>
    </div>
  </form>
</template>
