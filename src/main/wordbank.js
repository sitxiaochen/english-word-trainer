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
    if (w.seen > 0) candidates.push({ word, w });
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

// 生成一次学习会话：新词 + 复习词
function getSession() {
  const settings = storage.getSettings();
  const progress = storage.rollDailyIfNeeded(storage.getProgress());

  const newBudget = Math.max(0, settings.dailyNewCount - progress.stats.dailyIntroduced);
  const newWords = pickNewWords(progress, newBudget);
  for (const entry of newWords) {
    storage.introduceWord(progress, entry.w);
  }
  storage.saveProgress(progress);

  const reviewWords = pickReviewWords(progress, settings.reviewCount);
  return {
    newWords: newWords.map(serialize),
    reviewWords: reviewWords.map(serialize),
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

// 供定时/随机推送使用：优先推一个“新词”，新词用完则推一个“复习词”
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
  reloadCustom
};
