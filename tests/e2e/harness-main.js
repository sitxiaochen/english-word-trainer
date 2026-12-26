'use strict';

// E2E 测试宿主：这是一个"包装器"主入口。
//
// 目的：在**真实 Electron 进程**中运行项目的真实 src/main/main.js，
// 同时把「系统通知」这一 OS 边界替换成可观测的替身，
// 以便自动化断言「后台定时/随机推送是否真的发出了通知」。
//
// 包装范围被严格限制在两处：
//   1) Notification.prototype.show —— 记录推送事件（调用原实现）
//   2) app.setLoginItemSettings —— 记录开机自启写入（调用原实现）
// 其余全部是生产代码原样运行。

const fs = require('fs');
const path = require('path');
const electron = require('electron');
const { app, Notification, BrowserWindow } = electron;

const LOG_FILE = process.env.EWT_E2E_LOG || '';
const AUTOSTART_FILE = process.env.EWT_E2E_AUTOSTART || '';

function logEvent(obj) {
  if (!LOG_FILE) return;
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(Object.assign({ t: Date.now() }, obj)) + '\n', 'utf8');
  } catch (e) { /* ignore */ }
}

// ---- 替身 1：系统通知 ----
if (Notification && Notification.prototype) {
  const realShow = Notification.prototype.show;
  Notification.prototype.show = function () {
    logEvent({
      type: 'notification',
      title: this.title,
      body: this.body,
      silent: this.silent
    });
    return realShow.call(this);
  };
}

// ---- 替身 2：开机自启注册表写入 ----
const realSetLoginItem = app.setLoginItemSettings.bind(app);
app.setLoginItemSettings = function (opts) {
  if (AUTOSTART_FILE) {
    try {
      fs.appendFileSync(AUTOSTART_FILE, JSON.stringify(opts) + '\n', 'utf8');
    } catch (e) { /* ignore */ }
  }
  return realSetLoginItem(opts);
};

// ---- 测试控制面（暴露给 CDP，便于从测试驱动侧操作真实主进程）----
global.__EWT_TEST__ = {
  logEvent,
  // 模拟托盘菜单「打开学习」：showWindow() 的核心效果
  showWindow(focusWord) {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w) return { ok: false, reason: 'no window' };
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    if (focusWord) w.webContents.send('app:focusWord', focusWord);
    return { ok: true };
  },
  // 模拟托盘菜单「立即推送一个单词」
  pushNow(focusWord) {
    const w = BrowserWindow.getAllWindows()[0];
    if (focusWord && w) w.webContents.send('app:focusWord', focusWord);
    return { ok: true };
  },
  windowState() {
    return BrowserWindow.getAllWindows().map((w) => ({
      visible: w.isVisible(),
      minimized: w.isMinimized(),
      focused: w.isFocused(),
      title: w.getTitle(),
      destroyed: w.isDestroyed()
    }));
  },
  hideWindow() {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) w.hide();
    return { ok: !!w };
  },
  isPackaged: () => app.isPackaged
};

// ---- 命令文件通道 ----
// E2E 驱动无法通过主进程 CDP 直接拿到 require（Electron 主进程 inspector
// 上下文不暴露 require），因此用「文件命令」通道把测试意图送进主进程：
// 驱动写入 JSON 行命令，主进程轮询执行。这样被测对象仍是**生产代码原样运行**。
const CMD_FILE = process.env.EWT_E2E_CMD || '';
let cmdOffset = 0;

function pumpCommands() {
  if (!CMD_FILE) return;
  try {
    if (!fs.existsSync(CMD_FILE)) return;
    const content = fs.readFileSync(CMD_FILE, 'utf8');
    if (content.length <= cmdOffset) return;
    // 只消费到最后一个完整换行，避免读到写入中途的半行 JSON
    const lastNl = content.lastIndexOf('\n');
    if (lastNl < 0) return;
    const chunk = content.slice(cmdOffset, lastNl + 1);
    cmdOffset = lastNl + 1;
    for (const line of chunk.split('\n')) {
      if (!line.trim()) continue;
      let cmd;
      try { cmd = JSON.parse(line); } catch { continue; }
      try {
        handleCommand(cmd);
      } catch (e) {
        logEvent({ type: 'cmd_error', cmd: cmd.cmd, message: String(e && e.message) });
      }
    }
  } catch (e) { /* ignore */ }
}

function handleCommand(cmd) {
  switch (cmd.cmd) {
    case 'focusWord': {
      // 模拟「用户点击系统通知」：主进程把焦点词发给渲染层
      const w = BrowserWindow.getAllWindows()[0];
      if (!w) { logEvent({ type: 'cmd_result', cmd: 'focusWord', ok: false }); return; }
      w.webContents.send('app:focusWord', cmd.word);
      logEvent({ type: 'cmd_result', cmd: 'focusWord', ok: true, word: cmd.word });
      break;
    }
    case 'showWindow': {
      const w = BrowserWindow.getAllWindows()[0];
      if (!w) { logEvent({ type: 'cmd_result', cmd: 'showWindow', ok: false }); return; }
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
      logEvent({ type: 'cmd_result', cmd: 'showWindow', ok: true });
      break;
    }
    case 'hideWindow': {
      const w = BrowserWindow.getAllWindows()[0];
      if (w) w.hide();
      logEvent({ type: 'cmd_result', cmd: 'hideWindow', ok: !!w });
      break;
    }
    case 'windowState': {
      logEvent({
        type: 'cmd_result',
        cmd: 'windowState',
        ok: true,
        state: BrowserWindow.getAllWindows().map((w) => ({
          visible: w.isVisible(),
          minimized: w.isMinimized(),
          focused: w.isFocused(),
          title: w.getTitle(),
          destroyed: w.isDestroyed()
        }))
      });
      break;
    }
    case 'setSettings': {
      // 直接走生产代码的 storage.saveSettings
      const st = require(path.join(__dirname, '..', '..', 'src', 'main', 'storage'));
      const s = st.saveSettings(cmd.patch || {});
      logEvent({ type: 'cmd_result', cmd: 'setSettings', ok: true, settings: s });
      break;
    }
    case 'resetProgress': {
      // 清空学习进度，模拟"全新的一天 / 用户从未作答"
      const st = require(path.join(__dirname, '..', '..', 'src', 'main', 'storage'));
      st.saveProgress({
        unlockLevel: null,
        words: {},
        stats: { streak: 0, lastStudyDate: null, dailyDate: null, dailyIntroduced: 0, dailyReviewed: 0 }
      });
      logEvent({ type: 'cmd_result', cmd: 'resetProgress', ok: true });
      break;
    }
    case 'pushNow': {
      // 模拟托盘菜单「立即推送一个单词」：走生产代码的 pushNow 路径
      const wb = require(path.join(__dirname, '..', '..', 'src', 'main', 'wordbank'));
      const st = require(path.join(__dirname, '..', '..', 'src', 'main', 'storage'));
      const settings = st.getSettings();
      if (settings.muted) { logEvent({ type: 'cmd_result', cmd: 'pushNow', ok: false, reason: 'muted' }); break; }
      const picked = wb.pickPushWord();
      logEvent({
        type: 'cmd_result',
        cmd: 'pushNow',
        ok: !!picked,
        kind: picked ? picked.kind : null,
        word: picked ? picked.word.word : null
      });
      break;
    }
    default:
      logEvent({ type: 'cmd_result', cmd: cmd.cmd, ok: false, reason: 'unknown command' });
  }
}

setInterval(pumpCommands, 150);

// ---- 跨"冷启动"保留应用数据 ----
// storage.js 用 app.getPath('userData')/data 存放 settings/progress。
// 冷启动场景要求第二次启动能读到第一次的学习进度。
//
// 这里**不**改 app.getPath('userData')：Electron 的单实例锁
// (requestSingleInstanceLock) 正是以 userData 路径为准的，
// 两个进程共用同一路径时第二个会立刻退出，冷启动就测不到新进程。
// 改为由驱动在重启前把上一轮 profile 里的 data 目录拷贝到新 profile。
//
// 该替换发生在 require 生产主入口**之前**，被测的仍是生产代码原样运行。
const APPDATA_DIR = process.env.EWT_E2E_APPDATA || '';
if (APPDATA_DIR) {
  try {
    fs.mkdirSync(APPDATA_DIR, { recursive: true });
  } catch (e) { /* ignore */ }
}

// 加载生产主入口（真实应用逻辑原样运行）
require(path.join(__dirname, '..', '..', 'src', 'main', 'main.js'));

