'use strict';

const fs = require('fs');
const path = require('path');
const storage = require('./storage');

const WORDS_DIR = path.join(__dirname, '..', '..', 'resources', 'words');

let meta = null;
let index = null;
const levelCache = {};

let customCache = null;

function getCustom() {
  if (!customCache) {
    customCache = storage.getCustomWords();
  }
  return customCache;
}

function reloadCustom() {
  customCache = null;
}

function getMeta() {
  if (!meta) {
    meta = JSON.parse(fs.readFileSync(path.join(WORDS_DIR, 'meta.json'), 'utf8'));
  }
  return meta;
}

function getIndex() {
  if (!index) {
    index = JSON.parse(fs.readFileSync(path.join(WORDS_DIR, 'index.json'), 'utf8'));
  }
  return index;
}

function loadLevel(lv) {
  if (!levelCache[lv]) {
    levelCache[lv] = JSON.parse(fs.readFileSync(path.join(WORDS_DIR, 'lv' + lv + '.json'), 'utf8'));
  }
  return levelCache[lv];
}

// 由简入繁：在给定 level 内按词频（frq 升序 = 常用优先）取未引入的新词
function pickNewFromLevel(progress, level, count) {
  const words = loadLevel(level);
  const picked = [];
  for (const entry of words) {
    if (picked.length >= count) break;
    if (!progress.words[entry.w]) {
      picked.push(entry);
    }
  }
  return picked;
}

// 取出「已推送但尚未作答」的词（seen === 0）。
//
// 这是用户反馈 #1（后台不再主动推送）的根因修复：
// 推送选词会把单词以 seen:0 记入进度，而复习候选只收 seen > 0 的词。
// 当日新词额度用尽后，推送链路取不到任何候选词，pickPushWord() 返回 null，
// 通知被静默吞掉，表现为"应用在后台再也不弹"。
//
// 这里把已引入未作答的词作为兜底候选，保证推送链路始终有词可推，
// 同时这些词在下一次会话中仍可被学习到，不会成为孤儿词。
function pickPendingWords(progress, count) {
  const pending = [];
  for (const word in progress.words) {
    const w = progress.words[word];
    if (w && w.seen === 0) pending.push(word);
  }
  if (!pending.length) return [];
  // 排序：从未被推送过的优先，其次推送时间最早（最久没被复习过的优先）。
  // 这样连续多次推送会轮转不同的词，而不是死循环推同一个词。
  pending.sort((a, b) => {
    const wa = progress.words[a];
    const wb = progress.words[b];
    const pa = wa.lastPushed || 0;
    const pb = wb.lastPushed || 0;
    if (pa === 0 && pb !== 0) return -1;
    if (pb === 0 && pa !== 0) return 1;
    if (pa !== pb) return pa - pb;
    return (wa.added || 0) - (wb.added || 0);
  });
  const picked = [];
  for (const word of pending) {
    if (picked.length >= count) break;
    const entry = resolve(word);
    if (entry) picked.push(entry);
  }
  return picked;
}

function pickNewWords(progress, count) {
  const settings = storage.getSettings();
  let level = progress.unlockLevel || settings.level;
  level = Math.max(1, Math.min(5, level));
  const picked = [];
  // 自定义导入的词优先作为新词
  for (const entry of getCustom()) {
    if (picked.length >= count) break;
    if (!progress.words[entry.w]) picked.push(entry);
  }
  while (picked.length < count && level <= 5) {
    const got = pickNewFromLevel(progress, level, count - picked.length);
    picked.push(...got);
    if (picked.length < count) level += 1;
  }
  progress.unlockLevel = Math.min(level, 5);
  return picked;
}

function pickReviewWords(progress, count) {
  if (count <= 0) return [];
  const now = Date.now();
  const candidates = [];
  for (const word in progress.words) {
    const w = progress.words[word];
    // 只收「已作答过」的词（seen > 0）。seen === 0 的词由 pickPendingWords 负责，
    // 两者语义分离，避免复习队列里混进还没学过的词。
    if (w && w.seen > 0) candidates.push({ word, w });
  }
  if (candidates.length === 0) return [];

  // 加权随机：越生疏（错误率高）、越久未出现，权重越高
  const weighted = candidates.map((c) => {
    const daysSince = Math.min(30, Math.max(0, (now - c.w.lastSeen) / 86400000));
    const failRatio = c.w.seen > 0 ? c.w.unknown / c.w.seen : 0;
    const weight = 1 + failRatio * 5 + daysSince * 0.6;
    return { word: c.word, weight };
  });

  const picked = [];
  const pool = weighted.slice();
  while (picked.length < count && pool.length > 0) {
    const total = pool.reduce((s, x) => s + x.weight, 0);
    let r = Math.random() * total;
    let idx = 0;
    for (let i = 0; i < pool.length; i++) {
      r -= pool[i].weight;
      if (r <= 0) { idx = i; break; }
    }
    picked.push(pool[idx].word);
    pool.splice(idx, 1);
  }
  return picked.map((w) => resolve(w)).filter(Boolean);
}

function resolve(word) {
  if (!word) return null;
  const key = word.toLowerCase();
  const custom = getCustom().find((x) => x.w.toLowerCase() === key);
  if (custom) return custom;
  const hit = getIndex()[key];
  if (!hit) return null;
  const [lv, i] = hit;
  return loadLevel(lv)[i];
}

function serialize(entry) {
  if (!entry) return null;
  return {
    word: entry.w,
    phonetic: entry.p || '',
    pos: entry.pos || '',
    meaningCn: entry.cn || '',
    definitionEn: entry.en || '',
    examples: (entry.ex || []).map((x) => ({ en: x[0], cn: x[1] })),
    level: entry.lv,
    frq: entry.frq
  };
}

// 生成一次学习会话：新词 + 待学习词（已推送未作答） + 复习词
function getSession() {
  const settings = storage.getSettings();
  const progress = storage.rollDailyIfNeeded(storage.getProgress());

  const newBudget = Math.max(0, settings.dailyNewCount - progress.stats.dailyIntroduced);
  const newWords = pickNewWords(progress, newBudget);
  for (const entry of newWords) {
    storage.introduceWord(progress, entry.w);
  }
  storage.saveProgress(progress);

  // 用户反馈 #2 的修复要点：把「已推送但未作答」的词纳入本次会话。
  // 修复前这些词 seen=0 且不在复习候选里，一旦用户不点开通知就再也学不到，
  // 会话里只剩"今天任务完成"的空态 —— 表现为主动打开也无法进入学习。
  //
  // 注意两个边界：
  //  1) 数量上限不能用 newBudget：额度用尽时 newBudget=0，会把待学习词也清空，
  //     正是"重新打开后空态"的直接原因。这些词已计入过每日额度，直接全量带上。
  //  2) 必须排除本次刚引入的新词，否则同一个词会在队列里出现两次。
  const newSet = new Set(newWords.map((e) => e.w));
  const pendingAll = pickPendingWords(progress, Number.MAX_SAFE_INTEGER)
    .filter((e) => !newSet.has(e.w));
  const pendingWords = pendingAll.slice(0, Math.max(settings.dailyNewCount, pendingAll.length));
  const pendingSet = new Set(pendingWords.map((e) => e.w));

  const reviewWords = pickReviewWords(progress, settings.reviewCount)
    .filter((e) => !pendingSet.has(e.w) && !newSet.has(e.w));

  return {
    newWords: newWords.map(serialize),
    reviewWords: reviewWords.map(serialize),
    pendingWords: pendingWords.map(serialize),
    stats: storage.getStats(progress)
  };
}

function getWordDetail(word) {
  return serialize(resolve(word));
}

function getBankInfo() {
  const m = getMeta();
  return {
    source: m.source,
    total: m.total,
    levels: m.levels
  };
}

// 供定时/随机推送使用：优先推一个”新词”，新词用完则推一个”复习词”。
//
// 用户反馈 #1 的修复要点：这里必须保证**永远有词可推**。
// 修复前：新词额度用尽 -> pickNewWords 返回空；复习候选又只收 seen>0 的词，
// 用户从未作答时同样为空 -> pickPushWord 返回 null -> 通知被静默吞掉，
// 表现为”应用在后台再也不主动推送”。
// 修复后：额度用尽时依次回退到「已推送未作答的词」和「已学过的复习词」。
function pickPushWord() {
  const settings = storage.getSettings();
  const progress = storage.rollDailyIfNeeded(storage.getProgress());
  const newBudget = Math.max(0, settings.dailyNewCount - progress.stats.dailyIntroduced);
  let entry = null;
  let kind = 'review';

  if (newBudget > 0) {
    const news = pickNewWords(progress, 1);
    if (news.length) {
      entry = news[0];
      kind = 'new';
      storage.introduceWord(progress, entry.w);
    }
    storage.saveProgress(progress);
  }

  if (!entry) {
    // 兜底 1：已推送但用户还没作答的词（保证推送链路不断）
    const pending = pickPendingWords(progress, 1);
    if (pending.length) {
      entry = pending[0];
      kind = 'new';
      storage.markPushed(progress, entry.w);
      storage.saveProgress(progress);
    }
  }

  if (!entry) {
    // 兜底 2：已学过的词，按错误率/间隔加权复习
    const rev = pickReviewWords(progress, 1);
    if (rev.length) {
      entry = rev[0];
      kind = 'review';
    }
  }

  return entry ? { word: serialize(entry), kind } : null;
}

module.exports = {
  getSession,
  getWordDetail,
  getBankInfo,
  resolve,
  serialize,
  pickPushWord,
  pickNewWords,
  pickPendingWords,
  pickReviewWords,
  reloadCustom
};
