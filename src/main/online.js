'use strict';

const https = require('https');

function fetchJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) EnglishWordTrainer/1.0',
        'Referer': 'https://dict.youdao.com/'
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// 联网增强：使用国内可达的「有道词典」接口获取真人发音 + 双语例句
async function enhance(word) {
  const key = String(word).trim();
  if (!key) return null;
  const url = 'https://dict.youdao.com/jsonapi?q=' + encodeURIComponent(key);
  const data = await fetchJson(url);

  const ec = data.ec && data.ec.word && data.ec.word[0];
  // 有道词典 dictvoice 规范：type=1 为英式发音，type=2 为美式发音。
  // （原实现取反，导致「🔊 美」播放英音、「🔊 英」播放美音。）
  const result = {
    audioUs: 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(key) + '&type=2',
    audioUk: 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(key) + '&type=1',
    phonetics: {
      us: ec ? (ec.usphone || '') : '',
      uk: ec ? (ec.ukphone || '') : ''
    },
    examples: []
  };

  // 优先取「双语例句」
  const pairs = data.blng_sents_part && data.blng_sents_part['sentence-pair'];
  if (Array.isArray(pairs)) {
    for (const p of pairs) {
      if (result.examples.length >= 6) break;
      const en = stripTags(p['sentence-eng'] || p.sentence || '');
      const cn = stripTags(p['sentence-translation'] || '');
      if (en) result.examples.push({ en, cn });
    }
  }

  // 无双语例句时，退回 Collins 词典例句
  if (!result.examples.length) {
    const gram = data.collins_primary && data.collins_primary.gramcat;
    if (Array.isArray(gram)) {
      for (const g of gram) {
        for (const s of g.senses || []) {
          for (const ex of s.examples || []) {
            if (result.examples.length >= 6) break;
            const en = stripTags(ex.example);
            const cn = stripTags(ex.sense && ex.sense.word);
            if (en) result.examples.push({ en, cn });
          }
        }
      }
    }
  }

  return result;
}

module.exports = { enhance, fetchJson };
