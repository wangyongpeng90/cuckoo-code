import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { providerIdFromUrl } from '../src/app/cli-server.js';
import { saveProvider, mergeListedModels, setActiveIfNone } from '../src/app/cuko-provider-store.js';

// [261201-m7x2qd-cuko-cli-provider] Provider 写库与 CLI 参数归一

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE cuko_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, api_key TEXT, protocol TEXT DEFAULT 'cuko', extra_params TEXT, reasoning_field TEXT, disable_reasoning_params TEXT, created_at TEXT, updated_at TEXT)");
  db.exec('CREATE TABLE cuko_models (provider_id TEXT NOT NULL, model_id TEXT NOT NULL, name TEXT NOT NULL, api_meta TEXT, user_meta TEXT, source TEXT DEFAULT \'api\', listed INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT, PRIMARY KEY (provider_id, model_id))');
  db.exec('CREATE TABLE cuko_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return db;
}

function providerRow(db, id) {
  return db.prepare('SELECT * FROM cuko_providers WHERE id = ?').get(id);
}

function modelRows(db, id) {
  return db.prepare('SELECT * FROM cuko_models WHERE provider_id = ? ORDER BY model_id').all(id);
}

function listed(id, extra) {
  return Object.assign({ id }, extra || {});
}

describe('providerIdFromUrl', () => {
  it('host:port 归一化成稳定 id', () => {
    expect(providerIdFromUrl('http://127.0.0.1:8787')).toBe('127-0-0-1-8787');
    expect(providerIdFromUrl('http://127.0.0.1:8787/')).toBe('127-0-0-1-8787');
    expect(providerIdFromUrl('https://api.example.com/v1')).toBe('api-example-com');
  });

  it('地址非法时退回原始字符串，不抛异常', () => {
    expect(providerIdFromUrl('not a url')).toBe('not-a-url');
    expect(providerIdFromUrl('')).toBe('provider');
  });
});

describe('saveProvider', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('首次写入：Provider 与模型都入库，user_meta 原样保留', async () => {
    const r = await saveProvider(db, {
      id: 'p1', name: 'Capy', baseUrl: 'http://127.0.0.1:8787', protocol: 'openai',
      models: [{ id: 'm1', name: 'M1', apiMeta: { contextWindow: 1000 }, userMeta: { maxTokens: 64 } }],
    });
    expect(r.success).toBe(true);
    expect(providerRow(db, 'p1').protocol).toBe('openai');
    const rows = modelRows(db, 'p1');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].user_meta).maxTokens).toBe(64);
  });

  it('二次写入不带 apiKey：已存的密钥不被清掉', async () => {
    db.prepare('INSERT INTO cuko_providers (id, name, base_url, api_key) VALUES (?, ?, ?, ?)').run('p1', 'Old', 'http://x', 'enc1$keepme');
    const r = await saveProvider(db, { id: 'p1', name: 'New', baseUrl: 'http://x' });
    expect(r.success).toBe(true);
    expect(providerRow(db, 'p1').api_key).toBe('enc1$keepme');
    expect(providerRow(db, 'p1').name).toBe('New');
  });

  it('模型表单删掉的模型，库里也删掉', async () => {
    await saveProvider(db, { id: 'p1', name: 'Capy', baseUrl: 'http://x', models: [{ id: 'm1' }, { id: 'm2' }] });
    await saveProvider(db, { id: 'p1', name: 'Capy', baseUrl: 'http://x', models: [{ id: 'm2' }] });
    expect(modelRows(db, 'p1').map((m) => m.model_id)).toEqual(['m2']);
  });

  it('失败路径：模型 ID 重复直接拒绝', async () => {
    const r = await saveProvider(db, { id: 'p1', name: 'Capy', baseUrl: 'http://x', models: [{ id: 'm1' }, { id: 'm1' }] });
    expect(r.success).toBe(false);
    expect(r.error).toContain('模型 ID 重复');
    expect(providerRow(db, 'p1')).toBeUndefined();
  });

  it('失败路径：额外参数不是 JSON 对象时拒绝', async () => {
    const r = await saveProvider(db, { id: 'p1', name: 'Capy', baseUrl: 'http://x', extraParams: '{bad' });
    expect(r.success).toBe(false);
    expect(r.error).toContain('额外请求参数');
  });

  it('失败路径：缺 id 时拒绝', async () => {
    const r = await saveProvider(db, { name: 'Capy', baseUrl: 'http://x' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('缺少 Provider ID');
  });
});

describe('mergeListedModels', () => {
  it('接口没返回的模型标 listed=0，用户改动不被覆盖', async () => {
    const db = makeDb();
    await saveProvider(db, { id: 'p1', name: 'Capy', baseUrl: 'http://x', models: [{ id: 'keep', userMeta: { maxTokens: 9 } }, { id: 'gone' }] });
    mergeListedModels(db, 'p1', [listed('keep', { contextWindow: 2048 })]);
    const rows = modelRows(db, 'p1');
    const keep = rows.find((m) => m.model_id === 'keep');
    const gone = rows.find((m) => m.model_id === 'gone');
    expect(keep.listed).toBe(1);
    expect(JSON.parse(keep.api_meta).contextWindow).toBe(2048);
    expect(JSON.parse(keep.user_meta).maxTokens).toBe(9);
    expect(gone.listed).toBe(0);
  });

  it('新模型按接口信息入库', async () => {
    const db = makeDb();
    await saveProvider(db, { id: 'p1', name: 'Capy', baseUrl: 'http://x' });
    mergeListedModels(db, 'p1', [listed('brand-new', { name: 'BN', maxOutputTokens: 128 })]);
    const row = modelRows(db, 'p1')[0];
    expect(row.name).toBe('BN');
    expect(JSON.parse(row.api_meta).maxTokens).toBe(128);
  });
});

describe('setActiveIfNone', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('没有选中过时写入默认模型', () => {
    expect(setActiveIfNone(db, 'p1', 'm1')).toBe(true);
    const rows = db.prepare('SELECT key, value FROM cuko_config').all();
    const map = {};
    for (const r of rows) map[r.key] = r.value;
    expect(map.active_provider).toBe('p1');
    expect(map.active_model).toBe('m1');
  });

  it('已经有 active 时不覆盖', () => {
    db.prepare('INSERT INTO cuko_config (key, value) VALUES (?, ?)').run('active_provider', 'old');
    db.prepare('INSERT INTO cuko_config (key, value) VALUES (?, ?)').run('active_model', 'old-m');
    expect(setActiveIfNone(db, 'p1', 'm1')).toBe(false);
    expect(db.prepare("SELECT value FROM cuko_config WHERE key = 'active_provider'").get().value).toBe('old');
  });
});
