<script setup>
import { computed } from 'vue'

const props = defineProps({
  record: { type: Object, required: true },
  fromHistory: { type: Boolean, default: false }
})

defineEmits(['recapture', 'copy', 'settings', 'home', 'back'])

// 纯目标语言内容不会被翻译，两栏内容会完全一致，给出说明免得看起来像没生效
const sameAsOriginal = computed(() => {
  const translation = String(props.record.translation || '').trim()
  return Boolean(translation) && translation === String(props.record.original || '').trim()
})
</script>

<template>
  <div class="s-result">
    <div class="s-res">
      <section class="s-col">
        <h4 class="s-h">
          <span>原文</span><i class="s-dot"></i><span class="s-n">{{ (record.original || '').length }} 字</span>
          <button
            class="s-link"
            type="button"
            @click="$emit('copy', { text: record.original, label: '原文已复制' })"
          >
            复制
          </button>
        </h4>
        <div class="s-text">
          <p>{{ record.original }}</p>
        </div>
      </section>

      <section class="s-col">
        <h4 class="s-h">
          <span>译文</span><i class="s-dot"></i>
          <span class="s-n">{{ record.translation ? `${record.translation.length} 字` : '未生成' }}</span>
          <button
            v-if="record.translation"
            class="s-link"
            type="button"
            @click="$emit('copy', { text: record.translation, label: '译文已复制' })"
          >
            复制
          </button>
        </h4>
        <div class="s-text">
          <template v-if="record.translation">
            <p>{{ record.translation }}</p>
            <p v-if="sameAsOriginal" class="s-note">译文与原文一致：原文已经是目标语言。</p>
          </template>
          <template v-else>
            <p class="s-fail">× 翻译失败　{{ record.translationError || '这次没能生成译文，原文已保留。' }}</p>
            <p>
              <button class="s-link" type="button" @click="$emit('settings')">去设置检查</button>
            </p>
          </template>
        </div>
      </section>
    </div>

    <div class="s-bar">
      <button class="s-btn" type="button" @click="$emit('recapture')">再截一张</button>
      <button class="s-link" type="button" @click="$emit('settings')">设置</button>
      <span class="s-bar-r">
        <button v-if="fromHistory" class="s-link" type="button" @click="$emit('back')">
          ← 返回历史
        </button>
        <button class="s-link" type="button" @click="$emit('home')">← 返回首页</button>
      </span>
    </div>
  </div>
</template>
