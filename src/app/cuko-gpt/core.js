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
import { spawn, execFileSync } from 'node:child_process';
import CDP from 'chrome-remote-interface';
import { getDataDir, ensureDataDir } from './app-paths.js';
import { DEFAULT_PROFILE_VALUES, validateProfile } from './default-config.js';
import { resolveRuntimeConfig } from './runtime-config.js';

/** 正在对话的账号（并发锁） */
const activeModels = new Set();

/**
 * 每个账号当前 Chrome 实例的启动方式（'headless' | 'visible'）。
 * 只保存在内存里：应用重启后未知，按后台实例处理（点「显示窗口登录」会先关掉再重开）。
 */
const launchModes = new Map();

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

/**
 * 拼 Chrome 启动参数（纯函数，便于测试）。
 * 默认按运行时配置 headless（后台无窗口）启动；opts.visible=true 强制显示窗口（登录用），
 * opts.headless 可显式覆盖。
 */
function buildChromeArgs(account, targetUrl, cfg, opts = {}) {
  const runtime = resolveRuntimeConfig();
  const visible = opts.visible === true;
  const headless = visible
    ? false
    : (typeof opts.headless === 'boolean' ? opts.headless : runtime.headless !== false);
  const profileDir = account.profileDir || path.join(getDataDir(), 'profiles', account.modelId);
  const args = [
    '--remote-debugging-port=' + account.debugPort,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (headless) {
    // 后台模式：不显示任何窗口；窗口尺寸给足，避免 ChatGPT 页面按窄屏渲染
    args.push('--headless=new');
    args.push('--window-size=1280,900');
    args.push('--hide-scrollbars');
    args.push('--mute-audio');
    // 去掉 HeadlessChrome 标识（用户自己在 extraArgs 里指定 UA 时以用户的为准）
    if (!/--user-agent[= ]/.test(String((cfg && cfg.extraArgs) || ''))) {
      args.push('--user-agent=' + buildHeadlessUserAgent(findChrome(cfg)));
    }
  }
  if (!cfg || cfg.disableBackgroundThrottling !== false) {
    args.push('--disable-background-timer-throttling');
    args.push('--disable-backgrounding-occluded-windows');
    args.push('--disable-renderer-backgrounding');
  }
  if (cfg && cfg.extraArgs) {
    for (const a of String(cfg.extraArgs).split(/\s+/)) { if (a) args.push(a); }
  }
  args.push(targetUrl || 'https://chatgpt.com/');
  return { args, headless, profileDir };
}

// ===== 无头模式的 User-Agent =====
// --headless=new 默认 UA 里带 HeadlessChrome/，chatgpt.com 的风控容易拦；
// 这里用本机 Chrome 的真实版本号拼一个普通 Chrome UA，避免被识别成无头浏览器。
const chromeVersionCache = new Map();
function detectChromeVersion(chromePath) {
  if (chromeVersionCache.has(chromePath)) return chromeVersionCache.get(chromePath);
  let version = '';
  try {
    if (process.platform === 'win32') {
      // Windows 下 chrome.exe 不输出 --version，版本号在安装目录的版本子目录名里
      const dir = path.dirname(chromePath);
      const names = fs.readdirSync(dir).filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n));
      names.sort((a, b) => {
        const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
        for (let i = 0; i < 4; i++) { if (pa[i] !== pb[i]) return pa[i] - pb[i]; }
        return 0;
      });
      version = names[names.length - 1] || '';
    } else {
      const out = execFileSync(chromePath, ['--version'], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const m = String(out).match(/(\d+\.\d+\.\d+\.\d+)/);
      if (m) version = m[1];
    }
  } catch (_) { version = ''; }
  chromeVersionCache.set(chromePath, version);
  return version;
}

function buildHeadlessUserAgent(chromePath) {
  const v = detectChromeVersion(chromePath) || '136.0.0.0';
  if (process.platform === 'win32') {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + v + ' Safari/537.36';
  }
  if (process.platform === 'darwin') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + v + ' Safari/537.36';
  }
  return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + v + ' Safari/537.36';
}

function launchChrome(account, targetUrl, cfg, opts = {}) {
  const chromePath = findChrome(cfg);
  const { args, headless, profileDir } = buildChromeArgs(account, targetUrl, cfg, opts);
  fs.mkdirSync(profileDir, { recursive: true });
  launchModes.set(account.modelId, headless ? 'headless' : 'visible');

  console.log('[cuko-gpt] 启动 Chrome:', account.modelId, 'port', account.debugPort,
    headless ? '（后台无窗口）' : '（显示窗口）', '->', targetUrl);
  const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
  child.on('error', (e) => console.warn('[cuko-gpt] Chrome 启动失败:', e.message));
  child.unref();
  return child;
}

/** 当前账号的浏览器启动方式；未知返回 ''（应用重启前启动的实例） */
function getLaunchMode(modelId) {
  return launchModes.get(modelId) || '';
}

/** 调试端口是否可连接 */
async function portReady(port, timeoutMs = 800) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch (_) { return false; }
}

/**
 * 关闭某个账号的 Chrome（通过 CDP Browser.close 优雅退出，确保 Cookie 落盘）。
 * 用于「显示窗口登录」前把后台实例换成前台窗口、删除账号前释放登录数据目录。
 */
async function closeAccountBrowser(account, maxSec = 5, probeMs = 800) {
  if (!account || !account.debugPort) return false;
  if (!(await portReady(account.debugPort, probeMs))) {
    launchModes.delete(account.modelId);
    return false;
  }
  let wsUrl = '';
  try {
    const r = await fetch('http://127.0.0.1:' + account.debugPort + '/json/version', { signal: AbortSignal.timeout(800) });
    if (r.ok) {
      const v = await r.json();
      wsUrl = (v && v.webSocketDebuggerUrl) || '';
    }
  } catch (_) { /* ignore */ }
  if (!wsUrl) return false;
  try {
    const client = await CDP({ target: wsUrl });
    try { await client.Browser.close(); } catch (_) { /* ignore */ }
    try { client.close(); } catch (_) { /* ignore */ }
  } catch (e) {
    console.warn('[cuko-gpt] 关闭 Chrome 失败:', account.modelId, e && e.message);
    return false;
  }
  const rounds = Math.max(2, Math.ceil(maxSec * 4));
  for (let i = 0; i < rounds; i++) {
    if (!(await portReady(account.debugPort, probeMs))) {
      launchModes.delete(account.modelId);
      return true;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

/**
 * 关闭所有账号的 Chrome（并行）。
 * 用于停止服务 / 退出应用：Chrome 是 detached 启动的，不主动关会残留在后台
 * （无头实例用户看不见，还会一直占着登录数据目录和内存）。
 * 返回实际关掉的实例数。
 */
async function closeAllAccountBrowsers(maxSec = 3, probeMs = 300) {
  const accounts = getAccounts();
  if (accounts.length === 0) return 0;
  const results = await Promise.all(accounts.map(async (acc) => {
    try { return await closeAccountBrowser(acc, maxSec, probeMs); } catch (_) { return false; }
  }));
  return results.filter(Boolean).length;
}

/** 轮询调试端口就绪 */
async function waitPort(account, maxSec) {
  const max = Math.max(1, Math.ceil(maxSec || 25));
  for (let i = 0; i < max; i++) {
    if (await portReady(account.debugPort)) return true;
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

export {
  getAccounts, saveAccounts, getProfiles, saveProfiles, resolveProfile,
  launchChrome, buildChromeArgs, buildHeadlessUserAgent, closeAccountBrowser, closeAllAccountBrowsers,
  getLaunchMode, portReady, waitPort, findChrome, activeModels,
};
