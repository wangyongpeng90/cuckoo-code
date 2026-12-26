/**
 * [261226-cuko-gpt-embedded] 主进程宿主（cuko-gpt-host）测试
 * 用内存数据库 + 临时 userData + electron 替身，验证：
 *  - 服务启停 / 开关 / 端口切换
 *  - 账号自动同步成 Cuko Provider（新增 / 更新 / 删除模型，重复同步幂等）
 *  - 关闭服务后 Provider 配置保留、重启后地址更新
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import Module from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cuko-gpt-host-test-'));

const realLoad = Module._load;
const electronStub = {
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => USER_DATA,
    getVersion: () => '0.0.0-test',
    on() {},
    once() {},
  },
  ipcMain: { handle() {}, on() {}, removeHandler() {} },
  shell: { openExternal: async () => {}, openPath: async () => '' },
  BrowserWindow: { fromWebContents: () => null, fromId: () => null, getAllWindows: () => [] },
};
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return realLoad.call(this, request, ...rest);
};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

let host;
let db;

beforeAll(async () => {
  const port = await getFreePort();
  process.env.CUKO_HTTP_PORT = String(port); // 让内置服务监听这个空闲端口（避免撞 3001）
  db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE cuko_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, api_key TEXT, protocol TEXT DEFAULT 'cuko', extra_params TEXT, reasoning_field TEXT, disable_reasoning_params TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE cuko_models (provider_id TEXT NOT NULL, model_id TEXT NOT NULL, name TEXT NOT NULL, api_meta TEXT, user_meta TEXT, source TEXT DEFAULT 'api', listed INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT, PRIMARY KEY (provider_id, model_id));
  `);
  globalThis.__globalDb = db;
  host = await import('../src/app/cuko-gpt-host.js');
  const { initSettingsStore } = await import('../src/app/settings-store.js');
  initSettingsStore(db);
});

afterAll(async () => {
  try { await host.stopCukoGpt(); } catch (_) { /* ignore */ }
  delete globalThis.__globalDb;
  try { fs.rmSync(USER_DATA, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

const providerRow = () => db.prepare('SELECT * FROM cuko_providers WHERE id = ?').get('cuko-gpt');
const modelRows = () => db.prepare('SELECT model_id, name, listed FROM cuko_models WHERE provider_id = ? ORDER BY rowid').all('cuko-gpt');

describe('内置 ChatGPT 服务宿主', () => {
  it('默认启用、未启动；数据目录在 userData/cuko-gpt 下', () => {
    const st = host.getCukoGptStatus();
    expect(st.enabled).toBe(true);
    expect(st.running).toBe(false);
    expect(st.dataDir).toBe(path.join(USER_DATA, 'cuko-gpt'));
    expect(st.providerId).toBe('cuko-gpt');
  });

  it('开启后启动服务，并自动创建 Cuko Provider（protocol=cuko，地址=内置服务）', async () => {
    const r = await host.setCukoGptEnabled(true);
    expect(r.ok).toBe(true);
    expect(r.enabled).toBe(true);
    const st = host.getCukoGptStatus();
    expect(st.running).toBe(true);
    expect(st.port).toBe(Number(process.env.CUKO_HTTP_PORT));
    expect(st.baseUrl).toBe('http://127.0.0.1:' + st.port);

    const p = providerRow();
    expect(p).toBeTruthy();
    expect(p.protocol).toBe('cuko');
    expect(p.base_url).toBe(st.baseUrl);
    expect(p.name).toBe('ChatGPT 网页版（内置）');
    expect(modelRows()).toEqual([]);

    // 真的能访问：/v1/models 返回空数组
    const res = await fetch(st.baseUrl + '/v1/models');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
  });

  it('账号 → 模型自动同步（新增 / 改名 / 删除）', async () => {
    const svc = host.getCukoGptService();
    const a = await svc.createAccount({ modelId: 'gpt-main', displayName: 'GPT 主账号' });
    expect(a.ok).toBe(true);
    let sync = await host.syncProviderToCuko();
    expect(sync.ok).toBe(true);
    expect(sync.added).toBe(1);
    expect(sync.total).toBe(1);
    expect(modelRows()).toEqual([{ model_id: 'gpt-main', name: 'GPT 主账号', listed: 1 }]);

    // 再加一个 + 改第一个的名字
    await svc.createAccount({ modelId: 'gpt-alt', displayName: '备用' });
    await svc.updateAccount('gpt-main', { displayName: '主账号改名' });
    sync = await host.syncProviderToCuko();
    expect(sync.added).toBe(1);
    expect(sync.total).toBe(2);
    expect(modelRows()).toEqual([
      { model_id: 'gpt-main', name: '主账号改名', listed: 1 },
      { model_id: 'gpt-alt', name: '备用', listed: 1 },
    ]);

    // 重复同步幂等
    const again = await host.syncProviderToCuko();
    expect(again.added).toBe(0);
    expect(again.removed).toBe(0);
    expect(modelRows().length).toBe(2);

    // 删除账号 → 对应模型移除
    await svc.deleteAccount('gpt-alt', false);
    sync = await host.syncProviderToCuko();
    expect(sync.removed).toBe(1);
    expect(modelRows()).toEqual([{ model_id: 'gpt-main', name: '主账号改名', listed: 1 }]);
  });

  it('改端口：写 config.json 并重启，Provider 地址跟着更新', async () => {
    const oldPort = host.getCukoGptStatus().port;
    const newPort = await getFreePort();
    // 环境变量优先级高于 config.json，这里先撤掉才能让新端口生效
    delete process.env.CUKO_HTTP_PORT;
    const r = await host.setCukoGptPort(newPort);
    expect(r.ok).toBe(true);
    const st = host.getCukoGptStatus();
    expect(st.running).toBe(true);
    expect(st.port).toBe(newPort);
    expect(st.port).not.toBe(oldPort);
    expect(providerRow().base_url).toBe('http://127.0.0.1:' + newPort);
    const res = await fetch(st.baseUrl + '/v1/models');
    expect(res.status).toBe(200);
  });

  it('非法端口被拒绝，不影响正在运行的服务', async () => {
    const before = host.getCukoGptStatus();
    const r = await host.setCukoGptPort(99999);
    expect(r.ok).toBe(false);
    expect(host.getCukoGptStatus().running).toBe(true);
    expect(host.getCukoGptStatus().port).toBe(before.port);
  });

  it('新端口被占用：自动回滚原端口并恢复服务', async () => {
    const before = host.getCukoGptStatus();
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const busyPort = blocker.address().port;
    try {
      const r = await host.setCukoGptPort(busyPort);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('已恢复原端口');
      const st = host.getCukoGptStatus();
      expect(st.running).toBe(true);
      expect(st.port).toBe(before.port);
      expect(providerRow().base_url).toBe(before.baseUrl);
      const res = await fetch(st.baseUrl + '/v1/models');
      expect(res.status).toBe(200);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('关闭：服务停止，Provider 与模型保留', async () => {
    const r = await host.setCukoGptEnabled(false);
    expect(r.ok).toBe(true);
    const st = host.getCukoGptStatus();
    expect(st.enabled).toBe(false);
    expect(st.running).toBe(false);
    expect(providerRow()).toBeTruthy();
    expect(modelRows().length).toBe(1);
  });

  it('关闭状态下 initCukoGpt 不会拉起服务；重新开启后恢复', async () => {
    await host.initCukoGpt();
    expect(host.getCukoGptStatus().running).toBe(false);
    const r = await host.setCukoGptEnabled(true);
    expect(r.ok).toBe(true);
    expect(host.getCukoGptStatus().running).toBe(true);
    expect(modelRows().length).toBe(1);
  });
});
