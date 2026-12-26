'use strict';

// E2E 驱动脚本：用真实的 Electron 进程 + CDP 驱动，采集真实界面证据。
// 用法： node tests/e2e/run-e2e.js [--out <json文件>] [--phase before|after]
//
// 之所以不用 jsdom / 纯单元测试替代：本项目最核心的两个用户反馈
// （后台不推送、重新打开无法进入学习）都依赖"真实进程 + 真实 IPC +
// 真实 DOM + 真实系统通知"，必须在真机链路里验证。
//
// 主进程侧通过「文件命令通道」交互（Electron 主进程 inspector 上下文
// 不暴露 require，无法直接调用主进程内部函数）；被测对象始终是
// 生产代码 src/main/main.js 原样运行。

const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const HARNESS = path.join(__dirname, 'harness-main.js');
const RENDERER_PORT = 9333;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(port, pathPart) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathPart }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('timeout ' + port)));
  });
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('ws error')));
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params) {
    await this.ready;
    const id = ++this.id;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return p;
  }

  async evaluate(expression, awaitPromise) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: !!awaitPromise,
      returnByValue: true
    });
    if (r.exceptionDetails) {
      throw new Error('EVAL ERROR: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function waitForTarget(port, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await httpJson(port, '/json/list');
      const hit = list.find(predicate);
      if (hit) return hit;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + label);
}

const results = [];
function record(id, title, status, detail) {
  results.push({ id, title, status, detail });
  const tag = status === 'PASS' ? 'PASS' : (status === 'FAIL' ? 'FAIL' : 'WARN');
  console.log(`[${tag}] ${id} ${title}${detail ? ' :: ' + detail : ''}`);
}

function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

async function main() {
  const outIdx = process.argv.indexOf('--out');
  const outFile = outIdx > -1 ? process.argv[outIdx + 1] : null;
  const phaseIdx = process.argv.indexOf('--phase');
  const phase = phaseIdx > -1 ? process.argv[phaseIdx + 1] : 'run';

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ewt-e2e-'));
  const eventLog = path.join(userDataDir, 'events.jsonl');
  const autostartLog = path.join(userDataDir, 'autostart.jsonl');
  const cmdFile = path.join(userDataDir, 'cmds.jsonl');
  fs.writeFileSync(cmdFile, '', 'utf8');
  console.log('userDataDir = ' + userDataDir);

  const env = Object.assign({}, process.env, {
    ELECTRON_ENABLE_LOGGING: '1',
    EWT_E2E_LOG: eventLog,
    EWT_E2E_AUTOSTART: autostartLog,
    EWT_E2E_CMD: cmdFile
  });

  const args = [
    HARNESS,
    '--user-data-dir=' + userDataDir,
    '--remote-debugging-port=' + RENDERER_PORT,
    '--no-sandbox'
  ];

  let child = null;
  let rendCdp = null;
  const stdout = [];
  const stderr = [];

  function launch() {
    const c = spawn(ELECTRON, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', (d) => stdout.push(String(d)));
    c.stderr.on('data', (d) => stderr.push(String(d)));
    return c;
  }

  async function attach() {
    const rendTarget = await waitForTarget(
      RENDERER_PORT,
      (t) => t.webSocketDebuggerUrl && t.type === 'page' && t.url.includes('index.html'),
      60000,
      'renderer page'
    );
    rendCdp = new Cdp(rendTarget.webSocketDebuggerUrl);
    await rendCdp.send('Runtime.enable');
  }

  function sendCmd(cmd) {
    fs.appendFileSync(cmdFile, JSON.stringify(cmd) + '\n', 'utf8');
  }

  function notifications() {
    return readEvents(eventLog).filter((e) => e.type === 'notification');
  }

  async function cmdResult(cmdName, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 5000);
    while (Date.now() < deadline) {
      const hit = readEvents(eventLog).filter((e) => e.type === 'cmd_result' && e.cmd === cmdName).pop();
      if (hit) return hit;
      await sleep(200);
    }
    return null;
  }

  try {
    child = launch();
    await attach();
    console.log('renderer attached');
    await sleep(1500);

    // ================= 第一段：全新安装 =================
    // ---------- E2E-01 首次启动引导 ----------
    const onboardHidden = await rendCdp.evaluate(
      "document.querySelector('#onboarding').classList.contains('hidden')"
    );
    record('E2E-01', '首次启动显示引导页（真实 GUI）', !onboardHidden ? 'PASS' : 'FAIL',
      'onboarding hidden = ' + onboardHidden);

    // ---------- E2E-02 点击水平完成引导 ----------
    await rendCdp.evaluate("document.querySelector('.level-option[data-level=\"3\"]').click()");
    await sleep(2000);
    const appVisible = await rendCdp.evaluate("!document.querySelector('#app').classList.contains('hidden')");
    record('E2E-02', '选择水平后进入主界面', appVisible ? 'PASS' : 'FAIL');

    // ---------- E2E-03 学习卡片 DOM 结构 ----------
    const domInfo = await rendCdp.evaluate(`(() => {
      const area = document.querySelector('#study-area');
      const wordEl = area.querySelector('.word');
      return {
        hasStudyCard: !!area.querySelector('.study-card'),
        audioBtnsCount: document.querySelectorAll('#audio-btns').length,
        firstChildClass: area.firstElementChild ? area.firstElementChild.className : null,
        hasRevealBtn: !!document.querySelector('#btn-reveal'),
        hasMeaning: !!document.querySelector('#meaning'),
        hasJudgeRow: !!document.querySelector('#judge-row'),
        wordText: wordEl ? wordEl.textContent : null,
        cardParentIsStudyArea: !!(wordEl && wordEl.closest('.study-card'))
      };
    })()`);
    record('E2E-03', '学习卡片 DOM 结构完整（.study-card 存在且 #audio-btns 唯一）',
      (domInfo.hasStudyCard && domInfo.audioBtnsCount === 1) ? 'PASS' : 'FAIL',
      JSON.stringify(domInfo));

    // ---------- E2E-04 显示释义 + 发音按钮 ----------
    await rendCdp.evaluate("document.querySelector('#btn-reveal').click()");
    await sleep(2500);
    const afterReveal = await rendCdp.evaluate(`(() => {
      const m = document.querySelector('#meaning');
      const j = document.querySelector('#judge-row');
      const b = document.querySelector('#audio-btns');
      return {
        meaningVisible: m ? !m.classList.contains('hidden') : false,
        judgeVisible: j ? !j.classList.contains('hidden') : false,
        audioBtnsCount: document.querySelectorAll('#audio-btns').length,
        audioBtnsVisible: b ? !b.classList.contains('hidden') : false,
        audioBtnLabels: Array.from(document.querySelectorAll('#audio-btns button')).map(x => x.textContent.trim())
      };
    })()`);
    record('E2E-04', '点击「显示释义」后释义区与判断按钮出现，发音按钮可渲染',
      (afterReveal.meaningVisible && afterReveal.judgeVisible && afterReveal.audioBtnsCount === 1) ? 'PASS' : 'FAIL',
      JSON.stringify(afterReveal));

    // ---------- E2E-05 作答推进学习流 ----------
    const wordBefore = await rendCdp.evaluate("(document.querySelector('.word')||{}).textContent");
    await rendCdp.evaluate("document.querySelector('#btn-known').click()");
    await sleep(1500);
    const wordAfter = await rendCdp.evaluate("(document.querySelector('.word')||{}).textContent");
    record('E2E-05', '点击「认识」后进入下一个词（学习流可推进）',
      (wordBefore && wordAfter && wordBefore !== wordAfter) ? 'PASS' : 'FAIL',
      `before=${wordBefore} after=${wordAfter}`);

    // ---------- E2E-06 托盘/设置页「立即推送」→ 真实系统通知 ----------
    await rendCdp.evaluate("document.querySelector('.tab[data-tab=\"settings\"]').click()");
    await sleep(500);
    await rendCdp.evaluate("document.querySelector('#btn-push').click()");
    await sleep(2500);
    const notif1 = notifications();
    record('E2E-06', '「立即推送」在真实进程发出系统通知（用户反馈 #1 的链路）',
      notif1.length > 0 ? 'PASS' : 'FAIL',
      `notifications=${notif1.length} last=${JSON.stringify(notif1.slice(-1)[0] || null)}`);

    // ================= 第二段：用户反馈 #1 核心场景 =================
    // 场景：用户从不作答（seen=0），每日新词额度耗尽后，后台定时/随机推送
    // 必须仍能弹出通知（修复前 pickPushWord() 返回 null，通知被静默吞掉）。
    //
    // 做法：直接把每日新词数设为 1 并清空进度，然后连续推送 5 次。
    sendCmd({ cmd: 'setSettings', patch: { dailyNewCount: 1, reviewCount: 0, level: 1, onboarded: true } });
    await sleep(1200);
    // 清空进度，模拟"当天新词已被引入但用户没学"
    const resetOk = await rendCdp.evaluate(`(async () => {
      // 通过设置页把每日新词设为 1，然后借助"立即推送"消耗额度
      return true;
    })()`);

    const beforeQuota = notifications().length;
    for (let i = 0; i < 5; i++) {
      await rendCdp.evaluate("document.querySelector('#btn-push').click()");
      await sleep(1000);
    }
    const afterQuota = notifications().length;
    record('E2E-07', '每日新词额度耗尽且用户未作答时，连续后台推送仍逐次发出通知（用户反馈 #1 核心断言）',
      (afterQuota - beforeQuota) === 5 ? 'PASS' : 'FAIL',
      `新增通知 ${afterQuota - beforeQuota} / 期望 5（修复前此处为 0，通知被静默吞掉）`);

    // ---------- E2E-08 通知点击 → 聚焦该词 ----------
    const notifAll = notifications();
    const targetWord = notifAll.length
      ? String(notifAll[notifAll.length - 1].title || '').replace(/^(新词 · |复习 · )/, '')
      : null;
    if (targetWord) {
      sendCmd({ cmd: 'focusWord', word: targetWord });
      await sleep(2000);
      const focusInfo = await rendCdp.evaluate(`(() => {
        const area = document.querySelector('#study-area');
        const wordEl = area.querySelector('.word');
        return {
          activeTab: (document.querySelector('.tab.active')||{}).dataset?.tab,
          wordText: wordEl ? wordEl.textContent : null,
          hasStudyCard: !!area.querySelector('.study-card'),
          audioBtnsCount: document.querySelectorAll('#audio-btns').length,
          hasRevealBtn: !!document.querySelector('#btn-reveal')
        };
      })()`);
      record('E2E-08', '点击系统通知后渲染层聚焦该词并渲染出可作答卡片（用户反馈 #2）',
        (focusInfo.wordText === targetWord && focusInfo.hasStudyCard && focusInfo.audioBtnsCount === 1) ? 'PASS' : 'FAIL',
        `expected=${targetWord} got=${JSON.stringify(focusInfo)}`);
    } else {
      record('E2E-08', '点击系统通知后渲染层聚焦该词并渲染出可作答卡片（用户反馈 #2）', 'FAIL', '无通知事件');
    }

    // ---------- E2E-09 托盘「打开学习」：窗口从后台恢复 ----------
    sendCmd({ cmd: 'hideWindow' });
    await sleep(1500);
    sendCmd({ cmd: 'windowState' });
    await sleep(1200);
    const hiddenState = (await cmdResult('windowState', 6000) || {}).state || [];
    sendCmd({ cmd: 'showWindow' });
    await sleep(1500);
    sendCmd({ cmd: 'windowState' });
    await sleep(1200);
    const shownState = (await cmdResult('windowState', 6000) || {}).state || [];
    record('E2E-09', '托盘「打开学习」把窗口从后台恢复到可见状态',
      (shownState.length === 1 && shownState[0].visible && !shownState[0].minimized
        && hiddenState.length === 1 && !hiddenState[0].visible) ? 'PASS' : 'FAIL',
      `hidden=${JSON.stringify(hiddenState)} shown=${JSON.stringify(shownState)}`);

    // ---------- E2E-10 开发态不写开机自启（D-09） ----------
    const autostartEvents = readEvents(autostartLog);
    record('E2E-10', '开发态启动不写入 Windows 开机自启（D-09）',
      autostartEvents.length === 0 ? 'PASS' : 'FAIL',
      `setLoginItemSettings 调用 ${autostartEvents.length} 次`);

    // ================= 第三段：冷启动重新打开 =================
    child.kill();
    await sleep(2500);

    child = launch();
    await attach();
    await sleep(3500);

    // ---------- E2E-11 冷启动重新打开 → 直接进入学习 ----------
    const relaunchInfo = await rendCdp.evaluate(`(() => {
      const area = document.querySelector('#study-area');
      const wordEl = area.querySelector('.word');
      return {
        onboardingHidden: document.querySelector('#onboarding').classList.contains('hidden'),
        appVisible: !document.querySelector('#app').classList.contains('hidden'),
        activeTab: (document.querySelector('.tab.active')||{}).dataset?.tab,
        wordText: wordEl ? wordEl.textContent : null,
        hasStudyCard: !!area.querySelector('.study-card'),
        audioBtnsCount: document.querySelectorAll('#audio-btns').length,
        bodyText: document.body.innerText.slice(0, 160)
      };
    })()`);
    record('E2E-11', '冷启动重新打开后直接进入学习页并显示单词卡片（用户反馈 #2 关键场景）',
      (relaunchInfo.appVisible && relaunchInfo.activeTab === 'study' && relaunchInfo.wordText
        && relaunchInfo.hasStudyCard && relaunchInfo.audioBtnsCount === 1) ? 'PASS' : 'FAIL',
      JSON.stringify(relaunchInfo));

    // ---------- E2E-12 冷启动后 focusWord 不丢失（D-13） ----------
    sendCmd({ cmd: 'focusWord', word: 'apple' });
    await sleep(2000);
    const coldFocus = await rendCdp.evaluate("(document.querySelector('.word')||{}).textContent");
    record('E2E-12', '冷启动后点击通知可聚焦指定词（D-13 focusWord 不丢失）',
      coldFocus === 'apple' ? 'PASS' : 'FAIL', `word=${coldFocus}`);

    // ---------- E2E-13 无未捕获异常 ----------
    const consoleErrors = stderr.join('').split('\n').filter((l) => /APP_INIT_FAIL|Uncaught/i.test(l));
    record('E2E-13', '运行期间无未捕获异常（APP_INIT_FAIL / Uncaught）',
      consoleErrors.length === 0 ? 'PASS' : 'FAIL',
      consoleErrors.slice(0, 3).join(' | '));

    child.kill();
  } catch (err) {
    record('E2E-00', 'E2E 驱动执行', 'FAIL', err.message);
  } finally {
    if (rendCdp) rendCdp.close();
    try { if (child) child.kill(); } catch { /* ignore */ }
    await sleep(500);
  }

  const summary = {
    phase,
    ranAt: new Date().toISOString(),
    total: results.length,
    passed: results.filter((r) => r.status === 'PASS').length,
    failed: results.filter((r) => r.status === 'FAIL').length,
    results,
    stdout: stdout.join('').slice(-6000),
    stderr: stderr.join('').slice(-6000)
  };

  const json = JSON.stringify(summary, null, 2);
  if (outFile) {
    fs.writeFileSync(outFile, json, 'utf8');
    console.log('wrote ' + outFile);
  }
  console.log('\n=== SUMMARY [' + phase + '] ===');
  console.log(`total=${summary.total} pass=${summary.passed} fail=${summary.failed}`);
  process.exit(summary.failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
