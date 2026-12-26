/**
 * 内置 ChatGPT Cuko API Provider —— 管理操作（账号 / 配置方案 / 健康检查）
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/index.js 里 /api/* 路由的实现，
 * 抽成与传输无关的函数：HTTP 管理接口（server.js）和 Electron IPC（ipc/cuko-gpt.ts）
 * 都调用这里，保证两条入口行为一致。
 *
 * 统一返回 { ok, status?, error?, ... }，不抛异常（IPC 边界更好处理）。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getDataDir } from './app-paths.js';
import {
  getAccounts, saveAccounts, getProfiles, saveProfiles, resolveProfile, launchChrome,
  closeAccountBrowser, getLaunchMode, portReady, activeModels,
} from './core.js';
import { DEFAULT_PROFILE_VALUES, FIELD_LABELS, validateProfile } from './default-config.js';
import { getConnection, closeConnection } from './cdp-connection.js';
import { probeInput, checkLogin } from './chatgpt-driver.js';

const MODEL_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** 端口是否能绑定（用来避开被其它程序占用的调试端口） */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => { srv.close(() => resolve(true)); });
  });
}

/**
 * 分配下一个可用调试端口：从已有账号最大端口 + 1 开始（至少 9333），
 * 跳过被其它程序 / 残留 Chrome 占用的端口，避免新账号的 Chrome 起不来。
 */
async function allocateDebugPort(accounts) {
  let port = accounts.reduce((m, a) => Math.max(m, Number(a.debugPort) || 0), 9332) + 1;
  for (let i = 0; i < 100; i++, port++) {
    if (await isPortFree(port)) return port;
  }
  return port;
}

/** 账号列表（带在线状态 / 是否处理中 / 生效方案名） */
export async function listAccounts() {
  const accounts = getAccounts();
  const out = await Promise.all(accounts.map(async (a) => {
    const eff = resolveProfile(a);
    return {
      ...a,
      profileId: a.profileId || 'default',
      profileName: eff.name,
      status: (await portReady(a.debugPort)) ? 'online' : 'offline',
      busy: activeModels.has(a.modelId),
    };
  }));
  return { ok: true, accounts: out };
}

/** 配置方案列表 */
export function listProfiles() {
  return {
    ok: true,
    default: { id: 'default', name: '默认方案', isDefault: true, values: DEFAULT_PROFILE_VALUES },
    profiles: getProfiles(),
    labels: FIELD_LABELS,
  };
}

function profileExists(pid) {
  return !pid || pid === 'default' || getProfiles().some((p) => p.id === pid);
}

// 账号新增串行化：分配调试端口需要异步探测，避免并发添加拿到同一个端口
let accountWriteChain = Promise.resolve();
function withAccountLock(fn) {
  const run = accountWriteChain.then(fn, fn);
  accountWriteChain = run.catch(() => {});
  return run;
}

/**
 * 新增账号（模型 ID 即客户端里用的 model），默认顺带启动独立 Chrome。
 * @param {{modelId?:string, displayName?:string, profileId?:string}} data
 * @param {{skipChrome?:boolean}} [opts] 测试时跳过真正拉起 Chrome
 */
export function createAccount(data, opts = {}) {
  return withAccountLock(() => createAccountLocked(data, opts));
}

async function createAccountLocked(data, opts = {}) {
  const body = data || {};
  const modelId = String(body.modelId || '').trim();
  if (!MODEL_ID_RE.test(modelId)) {
    return { ok: false, status: 400, error: '模型 ID 只能用英文、数字、下划线、中划线' };
  }
  const accounts = getAccounts();
  if (accounts.some((a) => a.modelId === modelId)) {
    return { ok: false, status: 409, error: '该模型 ID 已存在' };
  }
  if (!profileExists(body.profileId)) {
    return { ok: false, status: 400, error: '指定的配置方案不存在' };
  }
  const debugPort = await allocateDebugPort(accounts);
  const account = {
    modelId,
    displayName: String(body.displayName || modelId).trim(),
    debugPort,
    profileId: body.profileId || 'default',
    createdAt: Date.now(),
  };
  accounts.push(account);
  saveAccounts(accounts);
  if (!opts.skipChrome) {
    const cfg = resolveProfile(account).values;
    try { launchChrome(account, cfg.targetUrl, cfg); } catch (e) { console.warn('[cuko-gpt] 启动 Chrome 失败:', e.message); }
  }
  return { ok: true, account };
}

/** 修改账号（显示名称 / 配置方案） */
export function updateAccount(id, patch) {
  const accounts = getAccounts();
  const acc = accounts.find((a) => a.modelId === id);
  if (!acc) return { ok: false, status: 404, error: '账号不存在: ' + id };
  const data = patch || {};
  if (typeof data.displayName === 'string' && data.displayName.trim()) acc.displayName = data.displayName.trim();
  if (data.profileId !== undefined) {
    if (!profileExists(data.profileId)) return { ok: false, status: 400, error: '指定的配置方案不存在' };
    acc.profileId = data.profileId || 'default';
  }
  saveAccounts(accounts);
  return { ok: true, account: acc };
}

/** 删除账号；purge=true 时连同 Chrome 登录数据（profiles/<modelId>）一起删 */
export async function deleteAccount(id, purge) {
  const accounts = getAccounts();
  const acc = accounts.find((a) => a.modelId === id);
  if (!acc) return { ok: false, status: 404, error: '账号不存在: ' + id };
  if (activeModels.has(id)) return { ok: false, status: 409, error: '该账号正在处理请求，请稍后再删' };
  saveAccounts(accounts.filter((a) => a.modelId !== id));
  try { await closeConnection(id); } catch (_) {}
  // 先关掉该账号的 Chrome（含后台无头实例），否则登录数据目录被占用、删不干净
  try { await closeAccountBrowser(acc); } catch (_) {}
  let purged = false;
  if (purge) {
    try {
      const dir = acc.profileDir || path.join(getDataDir(), 'profiles', id);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
      purged = true;
    } catch (e) { console.error('[cuko-gpt] 删除数据目录失败（Chrome 可能还开着）:', e.message); }
  }
  return { ok: true, purged };
}

/**
 * 显示窗口登录：关掉后台无头实例，再以可见窗口启动 Chrome（同一份登录数据目录）。
 * 已经在前台窗口运行时只把窗口重新提到前台。
 */
export async function openAccount(id) {
  const acc = getAccounts().find((a) => a.modelId === id);
  if (!acc) return { ok: false, status: 404, error: '账号不存在: ' + id };
  if (activeModels.has(id)) return { ok: false, status: 409, error: '该账号正在处理请求，请稍后再试' };
  const cfg = resolveProfile(acc).values;
  try {
    const online = await portReady(acc.debugPort);
    if (online && getLaunchMode(id) === 'visible') {
      launchChrome(acc, cfg.targetUrl, cfg, { visible: true });
      return { ok: true, visible: true, reused: true };
    }
    if (online) {
      try { await closeConnection(id); } catch (_) { /* ignore */ }
      await closeAccountBrowser(acc);
    }
    launchChrome(acc, cfg.targetUrl, cfg, { visible: true });
    return { ok: true, visible: true };
  } catch (e) {
    return { ok: false, status: 500, error: '启动 Chrome 失败: ' + e.message };
  }
}

/** 账号健康检查（对应原管理页的「检查」按钮） */
export async function checkAccount(id) {
  const account = getAccounts().find((a) => a.modelId === id);
  if (!account) return { ok: false, status: 404, state: 'error', message: '账号不存在: ' + id };
  let result;
  try {
    const conn = await getConnection(account);
    const login = await checkLogin(conn);
    if (login.loggedOut) {
      result = { state: 'login_required', message: login.guest ? '页面处于访客状态，需要登录：点「显示窗口登录」在浏览器里登录 chatgpt.com' : '页面在登录页，需要登录：点「显示窗口登录」在浏览器里登录 chatgpt.com', url: login.url };
    } else {
      const p = await probeInput(conn);
      result = p.found
        ? { state: 'ok', message: '已登录，输入框可用', url: login.url }
        : { state: 'error', message: '未找到输入框（页面可能未加载完）', url: login.url };
    }
  } catch (e) {
    result = { state: 'error', message: 'CDP 连接失败（Chrome 未启动？）: ' + e.message };
  }
  return { ok: true, ...result, checkedAt: Date.now() };
}

// ===== 配置方案 =====

export function createProfile(data) {
  const body = data || {};
  const name = String(body.name || '').trim();
  if (!name) return { ok: false, status: 400, error: '缺少方案名称' };
  let values;
  try { values = validateProfile(body.values || { ...DEFAULT_PROFILE_VALUES }); }
  catch (e) { return { ok: false, status: 400, error: e.message }; }
  const profiles = getProfiles();
  const created = { id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, values, createdAt: Date.now() };
  profiles.push(created);
  saveProfiles(profiles);
  return { ok: true, profile: created };
}

export function updateProfile(id, data) {
  if (id === 'default') return { ok: false, status: 403, error: '默认方案不可修改' };
  const profiles = getProfiles();
  const p = profiles.find((x) => x.id === id);
  if (!p) return { ok: false, status: 404, error: '方案不存在: ' + id };
  const body = data || {};
  if (body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name) return { ok: false, status: 400, error: '名称不能为空' };
    p.name = name;
  }
  if (body.values !== undefined) {
    try { p.values = validateProfile(body.values); }
    catch (e) { return { ok: false, status: 400, error: e.message }; }
  }
  saveProfiles(profiles);
  return { ok: true, profile: p };
}

export function deleteProfile(id) {
  if (id === 'default') return { ok: false, status: 403, error: '默认方案不可删除' };
  const profiles = getProfiles();
  if (!profiles.some((x) => x.id === id)) return { ok: false, status: 404, error: '方案不存在: ' + id };
  saveProfiles(profiles.filter((x) => x.id !== id));
  const accounts = getAccounts();
  let affected = 0;
  for (const a of accounts) if (a.profileId === id) { a.profileId = 'default'; affected++; }
  if (affected) saveAccounts(accounts);
  return { ok: true, affectedAccounts: affected };
}
