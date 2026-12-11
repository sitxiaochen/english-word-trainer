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

function saveSettings(patch) {
  const merged = Object.assign({}, getSettings(), patch);
  writeJson('settings.json', merged);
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

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function yesterdayStr() {
  return new Date(Date.now() - 86400000).toISOString().slice(0, 10);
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
function introduceWord(progress, word) {
  if (!progress.words[word]) {
    progress.words[word] = { seen: 0, known: 0, unknown: 0, lastSeen: 0, added: Date.now() };
  }
  progress.stats.dailyIntroduced += 1;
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
  rollDailyIfNeeded,
  getStats,
  todayStr,
  getCustomWords,
  saveCustomWords,
  getEnhanceCache,
  saveEnhanceCache
};
