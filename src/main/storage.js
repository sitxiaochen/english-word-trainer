'use strict';

const { app } = require('electron');
const path = require('path');
const fs = require('fs');

const DEFAULT_SETTINGS = {
  onboarded: false,
  level: 3, // 1=基础 2=四级 3=六级 4=考研/托福 5=雅思/GRE
  dailyNewCount: 10,
  reviewCount: 15,
  schedule: ['09:00', '12:30', '18:00', '21:00'],
  randomIntervalMinutes: 0, // 0 = 关闭随机间隔推送
  autostart: true,
  onlineEnhancement: true,
  muted: false
};

const DEFAULT_PROGRESS = {
  unlockLevel: null, // 实际解锁进度，null 时用 settings.level
  words: {},
  stats: {
    streak: 0,
    lastStudyDate: null,
    dailyDate: null,
    dailyIntroduced: 0,
    dailyReviewed: 0
  }
};

let dataDir = null;

function getDataDir() {
  if (!dataDir) {
    dataDir = path.join(app.getPath('userData'), 'data');
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return dataDir;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(getDataDir(), file), 'utf8'));
  } catch (err) {
    return JSON.parse(JSON.stringify(fallback));
  }
}

function writeJson(file, data) {
  const dir = getDataDir();
  const target = path.join(dir, file);
  const tmp = path.join(dir, file + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

function getSettings() {
  return Object.assign({}, DEFAULT_SETTINGS, readJson('settings.json', DEFAULT_SETTINGS));
}

// 保存设置；水平(level)变更时同步 progress.unlockLevel，
// 否则新词仍按旧水平选取（表现为"改了水平没用"）。
function saveSettings(patch) {
  const merged = Object.assign({}, getSettings(), patch || {});
  writeJson('settings.json', merged);
  if (patch && patch.level !== undefined && patch.level !== null) {
    const lvl = Math.max(1, Math.min(5, Math.round(Number(patch.level) || merged.level)));
    merged.level = lvl;
    const progress = getProgress();
    progress.unlockLevel = lvl;
    saveProgress(progress);
  }
  return merged;
}

function getProgress() {
  const raw = readJson('progress.json', DEFAULT_PROGRESS);
  return {
    unlockLevel: raw.unlockLevel,
    words: raw.words || {},
    stats: Object.assign({}, DEFAULT_PROGRESS.stats, raw.stats || {})
  };
}

function saveProgress(progress) {
  writeJson('progress.json', progress);
}

// 本地日期（YYYY-MM-DD）。不能用 toISOString()：那是 UTC 日期，
// 东八区凌晨 00:00-08:00 会被算成前一天，导致日切与连续打卡天数出错。
function localDateStr(d) {
  const dt = d || new Date();
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function todayStr() {
  return localDateStr(new Date());
}

function yesterdayStr() {
  return localDateStr(new Date(Date.now() - 86400000));
}

// 跨天时重置每日计数
function rollDailyIfNeeded(progress) {
  const today = todayStr();
  if (progress.stats.dailyDate !== today) {
    progress.stats.dailyDate = today;
    progress.stats.dailyIntroduced = 0;
    progress.stats.dailyReviewed = 0;
  }
  return progress;
}

// 引入一个新词（seen 仍为 0，表示已推送但尚未学习）
// 只有**全新**的词才计入每日额度：已存在但未作答的词再次出现时不应重复扣配额。
function introduceWord(progress, word) {
  if (!progress.words[word]) {
    progress.words[word] = { seen: 0, known: 0, unknown: 0, lastSeen: 0, added: Date.now() };
    progress.stats.dailyIntroduced += 1;
  }
  return progress;
}

// 记录一次「推送」（不算作答，不影响 streak 与复习计数）。
// 用于让待学习词轮转推送，避免每次都推同一个词。
function markPushed(progress, word) {
  const w = progress.words[word];
  if (w) {
    w.lastPushed = Date.now();
  } else {
    progress.words[word] = { seen: 0, known: 0, unknown: 0, lastSeen: 0, added: Date.now(), lastPushed: Date.now() };
  }
  return progress;
}

function markWord(word, known) {
  const progress = rollDailyIfNeeded(getProgress());
  const w = progress.words[word] || { seen: 0, known: 0, unknown: 0, lastSeen: 0, added: Date.now() };
  w.seen += 1;
  w.lastSeen = Date.now();
  if (known) w.known += 1;
  else w.unknown += 1;
  progress.words[word] = w;
  progress.stats.dailyReviewed += 1;

  const today = todayStr();
  if (progress.stats.lastStudyDate !== today) {
    progress.stats.streak = (progress.stats.lastStudyDate === yesterdayStr()) ? progress.stats.streak + 1 : 1;
    progress.stats.lastStudyDate = today;
  }

  saveProgress(progress);
  return progress;
}

function getStats(progress) {
  const words = progress.words || {};
  let seen = 0, known = 0, unknown = 0, mastered = 0;
  for (const k in words) {
    const w = words[k];
    if (w.seen > 0) {
      seen += 1;
      known += w.known;
      unknown += w.unknown;
      if (w.known > w.unknown) mastered += 1;
    }
  }
  return {
    totalSeen: seen,
    totalKnown: known,
    totalUnknown: unknown,
    mastered,
    streak: progress.stats.streak,
    todayIntroduced: progress.stats.dailyIntroduced,
    todayReviewed: progress.stats.dailyReviewed
  };
}

function getCustomWords() {
  return readJson('custom-words.json', []);
}

function saveCustomWords(list) {
  writeJson('custom-words.json', list);
}

function getEnhanceCache() {
  return readJson('enhance-cache.json', {});
}

function saveEnhanceCache(cache) {
  writeJson('enhance-cache.json', cache);
}

module.exports = {
  DEFAULT_SETTINGS,
  getSettings,
  saveSettings,
  getProgress,
  saveProgress,
  markWord,
  introduceWord,
  markPushed,
  rollDailyIfNeeded,
  getStats,
  todayStr,
  yesterdayStr,
  localDateStr,
  getCustomWords,
  saveCustomWords,
  getEnhanceCache,
  saveEnhanceCache
};
