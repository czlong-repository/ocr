<script setup>
import markIcon from '../../electron/assets/icon.svg'

defineEmits(['minimize', 'maximize', 'close'])
</script>

<template>
  <header class="s-top">
    <div class="s-brand">
      <img class="s-icon" :src="markIcon" alt="" draggable="false" />
      <b>拾字</b>SHIZI
    </div>

    <div class="s-wctl">
      <button type="button" title="最小化" aria-label="最小化" @click="$emit('minimize')">
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 8.5h8" /></svg>
      </button>
      <button type="button" title="最大化" aria-label="最大化" @click="$emit('maximize')">
        <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.5" y="2.5" width="7" height="7" /></svg>
      </button>
      <button class="x" type="button" title="关闭" aria-label="关闭" @click="$emit('close')">
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" /></svg>
      </button>
    </div>
  </header>
</template>
