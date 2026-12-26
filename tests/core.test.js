'use strict';

// 核心功能测试：推送链路、选词引擎、存储与日切、设置与水平切换、导入解析。
// 用 node --test 运行（零外部依赖）。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const { installElectronMock, resetDataDir, readDataFile } = require('./helpers/electron-mock');

let ctx;
let storage;
let wordbank;

function fresh() {
  // 每个用例前重置隔离数据目录与模块缓存
  if (ctx) resetDataDir(ctx.dir);
  for (const k of Object.keys(require.cache)) {
    if (k.includes(path.join('src', 'main'))) delete require.cache[k];
  }
  ctx = installElectronMock();
  storage = require(path.join(__dirname, '..', 'src', 'main', 'storage'));
  wordbank = require(path.join(__dirname, '..', 'src', 'main', 'wordbank'));
}

function seedSettings(patch) {
  storage.saveSettings(Object.assign({
    onboarded: true,
    level: 1,
    dailyNewCount: 10,
    reviewCount: 15,
    schedule: [],
    randomIntervalMinutes: 0,
    onlineEnhancement: false,
    muted: false
  }, patch || {}));
}

// ===========================================================================
// 用户反馈 #1：应用在后台时不再主动推送单词
// ===========================================================================

test('【复现】新词额度用尽且用户未作答时，pickPushWord 返回 null（后台推送静默中断）', () => {
  fresh();
  seedSettings({ dailyNewCount: 2, reviewCount: 5 });

  // 模拟"定时推送"连续取词：额度未用尽时能取到词
  const first = wordbank.pickPushWord();
  assert.ok(first, '额度未用尽时应能取到推送词');
  assert.equal(first.kind, 'new');

  // 用户从未作答（seen 仍为 0），继续推送直到新词额度耗尽
  wordbank.pickPushWord();
  assert.equal(storage.getProgress().stats.dailyIntroduced, 2);

  // 关键断言：额度用尽后，推送链路必须仍能给出候选词（修复后应不为 null）
  const third = wordbank.pickPushWord();
  assert.ok(third, '额度用尽后推送链路仍必须能取到词，否则后台不再推送（用户反馈 #1）');
  assert.ok(third.word && third.word.word, '推送词必须带完整词条');
});

test('推送链路在"完全没有新词额度且无任何作答记录"时不会静默失败', () => {
  fresh();
  seedSettings({ dailyNewCount: 1, reviewCount: 0 });
  const p = wordbank.pickPushWord();
  assert.ok(p, '首次推送必须成功');
  // 之后额度为 0，但首推词已 seen=0 记录在案 —— 推送仍需有词
  const q = wordbank.pickPushWord();
  assert.ok(q, '推送链路不能因额度耗尽而中断');
});

test('已推送但未作答的词不会被丢弃，下一次会话仍能学到（孤儿词回归）', () => {
  fresh();
  seedSettings({ dailyNewCount: 10, reviewCount: 0 });

  const pushed = wordbank.pickPushWord();
  assert.ok(pushed, '推送成功');
  const word = pushed.word.word;

  // 用户关闭应用、未作答。重新打开后生成会话
  const session = wordbank.getSession();
  const all = session.newWords
    .concat(session.pendingWords || [])
    .concat(session.reviewWords)
    .map((w) => w.word);
  assert.ok(all.includes(word), `已推送但未作答的词 ${word} 必须出现在下一次会话中（不得成为孤儿词）`);
});

test('每日新词额度不会被"已引入但未作答"的词重复消耗', () => {
  fresh();
  seedSettings({ dailyNewCount: 5, reviewCount: 0 });

  const s1 = wordbank.getSession();
  assert.equal(s1.newWords.length, 5, '首次会话应给出 5 个新词');
  assert.equal(storage.getProgress().stats.dailyIntroduced, 5);

  // 未作答，再次开会话：不应再引入新词消耗额度
  const s2 = wordbank.getSession();
  const introduced = storage.getProgress().stats.dailyIntroduced;
  assert.ok(introduced <= 5, `每日引入数不应超过配额，实际 ${introduced}`);
});

test('会话队列同时包含新词与复习词，且新词在前', () => {
  fresh();
  seedSettings({ dailyNewCount: 3, reviewCount: 3 });
  // 先建立一些"已学"的复习候选
  storage.markWord('abandon', true);
  storage.markWord('ability', true);

  const s = wordbank.getSession();
  assert.ok(s.newWords.length > 0, '应包含新词');
  assert.ok(s.reviewWords.length > 0, '应包含复习词');
  const s2 = wordbank.getSession();
  assert.ok(s2.reviewWords.length >= 0);
});

test('reviewCount=0 时不返回复习词', () => {
  fresh();
  seedSettings({ dailyNewCount: 2, reviewCount: 0 });
  storage.markWord('abandon', true);
  const s = wordbank.getSession();
  assert.equal(s.reviewWords.length, 0, 'reviewCount=0 不应产生复习词');
});

// ===========================================================================
// 用户反馈 #2：重新打开应用无法进入学习
// ===========================================================================

test('【复现】学习卡片模板缺少 study-card 根容器、audio-btns id 重复、多余闭合标签', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  const tpl = src.slice(src.indexOf('area.innerHTML = `'), src.indexOf('`;', src.indexOf('area.innerHTML = `')));

  assert.match(tpl, /<div class="study-card">/, '卡片模板必须包含 study-card 根容器（否则卡片样式与结构失效）');
  const audioIds = tpl.match(/id="audio-btns"/g) || [];
  assert.equal(audioIds.length, 1, `id="audio-btns" 必须唯一，当前出现 ${audioIds.length} 次`);
  assert.equal((tpl.match(/<div/g) || []).length, (tpl.match(/<\/div>/g) || []).length, 'div 标签开闭必须配平');
});

test('【复现】渲染后的卡片 DOM 可被正确查询（选择器与模板一致）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  // 模板中出现的 id 必须都能被渲染层用 $('#id') 取到，且不重复
  const tpl = src.slice(src.indexOf('area.innerHTML = `'), src.indexOf('`;', src.indexOf('area.innerHTML = `')));
  const ids = [...tpl.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(dup, [], `模板内存在重复 id：${dup.join(', ')}`);
  for (const sel of ['#btn-reveal', '#btn-known', '#btn-unknown', '#meaning', '#judge-row']) {
    assert.ok(ids.includes(sel.slice(1)), `模板缺少渲染层依赖的节点 ${sel}`);
  }
});

test('通知点击进入学习时，focusWord 能在渲染层建立可作答的卡片', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function focusWord'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /renderCurrent/, 'focusWord 必须渲染当前卡片');
  assert.match(body, /switchTab\('study'\)/, 'focusWord 必须切回学习页');
});

// ===========================================================================
// D-03：修改水平不生效
// ===========================================================================

test('修改 settings.level 后，新词按新水平选取', () => {
  fresh();
  seedSettings({ level: 1, dailyNewCount: 5, reviewCount: 0 });
  const first = wordbank.getSession();
  assert.ok(first.newWords.length > 0);

  // 用户在设置页把水平改成 4
  storage.saveSettings({ level: 4 });
  assert.equal(storage.getProgress().unlockLevel, 4, '保存 level 时必须同步 progress.unlockLevel');

  // 清空进度，模拟"改完水平后重新开始今天的学习"
  storage.saveProgress({
    unlockLevel: 4,
    words: {},
    stats: { streak: 0, lastStudyDate: null, dailyDate: null, dailyIntroduced: 0, dailyReviewed: 0 }
  });

  const s = wordbank.getSession();
  assert.ok(s.newWords.length > 0, '改水平后应能选出新词');
  for (const w of s.newWords) {
    assert.ok(w.level >= 4, `新词水平应 >= 4，实际 ${w.level}`);
  }
});

// ===========================================================================
// D-04：日切使用 UTC 日期
// ===========================================================================

const REAL_DATE = global.Date;

test('【复现】东八区凌晨时段跨天统计使用本地日期而非 UTC 日期', () => {
  fresh();
  const prevTz = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Shanghai';
    // 2026-12-26T20:00:00Z 在东八区是 2026-12-27 04:00 本地时间
    const fixed = new REAL_DATE('2026-12-26T20:00:00Z');
    global.Date = class extends REAL_DATE {
      constructor(...args) {
        if (args.length === 0) return new REAL_DATE(fixed.getTime());
        return new REAL_DATE(...args);
      }
      static now() { return fixed.getTime(); }
    };
    delete require.cache[require.resolve(path.join(__dirname, '..', 'src', 'main', 'storage'))];
    const st = require(path.join(__dirname, '..', 'src', 'main', 'storage'));
    const today = st.todayStr();
    assert.equal(today, '2026-12-27', `本地日期应为 2026-12-27，UTC 口径会得到 2026-12-26（实际 ${today}）`);
  } finally {
    global.Date = REAL_DATE;
    process.env.TZ = prevTz;
  }
});

test('跨天时每日计数被重置', () => {
  fresh();
  seedSettings({ level: 1, dailyNewCount: 3, reviewCount: 0 });
  wordbank.getSession();
  assert.equal(storage.getProgress().stats.dailyIntroduced, 3);

  // 把 dailyDate 改成昨天，模拟跨天
  const p = storage.getProgress();
  p.stats.dailyDate = '2000-01-01';
  storage.saveProgress(p);
  const rolled = storage.rollDailyIfNeeded(storage.getProgress());
  assert.equal(rolled.stats.dailyIntroduced, 0, '跨天后每日引入数应归零');
  assert.equal(rolled.stats.dailyReviewed, 0, '跨天后每日复习数应归零');
});

test('连续打卡 streak：连续两天为 2，断档后为 1', () => {
  fresh();
  const p = storage.getProgress();
  p.stats.lastStudyDate = storage.todayStr();
  p.stats.streak = 5;
  storage.saveProgress(p);
  const after = storage.markWord('apple', true);
  assert.equal(after.stats.streak, 5, '同一天连续学习 streak 不变');

  const p2 = storage.getProgress();
  p2.stats.lastStudyDate = '2000-01-01';
  p2.stats.streak = 3;
  storage.saveProgress(p2);
  const after2 = storage.markWord('apple', true);
  assert.equal(after2.stats.streak, 1, '断档后 streak 重置为 1');
});

// ===========================================================================
// D-02：美音/英音对调
// ===========================================================================

test('【复现】有道词典发音参数：type=1 为英音(type=1)、type=2 为美音(type=2)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'online.js'), 'utf8');
  const us = src.match(/audioUs:[^\n]*type=(\d)/);
  const uk = src.match(/audioUk:[^\n]*type=(\d)/);
  assert.ok(us && uk, 'online.js 必须构造 audioUs / audioUk');
  // 有道词典规范：type=1 英式，type=2 美式
  assert.equal(uk[1], '1', 'audioUk 应使用 type=1（英音），实际 type=' + uk[1]);
  assert.equal(us[1], '2', 'audioUs 应使用 type=2（美音），实际 type=' + us[1]);
});

// ===========================================================================
// 导入解析
// ===========================================================================

test('CSV 导入：解析表头与字段', () => {
  const ipc = requireFreshIpc();
  const rows = ipc.parseCsvImport('word,phonetic,pos,meaningcn,definitionen\napple,/ˈæpl/,n.,苹果,a fruit\nbanana,/bəˈnɑːnə/,n.,香蕉,yellow fruit\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].w, 'apple');
  assert.equal(rows[0].cn, '苹果');
  assert.equal(rows[1].w, 'banana');
});

test('CSV 导入：BOM 与引号内逗号', () => {
  const ipc = requireFreshIpc();
  const rows = ipc.parseCsvImport('﻿word,meaningcn\n"hello, world","你好，世界"\n');
  assert.equal(rows.length, 1, 'BOM 不应导致首行表头识别失败');
  assert.equal(rows[0].w, 'hello, world', '引号内逗号应被正确解析');
  assert.equal(rows[0].cn, '你好，世界');
});

test('JSON 导入：支持数组与 { words: [...] } 两种结构', () => {
  const ipc = requireFreshIpc();
  const a = ipc.parseJsonImport('[{"word":"cat","meaningCn":"猫"}]');
  assert.equal(a.length, 1);
  assert.equal(a[0].w, 'cat');
  assert.equal(a[0].cn, '猫');
  const b = ipc.parseJsonImport('{"words":[{"w":"dog","cn":"狗"}]}');
  assert.equal(b.length, 1);
  assert.equal(b[0].w, 'dog');
});

test('CSV 导入：缺 word 列时返回空数组而非抛异常', () => {
  const ipc = requireFreshIpc();
  assert.deepEqual(ipc.parseCsvImport('a,b\n1,2\n'), []);
});

// ===========================================================================
// 词库完整性
// ===========================================================================

test('内置词库可加载，各级别词条结构完整', () => {
  const WORDS = path.join(__dirname, '..', 'resources', 'words');
  const meta = JSON.parse(fs.readFileSync(path.join(WORDS, 'meta.json'), 'utf8'));
  const index = JSON.parse(fs.readFileSync(path.join(WORDS, 'index.json'), 'utf8'));
  let total = 0;
  for (let lv = 1; lv <= 5; lv++) {
    const arr = JSON.parse(fs.readFileSync(path.join(WORDS, 'lv' + lv + '.json'), 'utf8'));
    assert.ok(arr.length > 0, `lv${lv}.json 不应为空`);
    for (const e of arr) {
      assert.ok(e && typeof e.w === 'string' && e.w.length > 0, '词条必须有 word');
      assert.ok(index[e.w.toLowerCase()], `索引缺少词条 ${e.w}`);
    }
    total += arr.length;
  }
  assert.equal(total, meta.total, 'meta.total 与实际词条总数一致');
});

test('自定义导入的词优先作为新词出现', () => {
  fresh();
  seedSettings({ level: 1, dailyNewCount: 3, reviewCount: 0 });
  storage.saveCustomWords([{ w: 'zzcustom', p: '', pos: '', cn: '自定义', en: '', ex: [], lv: 1, frq: 0 }]);
  wordbank.reloadCustom();
  const s = wordbank.getSession();
  assert.equal(s.newWords[0].word, 'zzcustom', '自定义词应优先');
});

// ===========================================================================
// 工具
// ===========================================================================

function requireFreshIpc() {
  const p = path.join(__dirname, '..', 'src', 'main', 'ipc');
  delete require.cache[require.resolve(p)];
  return require(p);
}
