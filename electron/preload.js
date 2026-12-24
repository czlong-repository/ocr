'use strict'

const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('shizi', {
  platform: process.platform,
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('win:toggle-maximize'),
  closeWindow: () => ipcRenderer.send('win:close'),
  hideToTray: () => ipcRenderer.send('win:hide-to-tray'),
  startCapture: () => ipcRenderer.send('capture:start'),
  getState: () => ipcRenderer.invoke('app:get-state'),
  saveSettings: (payload) => ipcRenderer.invoke('settings:save', payload),
  translatePlain: (payload) => ipcRenderer.invoke('text:translate', payload),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  clearTextHistory: () => ipcRenderer.invoke('text-history:clear'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  onOcr: (handler) => subscribe('ocr:event', handler),
  onHistory: (handler) => subscribe('history:changed', handler),
  onTextHistory: (handler) => subscribe('text-history:changed', handler),
  onOpenTranslate: (handler) => subscribe('app:open-translate', handler),
  onCaptureInit: (handler) => subscribe('capture:init', handler),
  captureReady: () => ipcRenderer.send('capture:ready'),
  confirmCapture: (rect) => ipcRenderer.send('capture:confirm', rect),
  cancelCapture: () => ipcRenderer.send('capture:cancel')
})
