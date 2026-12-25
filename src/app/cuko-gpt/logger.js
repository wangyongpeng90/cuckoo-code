/**
 * 日志落盘：console.* 同时写 <数据目录>/logs/cuko-gpt-YYYY-MM-DD.log
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/logger.js。
 * 整合版注意：主进程的 console 可能已经被 entry.ts 的 EPIPE 兜底包过一层，
 * 这里 tee 的是「当前的 console」，会继续走那层兜底；重复 start 只 tee 一次。
 */
import fs from 'node:fs';
import { getDataDir, ensureDataDir } from './app-paths.js';

let LOG_FD = null;
let teed = false;

export function initLogFile() {
  const d = new Date();
  const stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dir = getDataDir() + '/logs';
  const file = dir + '/cuko-gpt-' + stamp + '.log';
  try {
    ensureDataDir();
    fs.mkdirSync(dir, { recursive: true });
    if (LOG_FD != null) {
      try { fs.closeSync(LOG_FD); } catch (_) {}
      LOG_FD = null;
    }
    LOG_FD = fs.openSync(file, 'a');
  } catch (_) { LOG_FD = null; }
  return file;
}

const logStamp = () => new Date().toLocaleString('sv-SE', { hour12: false });

function logArg(a) {
  try {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    return JSON.stringify(a);
  } catch (_) { return String(a); }
}

export function teeConsoleToFile() {
  if (teed) return;
  teed = true;
  const orig = { log: console.log.bind(console), warn: console.warn.bind(console), error: console.error.bind(console) };
  const out = (fn, args) => {
    if (LOG_FD != null) {
      try { fs.writeSync(LOG_FD, logStamp() + ' ' + args.map(logArg).join(' ') + '\n'); } catch (_) {}
    }
    try { fn.apply(console, args); } catch (_) {}
  };
  console.log = (...a) => out(orig.log, a);
  console.warn = (...a) => out(orig.warn, a);
  console.error = (...a) => out(orig.error, a);
}

/** 关闭日志文件句柄（服务停止时调用） */
export function closeLogFile() {
  if (LOG_FD != null) {
    try { fs.closeSync(LOG_FD); } catch (_) {}
    LOG_FD = null;
  }
}
