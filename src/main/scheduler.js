'use strict';

const schedule = require('node-schedule');

let jobs = [];
let randomTimer = null;
let onPush = null;

function setPushHandler(fn) {
  onPush = fn;
}

function isWithinActiveHours(d) {
  const h = d.getHours();
  return h >= 7 && h <= 23;
}

function stopRandom() {
  if (randomTimer) {
    clearTimeout(randomTimer);
    randomTimer = null;
  }
}

function startRandom(intervalMinutes) {
  stopRandom();
  const mins = Number(intervalMinutes) || 0;
  if (mins <= 0) return;
  const baseMs = mins * 60000;
  const loop = () => {
    randomTimer = setTimeout(() => {
      if (isWithinActiveHours(new Date()) && onPush) onPush();
      loop();
    }, baseMs * (0.7 + Math.random() * 0.6)); // 加入抖动，避免机械感
  };
  loop();
}

// 应用设置里的定时推送时间点（HH:mm）与随机间隔
function applySchedule(settings) {
  for (const j of jobs) {
    if (j) j.cancel();
  }
  jobs = [];
  for (const t of settings.schedule || []) {
    const [h, m] = String(t).split(':').map(Number);
    if (Number.isFinite(h) && Number.isFinite(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      // node-schedule cron：分 时 * * *
      jobs.push(schedule.scheduleJob(`${m} ${h} * * *`, () => onPush && onPush()));
    }
  }
  startRandom(settings.randomIntervalMinutes);
}

function shutdown() {
  for (const j of jobs) {
    if (j) j.cancel();
  }
  jobs = [];
  stopRandom();
}

module.exports = { setPushHandler, applySchedule, shutdown };
