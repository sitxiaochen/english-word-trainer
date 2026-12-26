'use strict';

// 回归护栏：src/main/main.js 里的关键行为无法在纯 Node 下直接加载
// （模块顶层会启动 Electron 生命周期），因此以源码断言的方式锁定这些不变量。
// 这些断言对应验收报告中的 D-09 / D-10 / D-13。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const MAIN_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');

test('D-09：开机自启仅在已打包（app.isPackaged）时才写入系统启动项', () => {
  assert.match(MAIN_SRC, /isPackaged/, 'main.js 必须对 app.isPackaged 做判断');
  const fn = MAIN_SRC.slice(MAIN_SRC.indexOf('function applyAutostart'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /isPackaged/, 'applyAutostart 内部必须包含 isPackaged 守卫');
});

test('D-10：内置词库缺失时应弹窗并立即退出进程，而不是继续建窗抛异常', () => {
  const idx = MAIN_SRC.indexOf('dialogMissingBank');
  assert.ok(idx > -1, 'main.js 应存在 dialogMissingBank 处理');
  const callSite = MAIN_SRC.slice(Math.max(0, idx - 600), idx + 200);
  assert.match(callSite, /app\.quit\(\)|return\s*;|process\.exit/, '词库缺失分支必须退出或中止');
});

test('D-13：冷启动时 focusWord 不得早于页面加载完成而丢失', () => {
  assert.match(MAIN_SRC, /did-finish-load/, 'main.js 必须监听 did-finish-load 以排队 focusWord');
});

test('窗口从托盘恢复时必须调用 show/restore（可进入学习）', () => {
  const fn = MAIN_SRC.slice(MAIN_SRC.indexOf('function showWindow'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /\.show\(\)/, 'showWindow 必须调用 show()');
  assert.match(body, /\.focus\(\)/, 'showWindow 必须调用 focus()');
  assert.match(body, /isMinimized\(\)/, 'showWindow 必须处理最小化窗口');
});
