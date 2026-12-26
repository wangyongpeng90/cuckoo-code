/**
 * Provider 会话映射持久化（providerSessionId -> { conversationId, cuckSessionId, modelId, updatedAt }）
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/session-store.js。
 * 写入采用 临时文件 + rename，避免写一半损坏；路径按调用时的数据目录解析。
 */
import fs from 'node:fs';
import { getDataDir, ensureDataDir } from './app-paths.js';

const MAX_SESSIONS = 5000;

function sessionsFile() {
  return getDataDir() + '/sessions.json';
}

export function loadSessions() {
  const map = new Map();
  const file = sessionsFile();
  try {
    if (fs.existsSync(file)) {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const k of Object.keys(obj)) {
          const v = obj[k];
          if (v && typeof v.conversationId === 'string') map.set(k, v);
        }
      }
    }
  } catch (e) {
    console.warn('[cuko-gpt] sessions.json 读取失败，按空处理:', e.message);
  }
  return map;
}

export function saveSessions(map) {
  try {
    while (map.size > MAX_SESSIONS) map.delete(map.keys().next().value);
    const obj = {};
    for (const [k, v] of map) obj[k] = v;
    ensureDataDir();
    const file = sessionsFile();
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    console.warn('[cuko-gpt] 保存会话失败:', e.message);
  }
}
