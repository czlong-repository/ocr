<script setup>
defineProps({
  items: { type: Array, default: () => [] },
  armed: { type: Boolean, default: false }
})

defineEmits(['select', 'clear'])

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

// 历史条目只预览最常用的几条释义，完整内容点开看
function summary(item) {
  const dictionary = item.dictionary
  if (dictionary && Array.isArray(dictionary.entries) && dictionary.entries.length) {
    const first = dictionary.entries[0]
    const meanings = Array.isArray(first.meanings) ? first.meanings : []
    const shown = meanings.slice(0, 3).join('；')
    return `${first.pos || ''} ${shown}${meanings.length > 3 ? '；…' : ''}`.trim()
  }
  return item.translation || '（翻译失败）'
}

function kindLabel(item) {
  return item.dictionary ? '词' : '句'
}
</script>

<template>
  <aside class="s-roll s-troll">
    <header>
      <span>历史</span>
      <span>{{ items.length }} 条</span>
    </header>

    <ul v-if="items.length">
      <li
        v-for="item in items"
        :key="item.id"
        role="button"
        tabindex="0"
        title="点击查看译文"
        @click="$emit('select', item)"
        @keydown.enter.prevent="$emit('select', item)"
        @keydown.space.prevent="$emit('select', item)"
      >
        <div class="t">
          <span>{{ md(item.at) }} {{ hm(item.at) }}</span>
          <em>{{ kindLabel(item) }}</em>
        </div>
        <div class="o">{{ item.original }}</div>
        <div class="z">{{ summary(item) }}</div>
      </li>
    </ul>
    <p v-else class="s-empty">还没有翻译记录</p>

    <footer>
      <button class="s-link" :class="{ 'is-armed': armed }" type="button" @click="$emit('clear')">
        {{ armed ? '确认清空' : '清空' }}
      </button>
    </footer>
  </aside>
</template>
