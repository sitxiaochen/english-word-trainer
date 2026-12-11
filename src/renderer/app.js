'use strict';

const bridge = window.api;

const state = {
  queue: [], // { word, kind }
  index: 0,
  stats: null,
  settings: null,
  revealed: false
};

// ---------- 基础工具 ----------
function $(sel) { return document.querySelector(sel); }
function toast(msg) {
  let t = $('.toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'toast';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2200);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  $('#view-' + name).classList.add('active');
}

function playAudio(url) {
  try {
    new Audio(url).play();
  } catch (e) {
    /* ignore */
  }
}

// ---------- 引导 ----------
function bindOnboarding() {
  document.querySelectorAll('.level-option').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const level = Number(btn.dataset.level);
      await bridge.onboard(level);
      $('#onboarding').classList.add('hidden');
      $('#app').classList.remove('hidden');
      await refreshState();
      await loadStudy();
    });
  });
}

// ---------- 学习 ----------
async function refreshState() {
  const s = await bridge.getState();
  state.settings = s.settings;
  state.stats = s.stats;
  return s;
}

async function loadStudy() {
  const area = $('#study-area');
  area.innerHTML = '<div class="empty"><h2>正在准备…</h2></div>';
  const session = await bridge.getSession();
  const queue = [];
  for (const w of session.newWords) queue.push({ word: w, kind: 'new' });
  for (const w of session.reviewWords) queue.push({ word: w, kind: 'review' });
  state.queue = queue;
  state.index = 0;
  state.stats = session.stats;
  renderCurrent(area);
}

function renderCurrent(area) {
  if (state.index >= state.queue.length) {
    renderFinished(area);
    return;
  }
  const item = state.queue[state.index];
  const w = item.word;
  state.revealed = false;

  area.innerHTML = `
        <span id="audio-btns" class="audio-btns hidden"></span>
      <span class="badge ${item.kind}">${item.kind === 'new' ? '新词' : '复习'}</span>
      <div class="word">${escapeHtml(w.word)}</div>
      <div class="phonetic">${escapeHtml(w.phonetic)}${w.pos ? ' · ' + escapeHtml(w.pos) : ''}</div>
      <div id="meaning" class="hidden">
        <div class="meaning-panel">
          <div class="meaning-cn">${escapeHtml(w.meaningCn)}</div>
          ${w.definitionEn ? `<div class="meaning-en">${escapeHtml(w.definitionEn)}</div>` : ''}
          <ul class="examples">${renderExamples(w.examples)}</ul>
        </div>
      </div>
      <div class="btn-row">
        <button id="btn-reveal" class="btn primary">显示释义</button>
        <span id="audio-btns" class="hidden"></span>
      </div>
      <div id="judge-row" class="btn-row hidden">
        <button id="btn-known" class="btn good">认识</button>
        <button id="btn-unknown" class="btn bad">不认识</button>
      </div>
      <div class="progress-line">
        今日新词 ${state.stats.todayIntroduced}/${state.settings.dailyNewCount} · 今日复习 ${state.stats.todayReviewed}
      </div>
    </div>`;

  $('#btn-reveal').addEventListener('click', () => revealMeaning(w));
  $('#btn-known').addEventListener('click', () => mark(w, true));
  $('#btn-unknown').addEventListener('click', () => mark(w, false));
}

function renderExamples(examples) {
  if (!examples || !examples.length) return '';
  return examples.slice(0, 3).map((ex) =>
    `<li><div class="ex-en">${escapeHtml(ex.en)}</div><div class="ex-cn">${escapeHtml(ex.cn)}</div></li>`
  ).join('');
}

async function revealMeaning(w) {
  $('#meaning').classList.remove('hidden');
  $('#btn-reveal').classList.add('hidden');
  $('#judge-row').classList.remove('hidden');
  state.revealed = true;

  // 联网增强：真人发音 + 双语例句（国内有道词典源，失败静默降级）
  try {
    const detail = await bridge.getWordDetail(w.word);
    const online = detail.online;
    if (online) {
      const box = $('#audio-btns');
      const btns = [];
      if (online.audioUs) btns.push(`<button class="btn small">🔊 美</button>`);
      if (online.audioUk) btns.push(`<button class="btn small">🔊 英</button>`);
      if (btns.length) {
        box.innerHTML = btns.join('');
        box.classList.remove('hidden');
        const els = box.querySelectorAll('button');
        if (els[0]) els[0].addEventListener('click', () => playAudio(online.audioUs));
        if (els[1]) els[1].addEventListener('click', () => playAudio(online.audioUk));
      }

      const examples = (online.examples || []).slice(0, 6);
      if (examples.length) {
        const panel = document.querySelector('#meaning .meaning-panel');
        const boxEx = document.createElement('div');
        boxEx.className = 'online-examples';
        boxEx.innerHTML = '<div class="online-examples-title">例句</div><ul class="examples">' +
          examples.map((ex) => `<li><div class="ex-en">${escapeHtml(ex.en)}</div><div class="ex-cn">${escapeHtml(ex.cn)}</div></li>`).join('') +
          '</ul>';
        panel.appendChild(boxEx);
      }
    }
  } catch (e) { /* 忽略在线增强失败 */ }
}

async function mark(w, known) {
  const res = await bridge.markWord(w.word, known);
  if (res && res.stats) state.stats = res.stats;
  state.index += 1;
  renderCurrent($('#study-area'));
}

function renderFinished(area) {
  area.innerHTML = `
    <div class="empty">
      <h2>🎉 今天的任务完成啦</h2>
      <p>已学 ${state.stats.totalSeen} 个词 · 连续学习 ${state.stats.streak} 天</p>
      <div class="btn-row">
        <button id="btn-more" class="btn primary">再来一组复习</button>
        <button id="btn-stats" class="btn">查看统计</button>
      </div>
    </div>`;
  $('#btn-more').addEventListener('click', () => loadStudy());
  $('#btn-stats').addEventListener('click', () => { switchTab('stats'); renderStats(); });
}

// 从通知点击进入：聚焦单个单词
async function focusWord(word) {
  switchTab('study');
  const detail = await bridge.getWordDetail(word);
  const w = detail.offline || { word, phonetic: '', pos: '', meaningCn: '', definitionEn: '', examples: [] };
  state.queue = [{ word: w, kind: 'review' }];
  state.index = 0;
  renderCurrent($('#study-area'));
}

// ---------- 统计 ----------
function renderStats() {
  const area = $('#stats-area');
  const s = state.stats || { totalSeen: 0, totalKnown: 0, totalUnknown: 0, mastered: 0, streak: 0, todayIntroduced: 0, todayReviewed: 0 };
  area.innerHTML = `
    <div class="stats-grid">
      ${statCard(s.streak, '连续学习（天）')}
      ${statCard(s.totalSeen, '累计学过（词）')}
      ${statCard(s.mastered, '已掌握（词）')}
      ${statCard(s.todayIntroduced, '今日新词')}
      ${statCard(s.todayReviewed, '今日复习')}
      ${statCard(s.totalKnown, '累计“认识”')}
    </div>`;
}

function statCard(num, label) {
  return `<div class="stat-card"><div class="stat-num">${num}</div><div class="stat-label">${label}</div></div>`;
}

// ---------- 设置 ----------
function populateSettings() {
  const s = state.settings || {};
  $('#set-level').value = s.level || 3;
  $('#set-daily').value = s.dailyNewCount ?? 10;
  $('#set-review').value = s.reviewCount ?? 15;
  $('#set-schedule').value = (s.schedule || []).join(', ');
  $('#set-random').value = s.randomIntervalMinutes ?? 0;
  $('#set-autostart').checked = !!s.autostart;
  $('#set-online').checked = !!s.onlineEnhancement;
}

function bindSettings() {
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = {
      level: Number($('#set-level').value),
      dailyNewCount: Number($('#set-daily').value),
      reviewCount: Number($('#set-review').value),
      schedule: $('#set-schedule').value.split(',').map((t) => t.trim()).filter(Boolean),
      randomIntervalMinutes: Number($('#set-random').value),
      autostart: $('#set-autostart').checked,
      onlineEnhancement: $('#set-online').checked
    };
    state.settings = await bridge.saveSettings(patch);
    toast('设置已保存');
  });

  $('#btn-push').addEventListener('click', async () => {
    await bridge.pushNow();
    toast('已弹出通知');
  });

  $('#btn-import').addEventListener('click', async () => {
    const res = await bridge.importWords();
    if (res && !res.canceled) {
      toast(`导入完成，新增 ${res.imported} 词（共 ${res.total} 自定义词）`);
      const s = await bridge.getState();
      renderBankInfo(s.bank, s.customCount);
    }
  });
}

function renderBankInfo(bank, customCount) {
  const el = $('#bank-info');
  if (!bank) return;
  const levels = (bank.levels || []).map((l) => `L${l.lv}:${l.count}`).join(' · ');
  el.textContent = `内置词库：${bank.total} 词（${levels}）｜自定义导入：${customCount || 0} 词`;
}

// ---------- 启动 ----------
async function init() {
  const s = await bridge.getState();
  state.settings = s.settings;
  state.stats = s.stats;

  document.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', async () => {
      switchTab(b.dataset.tab);
      if (b.dataset.tab === 'stats') renderStats();
      if (b.dataset.tab === 'settings') { populateSettings(); renderBankInfo(s.bank, s.customCount); }
    });
  });

  bindOnboarding();
  bindSettings();
  bridge.onFocusWord((word) => focusWord(word));

  if (!s.settings.onboarded) {
    $('#onboarding').classList.remove('hidden');
    $('#app').classList.add('hidden');
  } else {
    $('#app').classList.remove('hidden');
    await loadStudy();
  }
  console.log('APP_INIT_OK');
}

init().catch((err) => {
  console.error('APP_INIT_FAIL', err);
  document.body.innerHTML = '<div class="empty"><h2>出错了</h2><p>' + escapeHtml(err.message) + '</p></div>';
});
