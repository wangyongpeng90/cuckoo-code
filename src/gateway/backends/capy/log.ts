/**
 * [261202-cedcea] 网关落盘日志：主进程的 console 在用户界面里看不见，
 * 排查「发出去没有反应」只能靠文件。
 */
import fs from 'node:fs';
import path from 'node:path';

let logPath = '';

export function setLogFile(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    logPath = path.join(dir, 'gateway.log');
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2 * 1024 * 1024) fs.truncateSync(logPath, 0);
  } catch {
    logPath = '';
  }
}

export function glog(scope: string, message: string): void {
  const line = '[' + new Date().toISOString() + '][' + scope + '] ' + message + '\n';
  try { if (logPath) fs.appendFileSync(logPath, line, 'utf-8'); } catch { /* 日志不能反过来影响请求 */ }
  try { console.warn('[capy-gw]' + line.trimEnd()); } catch { /* 同上 */ }
}
