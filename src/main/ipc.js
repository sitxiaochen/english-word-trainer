'use strict';

const { ipcMain, dialog } = require('electron');
const fs = require('fs');
const storage = require('./storage');
const wordbank = require('./wordbank');
const online = require('./online');

function normalizeLevel(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n) : 1;
}

function toCompact(item) {
  const examples = [];
  if (Array.isArray(item.examples)) {
    for (const ex of item.examples) {
      if (Array.isArray(ex)) examples.push([String(ex[0] || ''), String(ex[1] || '')]);
      else if (ex && ex.en) examples.push([String(ex.en), String(ex.cn || '')]);
    }
  }
  return {
    w: String(item.word || item.w || '').trim(),
    p: String(item.phonetic || item.p || ''),
    pos: String(item.pos || ''),
    cn: String(item.meaningCn || item.cn || ''),
    en: String(item.definitionEn || item.en || ''),
    ex: examples,
    lv: normalizeLevel(item.level || item.lv),
    frq: 0
  };
}

function parseJsonImport(text) {
  const data = JSON.parse(text);
  const arr = Array.isArray(data) ? data : (data.words || []);
  return arr.map(toCompact).filter((x) => x.w);
}

function parseCsvImport(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const header = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const idx = (name) => header.indexOf(name);
  const iw = idx('word'), ip = idx('phonetic'), ipos = idx('pos'), icn = idx('meaningcn'), ien = idx('definitionen');
  if (iw < 0) return [];
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',');
    const word = (cells[iw] || '').trim();
    if (!word) continue;
    out.push({
      w: word,
      p: ip >= 0 ? (cells[ip] || '').trim() : '',
      pos: ipos >= 0 ? (cells[ipos] || '').trim() : '',
      cn: icn >= 0 ? (cells[icn] || '').trim() : '',
      en: ien >= 0 ? (cells[ien] || '').trim() : '',
      ex: [],
      lv: 1,
      frq: 0
    });
  }
  return out;
}

function register(ctx) {
  ipcMain.handle('app:getState', () => {
    const settings = storage.getSettings();
    const progress = storage.getProgress();
    return {
      settings,
      stats: storage.getStats(progress),
      bank: wordbank.getBankInfo(),
      customCount: storage.getCustomWords().length
    };
  });

  ipcMain.handle('app:saveSettings', (event, patch) => {
    const settings = storage.saveSettings(patch || {});
    ctx.onSettingsChanged(settings);
    return settings;
  });

  ipcMain.handle('app:onboard', (event, level) => {
    const settings = storage.saveSettings({
      level: normalizeLevel(level),
      onboarded: true
    });
    const progress = storage.getProgress();
    if (!progress.unlockLevel) {
      progress.unlockLevel = settings.level;
      storage.saveProgress(progress);
    }
    ctx.onSettingsChanged(settings);
    return settings;
  });

  ipcMain.handle('app:getSession', () => wordbank.getSession());

  ipcMain.handle('app:markWord', (event, word, known) => {
    storage.markWord(String(word), Boolean(known));
    return { stats: storage.getStats(storage.getProgress()) };
  });
  ipcMain.handle('app:getWordDetail', async (event, word) => {
    const offline = wordbank.getWordDetail(word);
    const settings = storage.getSettings();
    const key = String(word).toLowerCase();
    const cache = storage.getEnhanceCache();
    let onlineData = cache[key] || null;

    // 无缓存且开启联网增强时，拉取并缓存（断网/失败静默降级）
    if (!onlineData && settings.onlineEnhancement && offline) {
      try {
        onlineData = await online.enhance(word);
        if (onlineData) {
          cache[key] = onlineData;
          storage.saveEnhanceCache(cache);
        }
      } catch (err) {
        onlineData = null;
      }
    }
    return { offline, online: onlineData };
  });

  ipcMain.handle('app:pushNow', () => {
    ctx.pushNow();
    return { ok: true };
  });

  ipcMain.handle('app:importWords', async () => {
    const win = ctx.getWindow();
    const res = await dialog.showOpenDialog(win, {
      title: '导入词库（JSON 或 CSV）',
      filters: [
        { name: 'JSON / CSV', extensions: ['json', 'csv'] },
        { name: 'JSON', extensions: ['json'] },
        { name: 'CSV', extensions: ['csv'] }
      ],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { imported: 0, canceled: true };

    const file = res.filePaths[0];
    const text = fs.readFileSync(file, 'utf8');
    let entries = [];
    if (file.toLowerCase().endsWith('.json')) entries = parseJsonImport(text);
    else entries = parseCsvImport(text);

    const existing = storage.getCustomWords();
    const byWord = new Map(existing.map((e) => [e.w.toLowerCase(), e]));
    let added = 0;
    for (const e of entries) {
      if (!byWord.has(e.w.toLowerCase())) {
        byWord.set(e.w.toLowerCase(), e);
        added += 1;
      }
    }
    storage.saveCustomWords(Array.from(byWord.values()));
    wordbank.reloadCustom();
    return { imported: added, total: storage.getCustomWords().length };
  });

  ipcMain.handle('app:quit', () => ctx.quit());
}

module.exports = { register };
