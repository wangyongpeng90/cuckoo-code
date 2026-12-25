/**
 * 内置 ChatGPT Cuko API Provider —— 账号 / 配置方案 / Chrome 启动
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/core.js。
 * 与上游差异：
 *  - 文件路径按调用时的数据目录解析（原版在模块加载时写死）
 *  - Chrome 候选路径补了 macOS / Linux，方便跨平台
 *  - 数据目录由 app-paths.js 的 getDataDir() 提供（主进程注入 <userData>/cuko-gpt）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getDataDir, ensureDataDir } from './app-paths.js';
import { DEFAULT_PROFILE_VALUES, validateProfile } from './default-config.js';

/** 正在对话的账号（并发锁） */
const activeModels = new Set();

const accountsFile = () => path.join(getDataDir(), 'accounts.json');
const profilesFile = () => path.join(getDataDir(), 'config-profiles.json');

// ===== 账号管理 =====
function getAccounts() {
  try {
    const file = accountsFile();
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (_) { return []; }
}
function saveAccounts(accounts) {
  ensureDataDir();
  fs.writeFileSync(accountsFile(), JSON.stringify(accounts, null, 2), 'utf8');
}

// ===== 配置方案 =====
function getProfiles() {
  try {
    const file = profilesFile();
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (data && Array.isArray(data.profiles)) ? data.profiles : [];
  } catch (_) { return []; }
}
function saveProfiles(profiles) {
  ensureDataDir();
  fs.writeFileSync(profilesFile(), JSON.stringify({ profiles }, null, 2), 'utf8');
}
/** 解析账号实际生效的方案（找不到就用默认） */
function resolveProfile(account) {
  const profiles = getProfiles();
  const id = account.profileId || 'default';
  if (id !== 'default') {
    const found = profiles.find(p => p.id === id);
    if (found) {
      try { return { id, name: found.name, values: validateProfile(found.values), isDefault: false }; }
      catch (_) { /* 回退默认 */ }
    }
  }
  return { id: 'default', name: '默认方案', values: { ...DEFAULT_PROFILE_VALUES }, isDefault: true };
}

// ===== Chrome 启动 =====
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];
function findChrome(cfg) {
  if (cfg && cfg.chromePath && fs.existsSync(cfg.chromePath)) return cfg.chromePath;
  for (const p of CHROME_CANDIDATES) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) {}
  }
  return 'chrome.exe'; // 交给 PATH（macOS / Linux 下请到设置里填 Chrome 路径）
}

function launchChrome(account, targetUrl, cfg) {
  const chromePath = findChrome(cfg);
  const profileDir = account.profileDir || path.join(getDataDir(), 'profiles', account.modelId);
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--remote-debugging-port=' + account.debugPort,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (!cfg || cfg.disableBackgroundThrottling !== false) {
    args.push('--disable-background-timer-throttling');
    args.push('--disable-backgrounding-occluded-windows');
    args.push('--disable-renderer-backgrounding');
  }
  if (cfg && cfg.extraArgs) {
    for (const a of String(cfg.extraArgs).split(/\s+/)) { if (a) args.push(a); }
  }
  args.push(targetUrl || 'https://chatgpt.com/');

  console.log('[cuko-gpt] 启动 Chrome:', account.modelId, 'port', account.debugPort, '->', targetUrl);
  const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
  child.on('error', (e) => console.warn('[cuko-gpt] Chrome 启动失败:', e.message));
  child.unref();
  return child;
}

/** 轮询调试端口就绪 */
async function waitPort(account, maxSec) {
  const max = Math.max(1, Math.ceil(maxSec || 25));
  for (let i = 0; i < max; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + account.debugPort + '/json/version', { signal: AbortSignal.timeout(800) });
      if (r.ok) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

export { getAccounts, saveAccounts, getProfiles, saveProfiles, resolveProfile, launchChrome, waitPort, findChrome, activeModels };
