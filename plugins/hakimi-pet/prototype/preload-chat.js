'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hakimiChatBridge', {
  sendMessage(text) {
    return ipcRenderer.invoke('chat:send', text);
  },
  hideChat() {
    ipcRenderer.send('chat:hide');
  },
  onRelayStatus(callback) {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('chat:relay-status', handler);
    return () => ipcRenderer.removeListener('chat:relay-status', handler);
  },
  onFocusInput(callback) {
    const handler = () => callback();
    ipcRenderer.on('chat:focus-input', handler);
    return () => ipcRenderer.removeListener('chat:focus-input', handler);
  },
});
