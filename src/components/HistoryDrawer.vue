<script setup>
const props = defineProps({
  // roll = 首页右侧的纸卷；page = 铺满整窗的历史列表
  mode: { type: String, default: 'roll' },
  items: { type: Array, default: () => [] },
  armed: { type: Boolean, default: false }
})

defineEmits(['select', 'clear', 'all', 'home'])

const LANG = { en: 'EN', zh: 'ZH', ja: 'JA', ko: 'KO', fr: 'FR', de: 'DE', es: 'ES', ru: 'RU' }

function pad(value, width = 2) {
  return String(value).padStart(width, '0')
}

function dateOf(at) {
  return new Date(Number(at) || Date.now())
}

function md(at) {
  const date = dateOf(at)
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function hm(at) {
  const date = dateOf(at)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 记录没有存流水号，按「最新的编号最大」推出来
function serial(index) {
  return pad(Math.max(1, props.items.length - index), 4)
}

function langPair(item) {
  const from = LANG[item.sourceLang] || 'EN'
  if (!item.translation) return `${from} → ${item.sourceLang === 'zh' ? 'EN' : 'ZH'}`
  return `${from} → ${/[\u4e00-\u9fff]/.test(item.translation) ? 'ZH' : 'EN'}`
}
</script>

<template>
  <aside v-if="mode === 'roll'" class="s-roll">
    <header>
      <span>历史</span>
      <span>{{ items.length }} 条</span>
    </header>

    <ul v-if="items.length">
      <li
        v-for="(item, index) in items"
        :key="item.id"
        role="button"
        tabindex="0"
        title="点击查看完整记录"
        @click="$emit('select', item)"
        @keydown.enter.prevent="$emit('select', item)"
        @keydown.space.prevent="$emit('select', item)"
      >
        <div class="t">{{ md(item.at) }} {{ hm(item.at) }}　No.{{ serial(index) }}</div>
        <div class="o">{{ item.original }}</div>
        <div class="z">{{ item.translation || '（翻译失败）' }}</div>
      </li>
    </ul>
    <p v-else class="s-empty">还没有记录</p>

    <footer>
      <button class="s-link" :class="{ 'is-armed': armed }" type="button" @click="$emit('clear')">
        {{ armed ? '确认清空' : '清空' }}
      </button>
      <button class="s-link" type="button" @click="$emit('all')">全部</button>
    </footer>
  </aside>

  <div v-else class="s-hist">
    <div class="s-slip-h">
      <b>历史 · 共 {{ items.length }} 条</b>
      <span>最多保留 200 条 · 点一条查看全文</span>
    </div>
    <div class="s-rule"></div>

    <ul v-if="items.length">
      <li
        v-for="(item, index) in items"
        :key="item.id"
        role="button"
        tabindex="0"
        title="点击查看完整记录"
        @click="$emit('select', item)"
        @keydown.enter.prevent="$emit('select', item)"
        @keydown.space.prevent="$emit('select', item)"
      >
        <div class="t">
          {{ md(item.at) }} {{ hm(item.at) }}<br />No.{{ serial(index) }}　{{ langPair(item) }}
        </div>
        <div class="c">
          <p>{{ item.original }}</p>
          <p>{{ item.translation || '（翻译失败）' }}</p>
        </div>
      </li>
    </ul>
    <p v-else class="s-empty">还没有记录</p>

    <div class="s-acts">
      <button class="s-link" :class="{ 'is-armed': armed }" type="button" @click="$emit('clear')">
        {{ armed ? '确认清空' : '清空' }}
      </button>
      <button class="s-link" type="button" @click="$emit('home')">← 返回首页</button>
    </div>
  </div>
</template>
