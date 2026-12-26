/**
 * [261226-cuko-gpt-embedded] 内置 ChatGPT Cuko API Provider 的 IPC 处理器
 *
 * 渲染进程（Cuko 窗口 / 主窗口的设置页）通过 preload 暴露的 window.cukoGptAPI 调用这里。
 * 所有 handler 统一返回 { ok, ... }，不向渲染进程抛异常。
 * 账号变化后会顺带把账号同步到 Cuko 的 Provider（cuko-gpt），用户无需手动拉模型。
 *
 * 详细设计见 docs/requirements/261226-cuko-gpt-embedded.md
 */
import { createRequire } from 'node:module';
import {
  getCukoGptService,
  getCukoGptStatus,
  setCukoGptEnabled,
  startCukoGpt,
  stopCukoGpt,
  restartCukoGpt,
  setCukoGptPort,
  setCukoGptHeadless,
  syncProviderToCuko,
  openCukoGptAdmin,
  openCukoGptDataDir,
} from '../cuko-gpt-host.js';

const require = createRequire(import.meta.url);
const { ipcMain } = require('electron');

function fail(e: any): { ok: false; error: string } {
  return { ok: false, error: (e && e.message) || String(e) };
}

/** 账号变化后同步 Provider（失败只返回提示，不影响账号操作本身） */
async function afterAccountsChanged(res: any): Promise<any> {
  if (res && res.ok) {
    try {
      const synced = await syncProviderToCuko();
      return { ...res, sync: synced };
    } catch (e: any) {
      return { ...res, sync: { ok: false, error: (e && e.message) || String(e) } };
    }
  }
  return res;
}

export function registerCukoGptIpc(): void {
  // ===== 服务生命周期 =====
  ipcMain.handle('cuko-gpt:get-status', () => {
    try { return { ok: true, ...getCukoGptStatus() }; } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:set-enabled', async (_event: any, enabled: boolean) => {
    try {
      const r = await setCukoGptEnabled(!!enabled);
      return { ...r, ...getCukoGptStatus() };
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:start', async () => {
    try {
      const r = await startCukoGpt();
      return { ...r, ...getCukoGptStatus() };
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:stop', async () => {
    try {
      await stopCukoGpt();
      return { ok: true, ...getCukoGptStatus() };
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:restart', async () => {
    try {
      const r = await restartCukoGpt();
      return { ...r, ...getCukoGptStatus() };
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:set-port', async (_event: any, port: number) => {
    try {
      const r = await setCukoGptPort(Number(port));
      return { ...r, ...getCukoGptStatus() };
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:set-headless', async (_event: any, headless: boolean) => {
    try {
      const r = await setCukoGptHeadless(!!headless);
      return { ...r, ...getCukoGptStatus() };
    } catch (e) { return fail(e); }
  });

  // ===== 账号管理 =====
  ipcMain.handle('cuko-gpt:list-accounts', async () => {
    try { return await getCukoGptService().listAccounts(); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:add-account', async (_event: any, data: any) => {
    try {
      const r = await getCukoGptService().createAccount(data || {});
      return await afterAccountsChanged(r);
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:update-account', async (_event: any, id: string, patch: any) => {
    try {
      const r = await getCukoGptService().updateAccount(String(id || ''), patch || {});
      return await afterAccountsChanged(r);
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:delete-account', async (_event: any, id: string, purge: boolean) => {
    try {
      const r = await getCukoGptService().deleteAccount(String(id || ''), !!purge);
      return await afterAccountsChanged(r);
    } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:open-account', async (_event: any, id: string) => {
    try { return await getCukoGptService().openAccount(String(id || '')); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:check-account', async (_event: any, id: string) => {
    try { return await getCukoGptService().checkAccount(String(id || '')); } catch (e) { return fail(e); }
  });

  // ===== 配置方案 =====
  ipcMain.handle('cuko-gpt:list-profiles', () => {
    try { return getCukoGptService().listProfiles(); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:create-profile', async (_event: any, data: any) => {
    try { return await getCukoGptService().createProfile(data || {}); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:update-profile', async (_event: any, id: string, data: any) => {
    try { return await getCukoGptService().updateProfile(String(id || ''), data || {}); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:delete-profile', async (_event: any, id: string) => {
    try { return await getCukoGptService().deleteProfile(String(id || '')); } catch (e) { return fail(e); }
  });

  // ===== 其它 =====
  ipcMain.handle('cuko-gpt:sync-provider', async () => {
    try { return await syncProviderToCuko(); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:open-admin', async () => {
    try { return await openCukoGptAdmin(); } catch (e) { return fail(e); }
  });

  ipcMain.handle('cuko-gpt:open-data-dir', async () => {
    try { return await openCukoGptDataDir(); } catch (e) { return fail(e); }
  });
}
