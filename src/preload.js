'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('app:getState'),
  saveSettings: (patch) => ipcRenderer.invoke('app:saveSettings', patch),
  onboard: (level) => ipcRenderer.invoke('app:onboard', level),
  getSession: () => ipcRenderer.invoke('app:getSession'),
  markWord: (word, known) => ipcRenderer.invoke('app:markWord', word, known),
  getWordDetail: (word) => ipcRenderer.invoke('app:getWordDetail', word),
  pushNow: () => ipcRenderer.invoke('app:pushNow'),
  importWords: () => ipcRenderer.invoke('app:importWords'),
  quit: () => ipcRenderer.invoke('app:quit'),
  onFocusWord: (cb) => ipcRenderer.on('app:focusWord', (event, word) => cb(word))
});
