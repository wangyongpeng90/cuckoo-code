/**
 * 内置 ChatGPT Cuko API Provider —— 路径解析
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/app-paths.js。
 * 与原版的差异：原版是独立可执行文件，数据目录固定为「项目根 / data」；
 * 整合进 Cuckoo Code 后改为由主进程通过 setDataDir() 指定（默认 <userData>/cuko-gpt），
 * 安装目录可能只读，不能再往程序旁边写数据。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 数据目录（主进程启动服务前调用 setDataDir 指定一次） */
let dataDir = null;

/** 设置数据目录 */
export function setDataDir(dir) {
  dataDir = dir ? String(dir) : null;
}

/** 当前数据目录（未设置时退回进程工作目录下的 cuko-gpt-data） */
export function getDataDir() {
  return dataDir || path.join(process.cwd(), 'cuko-gpt-data');
}

/** 确保数据目录存在并返回它 */
export function ensureDataDir() {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
