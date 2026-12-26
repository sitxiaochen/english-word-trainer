'use strict';

// 测试替身：把 `require('electron')` 替换成可控的假实现。
// 目的：在纯 Node 环境（node --test）下加载 src/main 下的模块，
// 用隔离的临时目录作为 userData，避免污染真实用户数据。

const path = require('path');
const os = require('os');
const fs = require('fs');
const Module = require('module');

function installElectronMock(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ewt-test-'));
  const handlers = Object.create(null);

  const noop = () => {};
  const mock = {
    app: {
      getPath: () => dir,
      getName: () => 'english-word-trainer-test',
      getVersion: () => '0.0.0-test',
      isPackaged: false,
      on: noop,
      once: noop,
      whenReady: () => Promise.resolve(),
      quit: noop,
      exit: noop,
      setLoginItemSettings: noop,
      setAppUserModelId: noop,
      requestSingleInstanceLock: () => true
    },
    ipcMain: {
      handle: (channel, fn) => { handlers[channel] = fn; },
      removeHandler: (channel) => { delete handlers[channel]; }
    },
    dialog: {
      showErrorBox: noop,
      showOpenDialog: async () => ({ canceled: true, filePaths: [] })
    },
    BrowserWindow: class BrowserWindow {
      static getAllWindows() { return []; }
    },
    Tray: class Tray {},
    Menu: { buildFromTemplate: () => ({}) },
    Notification: class Notification {
      show() {}
      on() {}
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
      createEmpty: () => ({})
    },
    shell: { openExternal: noop },
    session: { defaultSession: { setPermissionRequestHandler: noop } }
  };

  if (extra) Object.assign(mock, extra);

  const electronPath = require.resolve('electron');
  const m = new Module(electronPath, null);
  m.filename = electronPath;
  m.loaded = true;
  m.exports = mock;
  require.cache[electronPath] = m;

  return { dir, mock, handlers };
}

// 清空隔离的数据目录（模拟"全新安装"）
function resetDataDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

// 读取隔离目录里的某个 JSON 数据文件
function readDataFile(dir, name) {
  const p = path.join(dir, name);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

module.exports = { installElectronMock, resetDataDir, readDataFile };
