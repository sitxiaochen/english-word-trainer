'use strict';

/**
 * 从 ECDICT 的 ecdict.csv 构建分级词库：
 *   resources/words/lv1..lv5.json  （每个词条 {w,p,pos,cn,en,frq,lv,ex}）
 *   resources/words/index.json     （word -> [level, index]）
 *   resources/words/meta.json      （来源与各级词数）
 *
 * 用法：node scripts/build-words.js <ecdict.csv 路径>
 */

const fs = require('fs');
const path = require('path');

const csvPath = process.argv[2] || (process.env.ECDICT_CSV || path.join(process.env.PI_SCRATCH_DIR || '.', 'ecdict.csv'));
const outDir = path.join(__dirname, '..', 'resources', 'words');

if (!fs.existsSync(csvPath)) {
  console.error('找不到 ecdict.csv：' + csvPath);
  process.exit(1);
}

// tag -> level（取一个词可能带多个 tag，映射到最低级，保证先易后难）
const TAG_LEVEL = {
  zk: 1,
  gk: 1,
  cet4: 2,
  cet6: 3,
  ky: 4,
  toefl: 4,
  ielts: 5,
  gre: 5
};

function levelOfTag(tag) {
  let lv = 0;
  for (const t of String(tag || '').split(/\s+/)) {
    const l = TAG_LEVEL[t];
    if (l && (!lv || l < lv)) lv = l;
  }
  return lv;
}

function parseLine(line) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else {
        cur += c;
      }
    } else {
      if (c === '"') inQ = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
  }
  out.push(cur);
  return out;
}

function cleanEn(s) {
  return String(s || '').replace(/\\n/g, '; ').replace(/\s+/g, ' ').trim();
}

function cleanCn(s) {
  return String(s || '').replace(/\\n/g, '；').replace(/\s+/g, ' ').trim();
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });

  const levels = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  let total = 0;
  let skipped = 0;

  const content = fs.readFileSync(csvPath, 'utf8');
  const lines = content.split(/\r?\n/);
  // 跳过表头
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const f = parseLine(line);
    if (f.length < 10) { skipped++; continue; }
    const word = (f[0] || '').trim();
    const phonetic = (f[1] || '').trim();
    const definition = f[2] || '';
    const translation = f[3] || '';
    const pos = (f[4] || '').trim();
    const tag = f[7] || '';
    const bnc = f[8] || '';
    const frqRaw = f[9] || '';

    // 只保留正常词形（过滤 'hood、's Gravenhage 之类）
    if (!/^[a-zA-Z][a-zA-Z'-]{1,}$/.test(word)) { skipped++; continue; }

    const lv = levelOfTag(tag);
    if (!lv) { skipped++; continue; }

    const frq = parseInt(frqRaw, 10) || parseInt(bnc, 10) || 999999;
    const en = cleanEn(definition);
    const cn = cleanCn(translation);

    const entry = { w: word, p: phonetic, pos, cn, en, frq, lv };
    levels[lv].push(entry);
    total++;
  }

  // 同级按词频升序（常用优先），再按字母序稳定
  for (let lv = 1; lv <= 5; lv++) {
    levels[lv].sort((a, b) => a.frq - b.frq || a.w.localeCompare(b.w));
    fs.writeFileSync(path.join(outDir, 'lv' + lv + '.json'), JSON.stringify(levels[lv]), 'utf8');
  }

  // 索引：word -> [level, index]
  const index = {};
  for (let lv = 1; lv <= 5; lv++) {
    levels[lv].forEach((e, i) => {
      index[e.w.toLowerCase()] = [lv, i];
    });
  }
  fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index), 'utf8');

  const meta = {
    version: 1,
    source: 'ECDICT (MIT, skywind3000/ECDICT)',
    total,
    skipped,
    levels: [1, 2, 3, 4, 5].map((lv) => ({ lv, count: levels[lv].length }))
  };
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

  console.log('构建完成：total=' + total + ' skipped=' + skipped);
  console.log(meta.levels.map((l) => 'L' + l.lv + '=' + l.count).join('  '));
}

main();
