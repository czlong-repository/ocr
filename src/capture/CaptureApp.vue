<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'

const image = ref('')
const startPoint = ref(null)
const selection = ref(null)
const dragging = ref(false)

const selStyle = computed(() => {
  const area = selection.value
  if (!area) return {}
  return {
    left: `${area.x}px`,
    top: `${area.y}px`,
    width: `${area.width}px`,
    height: `${area.height}px`
  }
})

// 框选贴着屏幕上沿时，尺寸标签改挂到框的下方，免得被裁掉
const sizeBelow = computed(() => Boolean(selection.value) && selection.value.y < 34)

function onDown(event) {
  if (event.button !== 0) return
  startPoint.value = { x: event.clientX, y: event.clientY }
  selection.value = { x: event.clientX, y: event.clientY, width: 0, height: 0 }
  dragging.value = true
}

function onMove(event) {
  if (!dragging.value || !startPoint.value) return
  const origin = startPoint.value
  selection.value = {
    x: Math.min(origin.x, event.clientX),
    y: Math.min(origin.y, event.clientY),
    width: Math.abs(event.clientX - origin.x),
    height: Math.abs(event.clientY - origin.y)
  }
}

function onUp() {
  if (!dragging.value) return
  dragging.value = false

  const area = selection.value
  if (!area || area.width < 12 || area.height < 12) {
    selection.value = null
    return
  }

  if (window.shizi) {
    window.shizi.confirmCapture({
      x: area.x,
      y: area.y,
      width: area.width,
      height: area.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    })
  }
}

function onKey(event) {
  if (event.key === 'Escape' && window.shizi) {
    window.shizi.cancelCapture()
  }
}

let offInit = null

onMounted(() => {
  window.addEventListener('keydown', onKey)
  if (window.shizi) {
    offInit = window.shizi.onCaptureInit((payload) => {
      image.value = payload.dataUrl
      // 复用同一个遮罩窗口时，清掉上一次的框选状态
      selection.value = null
      dragging.value = false
      startPoint.value = null
    })
    window.shizi.captureReady()
  }
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKey)
  if (offInit) offInit()
})
</script>

<template>
  <div class="shot" @mousedown.prevent="onDown" @mousemove="onMove" @mouseup="onUp">
    <img v-if="image" class="shot__img" :src="image" alt="" draggable="false" />

    <div v-if="selection" class="shot__sel" :style="selStyle">
      <span class="shot__size" :class="{ 'is-below': sizeBelow }">
        {{ Math.round(selection.width) }} × {{ Math.round(selection.height) }}
      </span>
    </div>

    <p v-else class="shot__hint">拖拽框选文字 · Esc 取消</p>
  </div>
</template>

<style scoped>
.shot {
  position: fixed;
  inset: 0;
  overflow: hidden;
}

.shot__img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  display: block;
  pointer-events: none;
}

.shot__sel {
  position: absolute;
  outline: 1px solid #fff;
  box-shadow: 0 0 0 9999px rgba(24, 22, 18, 0.62);
  pointer-events: none;
}

.shot__sel::before,
.shot__sel::after {
  content: '';
  position: absolute;
  width: 12px;
  height: 12px;
  border: 2px solid #fff;
}

.shot__sel::before {
  left: -2px;
  top: -2px;
  border-right: 0;
  border-bottom: 0;
}

.shot__sel::after {
  right: -2px;
  bottom: -2px;
  border-left: 0;
  border-top: 0;
}

.shot__size {
  position: absolute;
  left: 0;
  top: -27px;
  padding: 5px 7px;
  background: #f4f1e9;
  color: #252422;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}

.shot__size.is-below {
  top: auto;
  bottom: -27px;
}

.shot__hint {
  position: fixed;
  left: 50%;
  bottom: 66px;
  transform: translateX(-50%);
  margin: 0;
  padding: 7px 14px;
  background: #171614;
  color: #f4f1e9;
  font-size: 12px;
  letter-spacing: 0.1em;
  white-space: nowrap;
}
</style>
