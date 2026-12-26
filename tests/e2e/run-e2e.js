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

  // 本次运行的临时根目录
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

  let child = null;
  let rendCdp = null;
  const stdout = [];
  const stderr = [];

  // 每次冷启动用不同的调试端口：若沿用同一端口，旧进程未完全退出时
  // attach() 可能连上**上一轮的旧渲染页**，导致"冷启动"断言失真。
  let debugPort = RENDERER_PORT;
  // 每次启动用不同的 profile 目录：应用有单实例锁（requestSingleInstanceLock），
  // 同一 profile 下第二个进程会立刻退出，冷启动场景就测不到新进程了。
  let profileDir = path.join(userDataDir, 'profile-1');
  fs.mkdirSync(profileDir, { recursive: true });

  function launch() {
    const c = spawn(ELECTRON, [
      HARNESS,
      '--user-data-dir=' + profileDir,
      '--remote-debugging-port=' + debugPort,
      '--no-sandbox'
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', (d) => stdout.push(String(d)));
    c.stderr.on('data', (d) => stderr.push(String(d)));
    return c;
  }

  // 彻底结束进程树：Electron 会派生子进程，单纯 kill 父进程可能留下
  // 渲染进程继续持有调试端口。
  //
  // 顺序很重要：**先 taskkill 整棵进程树，再** 等 exit 事件。
  // 反过来做的话，父进程已退出后 PID 可能被系统回收给下一个进程，
  // 随后的 taskkill /PID 会误杀刚启动的新实例（实测表现为新进程 SIGKILL）。
  async function killApp() {
    if (!child) return;
    const target = child;
    const pid = target.pid;
    try {
      await new Promise((resolve) => {
        require('child_process').exec(
          `taskkill /PID ${pid} /T /F`,
          { timeout: 8000 },
          () => resolve()
        );
      });
    } catch { /* ignore */ }
    try {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        target.on('exit', () => { clearTimeout(timer); resolve(); });
        try { target.kill('SIGKILL'); } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
    child = null;
    // 等端口彻底释放
    await sleep(1500);
  }

  async function attach() {
    const rendTarget = await waitForTarget(
      debugPort,
      (t) => t.webSocketDebuggerUrl && t.type === 'page' && t.url.includes('index.html'),
      60000,
      'renderer page (port ' + debugPort + ')'
    );
    rendCdp = new Cdp(rendTarget.webSocketDebuggerUrl);
    await rendCdp.send('Runtime.enable');
    // 记录 target id，便于后续确认连的是新进程
    const info = await rendCdp.evaluate('window.location.href');
    console.log('attached to renderer at port ' + debugPort + ' : ' + info);
  }

  function sendCmd(cmd) {
    fs.appendFileSync(cmdFile, JSON.stringify(cmd) + '\n', 'utf8');
  }

  function notifications() {
    return readEvents(eventLog).filter((e) => e.type === 'notification');
  }

  // 读取**新到达**的命令结果：记录已消费到的位置，避免拿到上一轮的旧结果
  let cmdResultOffset = 0;
  async function cmdResult(cmdName, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 5000);
    while (Date.now() < deadline) {
      const all = readEvents(eventLog);
      if (all.length > cmdResultOffset) {
        const fresh = all.slice(cmdResultOffset);
        cmdResultOffset = all.length;
        const hit = fresh.filter((e) => e.type === 'cmd_result' && e.cmd === cmdName).pop();
        if (hit) return hit;
      }
      await sleep(150);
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
    // 场景：用户**从不作答**（seen=0），每日新词额度耗尽后，后台定时/随机推送
    // 必须仍能弹出通知（修复前 pickPushWord() 返回 null，通知被静默吞掉）。
    //
    // 关键：必须先清空进度，否则前面 E2E-05 答过一个词，复习候选非空，
    // 会让「修复前」也凑巧通过 —— 那样就不是真的复现了。
    sendCmd({ cmd: 'resetProgress' });
    sendCmd({ cmd: 'setSettings', patch: { dailyNewCount: 1, reviewCount: 0, level: 1, onboarded: true } });
    await sleep(1500);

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
    // 换用新的调试端口与新的 profile 目录，确保连到的是**新进程**
    // 而不是残留的旧渲染页；同时把上一轮的学习数据拷进新 profile，
    // 模拟"用户关掉软件后重新打开"。
    await killApp();
    debugPort = RENDERER_PORT + 1;
    profileDir = path.join(userDataDir, 'profile-2');
    fs.mkdirSync(profileDir, { recursive: true });
    // 复制上一轮的 data 目录（settings.json / progress.json）
    const prevData = path.join(userDataDir, 'profile-1', 'data');
    if (fs.existsSync(prevData)) {
      fs.cpSync(prevData, path.join(profileDir, 'data'), { recursive: true });
    }

    child = launch();
    child.on('exit', (code, sig) => console.log('RELAUNCH process exited: code=' + code + ' sig=' + sig));
    try {
      await attach();
    } catch (e) {
      // 冷启动失败时把现场信息带出来，便于定位
      let ports = [];
      for (const p of [debugPort, debugPort - 1]) {
        try {
          const l = await httpJson(p, '/json/list');
          ports.push(p + ':' + l.map((t) => t.type + '@' + t.url.slice(-28)).join(','));
        } catch {
          ports.push(p + ':<closed>');
        }
      }
      throw new Error('冷启动 attach 失败: ' + e.message + ' | 目标端口状态: ' + ports.join(' | ')
        + ' | 子进程退出码=' + (child ? child.exitCode : 'n/a')
        + ' | stderr: ' + stderr.join('').slice(-500));
    }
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

    await killApp();
  } catch (err) {
    record('E2E-00', 'E2E 驱动执行', 'FAIL', err.message);
  } finally {
    if (rendCdp) rendCdp.close();
    await killApp();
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
