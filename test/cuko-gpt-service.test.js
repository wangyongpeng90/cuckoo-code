/**
 * [261226-cuko-gpt-embedded] 内置 ChatGPT Cuko API Provider 服务测试
 * 覆盖：服务启停 / 端口、账号与配置方案管理（HTTP 与 service 方法）、Cuko API 请求校验。
 * 不依赖 Chrome / ChatGPT：skipChrome 跳过拉起浏览器，只验证协议与状态机。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createCukoGptService } from '../src/app/cuko-gpt/index.js';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cuko-gpt-service-test-'));
let svc;
let base = '';

async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* ignore */ }
  return { status: res.status, json };
}

beforeAll(async () => {
  const adminHtmlPath = path.join(process.cwd(), 'resources', 'cuko-gpt', 'ui', 'index.html');
  svc = createCukoGptService({ dataDir: DATA_DIR, version: '9.9.9-test', port: 0, skipChrome: true, adminHtmlPath });
  const r = await svc.start();
  expect(r.ok).toBe(true);
  expect(r.port).toBeGreaterThan(0);
  base = 'http://127.0.0.1:' + r.port;
});

afterAll(async () => {
  if (svc) await svc.stop();
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

describe('服务生命周期与基础信息', () => {
  it('启动后状态正确，config.json 自动生成', () => {
    const st = svc.getStatus();
    expect(st.running).toBe(true);
    expect(st.baseUrl).toBe(base);
    expect(st.dataDir).toBe(DATA_DIR);
    expect(st.version).toBe('9.9.9-test');
    expect(fs.existsSync(path.join(DATA_DIR, 'config.json'))).toBe(true);
    expect(fs.existsSync(path.join(DATA_DIR, 'logs'))).toBe(true);
  });

  it('GET /api/info 返回实际监听端口与版本', async () => {
    const r = await api('GET', '/api/info');
    expect(r.status).toBe(200);
    expect(r.json.port).toBe(svc.getStatus().port);
    expect(r.json.baseUrl).toBe(base);
    expect(r.json.version).toBe('9.9.9-test');
  });

  it('GET / 返回管理台页面', async () => {
    const res = await fetch(base + '/');
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('cuko-api-gpt 管理台');
  });

  it('重复 start 幂等，stop 后状态为未运行', async () => {
    const again = await svc.start();
    expect(again.ok).toBe(true);
    expect(again.port).toBe(svc.getStatus().port);
    const stopped = await svc.stop();
    expect(stopped.ok).toBe(true);
    expect(svc.getStatus().running).toBe(false);
    const restarted = await svc.start();
    expect(restarted.ok).toBe(true);
    expect(restarted.port).toBeGreaterThan(0);
    base = 'http://127.0.0.1:' + restarted.port;
  });
});

describe('账号管理', () => {
  it('初始没有账号：/v1/models 为空数组', async () => {
    const r = await api('GET', '/v1/models');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ data: [] });
  });

  it('模型 ID 非法被拒绝', async () => {
    const r = await api('POST', '/api/accounts', { modelId: 'bad id!', displayName: 'x' });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('模型 ID');
  });

  it('添加账号：调试端口从 9333 自动递增，/v1/models 立即可见', async () => {
    const a = await api('POST', '/api/accounts', { modelId: 'gpt-main', displayName: 'GPT 主账号' });
    expect(a.status).toBe(200);
    expect(a.json.account.debugPort).toBe(9333);
    expect(a.json.account.profileId).toBe('default');

    const b = await api('POST', '/api/accounts', { modelId: 'gpt-alt' });
    expect(b.status).toBe(200);
    expect(b.json.account.debugPort).toBe(9334);
    expect(b.json.account.displayName).toBe('gpt-alt');

    const models = await api('GET', '/v1/models');
    expect(models.json.data).toEqual([
      { id: 'gpt-main', name: 'GPT 主账号' },
      { id: 'gpt-alt', name: 'gpt-alt' },
    ]);

    const list = await api('GET', '/api/accounts');
    expect(list.json.length).toBe(2);
    expect(list.json[0].status).toBe('offline'); // 测试里没起 Chrome
    expect(list.json[0].busy).toBe(false);
  });

  it('重复模型 ID 返回 409；不存在的配置方案返回 400', async () => {
    const dup = await api('POST', '/api/accounts', { modelId: 'gpt-main' });
    expect(dup.status).toBe(409);
    const badPf = await api('POST', '/api/accounts', { modelId: 'gpt-x', profileId: 'nope' });
    expect(badPf.status).toBe(400);
  });

  it('改名与切换配置方案；未知账号返回 404', async () => {
    const up = await api('PUT', '/api/accounts/gpt-main', { displayName: '新名字' });
    expect(up.status).toBe(200);
    expect(up.json.account.displayName).toBe('新名字');

    const miss = await api('PUT', '/api/accounts/nope', { displayName: 'x' });
    expect(miss.status).toBe(404);

    const models = await api('GET', '/v1/models');
    expect(models.json.data[0]).toEqual({ id: 'gpt-main', name: '新名字' });
  });

  it('打开 / 检查不存在的账号返回 404；检查离线账号返回 error 状态', async () => {
    const open = await api('POST', '/api/accounts/nope/open');
    expect(open.status).toBe(404);
    const healthMiss = await api('GET', '/api/accounts/nope/health');
    expect(healthMiss.status).toBe(404);

    const health = await api('GET', '/api/accounts/gpt-main/health');
    expect(health.status).toBe(200);
    expect(health.json.state).toBe('error');
    expect(typeof health.json.message).toBe('string');
    expect(typeof health.json.checkedAt).toBe('number');
  });

  it('删除账号（保留登录数据）', async () => {
    const del = await api('DELETE', '/api/accounts/gpt-alt');
    expect(del.status).toBe(200);
    expect(del.json.purged).toBe(false);
    const models = await api('GET', '/v1/models');
    expect(models.json.data.map((m) => m.id)).toEqual(['gpt-main']);
  });

  it('删除账号（连同登录数据目录）', async () => {
    const dir = path.join(DATA_DIR, 'profiles', 'gpt-main');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'marker.txt'), 'x');
    const del = await api('DELETE', '/api/accounts/gpt-main?purge=1');
    expect(del.status).toBe(200);
    expect(del.json.purged).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    const models = await api('GET', '/v1/models');
    expect(models.json.data).toEqual([]);
  });

  it('调试端口被其它程序占用时自动跳过，避免新账号 Chrome 起不来', async () => {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(9333, '127.0.0.1', resolve);
    });
    try {
      const r = await api('POST', '/api/accounts', { modelId: 'gpt-port' });
      expect(r.status).toBe(200);
      expect(r.json.account.debugPort).toBe(9334);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
      await api('DELETE', '/api/accounts/gpt-port?purge=1');
    }
  });
});

describe('配置方案', () => {
  it('默认方案只读，不可改不可删', async () => {
    const list = await api('GET', '/api/profiles');
    expect(list.json.default.id).toBe('default');
    expect(list.json.default.values.targetUrl).toBe('https://chatgpt.com/');
    expect(list.json.labels.chromePath).toContain('Chrome');

    const put = await api('PUT', '/api/profiles/default', { name: 'x' });
    expect(put.status).toBe(403);
    const del = await api('DELETE', '/api/profiles/default');
    expect(del.status).toBe(403);
  });

  it('新建 / 修改 / 删除方案；删除后使用它的账号回退到默认方案', async () => {
    const created = await api('POST', '/api/profiles', { name: '慢速网络' });
    expect(created.status).toBe(200);
    const pid = created.json.id;
    expect(pid).toMatch(/^p_/);
    expect(created.json.values.requestTimeoutSec).toBe(600);

    // 校验：非法值被拒绝
    const bad = await api('PUT', '/api/profiles/' + pid, { values: { requestTimeoutSec: -1 } });
    expect(bad.status).toBe(400);

    const ok = await api('PUT', '/api/profiles/' + pid, { name: '慢速网络2', values: { requestTimeoutSec: 900, preEnterWaitMinSec: 1, preEnterWaitMaxSec: 1 } });
    expect(ok.status).toBe(200);
    expect(ok.json.name).toBe('慢速网络2');
    expect(ok.json.values.requestTimeoutSec).toBe(900);

    // 账号绑定到新方案
    await api('POST', '/api/accounts', { modelId: 'gpt-pf', profileId: pid });
    const list = await api('GET', '/api/accounts');
    expect(list.json[0].profileName).toBe('慢速网络2');

    // 删除方案 → 账号回退默认
    const del = await api('DELETE', '/api/profiles/' + pid);
    expect(del.status).toBe(200);
    expect(del.json.affectedAccounts).toBe(1);
    const after = await api('GET', '/api/accounts');
    expect(after.json[0].profileId).toBe('default');
    expect(after.json[0].profileName).toBe('默认方案');
  });
});

describe('POST /v1/responses 请求校验（不触达 Chrome）', () => {
  const post = (body) => api('POST', '/v1/responses', body);

  it('缺必填字段 → 400 invalid_request', async () => {
    const r = await post({ model: 'gpt-main' });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('invalid_request');
  });

  it('type 非法 → 400', async () => {
    const r = await post({ model: 'x', cuckSessionId: 'c', requestId: 'r', type: 'weird', input: [{ type: 'text', text: 'hi' }] });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('invalid_request');
  });

  it('compress 请求带 providerSessionId → 400', async () => {
    const r = await post({ model: 'x', cuckSessionId: 'c', requestId: 'r', type: 'compress', providerSessionId: 'p', input: [{ type: 'text', text: 'hi' }] });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain('compress');
  });

  it('文件输入 → 400（当前 Provider 版本不支持）', async () => {
    const r = await post({ model: 'x', cuckSessionId: 'c', requestId: 'r', input: [{ type: 'file', filename: 'a.pdf', mimeType: 'application/pdf', data: 'AAAA' }] });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain('文件');
  });

  it('空文本 → 400', async () => {
    const r = await post({ model: 'x', cuckSessionId: 'c', requestId: 'r', input: [{ type: 'text', text: '   ' }] });
    expect(r.status).toBe(400);
  });

  it('不存在的 providerSessionId → 400', async () => {
    const r = await post({ model: 'x', cuckSessionId: 'c', requestId: 'r', providerSessionId: 'nope', input: [{ type: 'text', text: 'hi' }] });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain('providerSessionId');
  });

  it('未知模型 → 400 Model not found', async () => {
    const r = await post({ model: 'no-such-model', cuckSessionId: 'c', requestId: 'r', input: [{ type: 'text', text: 'hi' }] });
    expect(r.status).toBe(400);
    expect(r.json.message).toContain('Model not found');
  });

  it('请求体不是 JSON → 400', async () => {
    const res = await fetch(base + '/v1/responses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
    expect(res.status).toBe(400);
    const j = await res.json();
    expect(j.code).toBe('invalid_request');
  });
});

describe('本机来源校验（防止任意网页调用本地服务）', () => {
  it('跨站 Origin 的读写请求都被拒绝', async () => {
    const get = await fetch(base + '/api/accounts', { headers: { Origin: 'https://evil.example' } });
    expect(get.status).toBe(403);
    const post = await fetch(base + '/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ modelId: 'evil' }),
    });
    expect(post.status).toBe(403);
    const models = await fetch(base + '/v1/models', { headers: { Origin: 'https://evil.example' } });
    expect(models.status).toBe(403);
  });

  it('同源 Origin 与无 Origin（Cuko 主进程请求）正常放行', async () => {
    const same = await fetch(base + '/api/info', { headers: { Origin: base } });
    expect(same.status).toBe(200);
    const noOrigin = await fetch(base + '/api/info');
    expect(noOrigin.status).toBe(200);
  });
});
