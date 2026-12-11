'use strict';

const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const storage = require('./storage');
const wordbank = require('./wordbank');
const scheduler = require('./scheduler');
const ipc = require('./ipc');

const APP_ID = 'com.englishtrainer.app';

let mainWindow = null;
let tray = null;
let isQuitting = false;

const ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon.png');
const TRAY_PATH = path.join(__dirname, '..', '..', 'assets', 'tray.png');

function assetImage(p) {
  if (fs.existsSync(p)) {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) return img;
  }
  return null;
}

function showWindow(focusWord) {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (focusWord) {
    mainWindow.webContents.send('app:focusWord', focusWord);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 920,
    height: 680,
    minWidth: 720,
    minHeight: 540,
    title: '英语单词学习',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

function showNotification(word, kind) {
  if (!word) return;
  const lines = [];
  if (word.phonetic) lines.push(word.phonetic + (word.pos ? '  ' + word.pos : ''));
  if (word.meaningCn) lines.push(word.meaningCn);
  const example = word.examples && word.examples[0];
  if (example) lines.push(example.en);

  const n = new Notification({
    title: (kind === 'new' ? '新词 · ' : '复习 · ') + word.word,
    body: lines.join('\n'),
    icon: ICON_PATH,
    silent: false
  });
  n.on('click', () => showWindow(word.word));
  n.show();
}

function pushNow() {
  const settings = storage.getSettings();
  if (settings.muted) return;
  const picked = wordbank.pickPushWord();
  if (picked) showNotification(picked.word, picked.kind);
}

function applyAutostart(enabled) {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, path: process.execPath });
  } catch (err) {
    // 忽略开机自启设置失败
  }
}

function onSettingsChanged(settings) {
  scheduler.applySchedule(settings);
  applyAutostart(settings.autostart);
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const settings = storage.getSettings();
  const menu = Menu.buildFromTemplate([
    { label: '打开学习', click: () => showWindow() },
    { label: '立即推送一个单词', click: () => pushNow() },
    {
      label: settings.muted ? '恢复通知推送' : '暂停通知推送',
      click: () => {
        storage.saveSettings({ muted: !settings.muted });
        onSettingsChanged(storage.getSettings());
      }
    },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() }
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip('英语单词学习');
}

function createTray() {
  const img = assetImage(TRAY_PATH) || assetImage(ICON_PATH);
  tray = new Tray(img || nativeImage.createEmpty());
  rebuildTrayMenu();
  tray.on('double-click', () => showWindow());
  tray.on('click', () => showWindow());
}

function quitApp() {
  isQuitting = true;
  scheduler.shutdown();
  app.quit();
}

// 单实例：二次启动聚焦已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(() => {
    app.setAppUserModelId(APP_ID);

    // 确保词库数据存在（未构建时给出可读错误）
    const metaPath = path.join(__dirname, '..', '..', 'resources', 'words', 'meta.json');
    if (!fs.existsSync(metaPath)) {
      dialogMissingBank();
    }

    createWindow();
    createTray();

    scheduler.setPushHandler(() => pushNow());
    const settings = storage.getSettings();
    scheduler.applySchedule(settings);
    applyAutostart(settings.autostart);

    ipc.register({
      getWindow: () => mainWindow,
      pushNow,
      onSettingsChanged,
      quit: quitApp
    });

    // 首次启动若未引导，打开窗口让用户选择水平
    if (!settings.onboarded) {
      showWindow();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });
}

function dialogMissingBank() {
  const { dialog } = require('electron');
  dialog.showErrorBox(
    '词库缺失',
    '未找到内置词库（resources/words/meta.json）。\n请先运行 npm run build:words 生成词库，再启动应用。'
  );
}
