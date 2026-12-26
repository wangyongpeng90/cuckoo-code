/**
 * [261226-cuko-gpt-embedded] 内置 ChatGPT Cuko API Provider 的主进程宿主
 *
 * 背景：wangtunan90/cuko-api-gpt 是一个独立的 Node 服务（CDP 驱动 Chrome 登录 chatgpt.com，
 * 把网页版聊天暴露成 Cuko API 的 Stateful Provider）。本模块把它作为「进程内服务」整合进 Cuckoo Code：
 *  - 数据目录放 <userData>/cuko-gpt（账号、配置方案、会话映射、日志），不写安装目录
 *  - 应用启动后按设置自动拉起（设置键 cukoGpt.enabled，默认开启），退出时停掉
 *  - 账号变化 / 服务启动后自动把账号同步成 Cuko 的一个 Provider（id = cuko-gpt），
 *    用户不用再手动填地址、拉模型
 *
 * 详细设计见 docs/requirements/261226-cuko-gpt-embedded.md
 */
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { APP_ROOT } from '../infra/paths.js';
import { nowLocalIso } from '../infra/time.js';
import { getSetting, setSetting } from './settings-store.js';
import { createCukoGptService } from './cuko-gpt/index.js';

const require = createRequire(import.meta.url);
const { app, shell } = require('electron');

/** 同步到 Cuko 的 Provider 固定 ID（重复同步只更新，不会重复添加） */
export const CUKO_GPT_PROVIDER_ID = 'cuko-gpt';
export const CUKO_GPT_PROVIDER_NAME = 'ChatGPT 网页版（内置）';

const SETTING_ENABLED = 'cukoGpt.enabled';

let service: any = null;

/** 内置服务的数据目录：<userData>/cuko-gpt */
export function getCukoGptDataDir(): string {
  return path.join(app.getPath('userData'), 'cuko-gpt');
}

/** 管理台页面路径：打包后在 resources/cuko-gpt/ui/index.html，开发时在仓库 resources/ 下 */
function resolveAdminHtmlPath(): string {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'cuko-gpt', 'ui', 'index.html') : '',
    path.join(APP_ROOT, 'resources', 'cuko-gpt', 'ui', 'index.html'),
  ];
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) { /* ignore */ }
  }
  return '';
}

/** 懒创建 service（数据目录 / 版本号在这里注入） */
export function getCukoGptService(): any {
  if (!service) {
    service = createCukoGptService({
      dataDir: getCukoGptDataDir(),
      version: app.getVersion(),
      adminHtmlPath: resolveAdminHtmlPath(),
    });
  }
  return service;
}

export function isCukoGptEnabled(): boolean {
  return getSetting(SETTING_ENABLED) !== '0';
}

/**
 * 把内置服务的账号同步成 Cuko 的一个 Provider（cuko-gpt）。
 * - Provider 不存在就创建（protocol = cuko，地址 = 内置服务当前地址）
 * - 账号 → 模型（id = modelId，name = displayName）；保留用户对模型的修改（user_meta）
 * - 账号被删掉，对应模型也删掉
 */
export async function syncProviderToCuko(): Promise<{ ok: boolean; error?: string; providerId: string; added: number; removed: number; total: number }> {
  const db = (globalThis as any).__globalDb;
  const base = { providerId: CUKO_GPT_PROVIDER_ID, added: 0, removed: 0, total: 0 };
  if (!db) return { ok: false, error: 'Database unavailable', ...base };
  const svc = getCukoGptService();
  const status = svc.getStatus();
  if (!status.running || !status.baseUrl) return { ok: false, error: '内置服务未运行', ...base };
  try {
    const listed = await svc.listAccounts();
    const accounts: any[] = (listed && listed.accounts) || [];
    const now = nowLocalIso();
    let added = 0;
    let removed = 0;
    db.exec('BEGIN');
    try {
      const existing = db.prepare('SELECT id FROM cuko_providers WHERE id = ?').get(CUKO_GPT_PROVIDER_ID);
      if (existing) {
        db.prepare('UPDATE cuko_providers SET name = ?, base_url = ?, protocol = ?, updated_at = ? WHERE id = ?')
          .run(CUKO_GPT_PROVIDER_NAME, status.baseUrl, 'cuko', now, CUKO_GPT_PROVIDER_ID);
      } else {
        db.prepare('INSERT INTO cuko_providers (id, name, base_url, api_key, protocol, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)')
          .run(CUKO_GPT_PROVIDER_ID, CUKO_GPT_PROVIDER_NAME, status.baseUrl, 'cuko', now, now);
      }
      const keep = new Set<string>();
      const findModel = db.prepare('SELECT model_id FROM cuko_models WHERE provider_id = ? AND model_id = ?');
      const insertModel = db.prepare('INSERT INTO cuko_models (provider_id, model_id, name, api_meta, user_meta, source, listed, created_at, updated_at) VALUES (?, ?, ?, NULL, NULL, ?, 1, ?, ?)');
      const updateModel = db.prepare('UPDATE cuko_models SET name = ?, listed = 1, updated_at = ? WHERE provider_id = ? AND model_id = ?');
      for (const a of accounts) {
        const id = String(a.modelId || '').trim();
        if (!id) continue;
        keep.add(id);
        const name = String(a.displayName || id).trim() || id;
        if (findModel.get(CUKO_GPT_PROVIDER_ID, id)) updateModel.run(name, now, CUKO_GPT_PROVIDER_ID, id);
        else { insertModel.run(CUKO_GPT_PROVIDER_ID, id, name, 'api', now, now); added++; }
      }
      const rows = db.prepare('SELECT model_id FROM cuko_models WHERE provider_id = ?').all(CUKO_GPT_PROVIDER_ID) as any[];
      const delModel = db.prepare('DELETE FROM cuko_models WHERE provider_id = ? AND model_id = ?');
      for (const r of rows) {
        if (!keep.has(r.model_id)) { delModel.run(CUKO_GPT_PROVIDER_ID, r.model_id); removed++; }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    }
    return { ok: true, providerId: CUKO_GPT_PROVIDER_ID, added, removed, total: accounts.length };
  } catch (err: any) {
    return { ok: false, error: (err && err.message) || String(err), ...base };
  }
}

/** 启动内置服务；成功后自动同步 Provider（失败只记日志，不影响服务本身） */
export async function startCukoGpt(): Promise<{ ok: boolean; port?: number; baseUrl?: string; error?: string }> {
  const svc = getCukoGptService();
  const r = await svc.start();
  if (!r.ok) return { ok: false, error: r.error || '启动失败' };
  try {
    const synced = await syncProviderToCuko();
    if (!synced.ok) console.warn('[cuko-gpt] 同步 Provider 失败:', synced.error);
  } catch (e: any) {
    console.warn('[cuko-gpt] 同步 Provider 异常:', (e && e.message) || e);
  }
  return { ok: true, port: r.port, baseUrl: 'http://127.0.0.1:' + r.port };
}

export async function stopCukoGpt(): Promise<{ ok: boolean }> {
  try { await getCukoGptService().stop(); } catch (_) { /* ignore */ }
  return { ok: true };
}

export async function restartCukoGpt(): Promise<{ ok: boolean; port?: number; baseUrl?: string; error?: string }> {
  await stopCukoGpt();
  return startCukoGpt();
}

/** 设置页开关：开启 = 启动并同步；关闭 = 停止服务（Provider 配置保留，模型不可用直到重新开启） */
export async function setCukoGptEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean; error?: string }> {
  setSetting(SETTING_ENABLED, enabled ? '1' : '0');
  if (enabled) {
    const r = await startCukoGpt();
    return { ok: r.ok, enabled: true, error: r.error };
  }
  await stopCukoGpt();
  return { ok: true, enabled: false };
}

/**
 * 修改端口（写 config.json）；服务在跑就重启，并重新同步 Provider 地址。
 * 新端口启动失败（被占用等）时自动回滚到原端口并恢复服务，避免服务停在不可用状态。
 */
export async function setCukoGptPort(port: number): Promise<{ ok: boolean; error?: string; port?: number }> {
  const svc = getCukoGptService();
  const wasRunning = !!svc.getStatus().running;
  const prevPort = svc.getRuntimeConfig().port;
  const w = svc.setPort(port);
  if (!w || !w.ok) return { ok: false, error: (w && w.error) || '保存端口失败' };
  if (wasRunning) {
    const r = await restartCukoGpt();
    if (!r.ok) {
      let rollbackNote = '';
      try {
        svc.setPort(prevPort);
        const back = await startCukoGpt();
        rollbackNote = back.ok ? '（已恢复原端口 ' + prevPort + '）' : '（恢复原端口也失败：' + (back.error || '未知错误') + '）';
      } catch (e: any) {
        rollbackNote = '（恢复原端口异常：' + ((e && e.message) || e) + '）';
      }
      return { ok: false, error: (r.error || '重启失败') + rollbackNote };
    }
  }
  return { ok: true, port: svc.getStatus().port };
}

/** 设置页状态快照 */
export function getCukoGptStatus(): any {
  const svc = getCukoGptService();
  const s = svc.getStatus();
  return {
    ...s,
    enabled: isCukoGptEnabled(),
    headless: svc.getRuntimeConfig().headless !== false,
    providerId: CUKO_GPT_PROVIDER_ID,
    providerName: CUKO_GPT_PROVIDER_NAME,
  };
}

/**
 * 切换浏览器运行方式：headless=true 后台无窗口（默认），false 显示窗口。
 * 写 config.json，对之后拉起的 Chrome 生效（已运行的实例不受影响；要登录点账号行的「显示窗口登录」）。
 */
export async function setCukoGptHeadless(headless: boolean): Promise<{ ok: boolean; headless?: boolean; error?: string }> {
  const svc = getCukoGptService();
  const w = svc.setBrowserHeadless(!!headless);
  if (!w || !w.ok) return { ok: false, error: (w && w.error) || '保存浏览器运行方式失败' };
  return { ok: true, headless: w.headless };
}

/** 用系统默认浏览器打开内置服务的管理台（http://127.0.0.1:<port>/） */
export async function openCukoGptAdmin(): Promise<{ ok: boolean; error?: string }> {
  const s = getCukoGptService().getStatus();
  if (!s.running || !s.baseUrl) return { ok: false, error: '内置服务未运行' };
  try {
    await shell.openExternal(s.baseUrl + '/');
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** 打开数据目录（排查问题看日志用） */
export async function openCukoGptDataDir(): Promise<{ ok: boolean; error?: string }> {
  try {
    const dir = getCukoGptService().getDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true };
  } catch (e: any) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** 应用启动时调用（app.whenReady 之后）：按设置自动拉起内置服务 */
export async function initCukoGpt(): Promise<void> {
  if (!isCukoGptEnabled()) {
    console.log('[cuko-gpt] 内置 ChatGPT 服务已在设置中关闭，跳过启动');
    return;
  }
  try {
    const r = await startCukoGpt();
    if (r.ok) console.log('[cuko-gpt] 内置 ChatGPT 服务已启动: ' + r.baseUrl);
    else console.warn('[cuko-gpt] 内置 ChatGPT 服务启动失败: ' + (r.error || '未知错误'));
  } catch (e: any) {
    console.warn('[cuko-gpt] 内置 ChatGPT 服务启动异常: ' + ((e && e.message) || e));
  }
}
