/**
 * [261205-r3qb6b-cuko-anthropic] 运行器 Anthropic 协议集成测试
 * 本地起一个假的 Anthropic Messages 服务 + 内存数据库，跑真实的 cuko-runner（不 mock 内部模块）。
 * 覆盖：前缀不变的多轮重放、缓存断点、认证头、工具循环、529 自动重试、401 不重试且不进历史、停止保留已输出部分。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import Module from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

process.env.CUCKOO_HOME = os.tmpdir() + '/cuko-runner-anthropic-test-' + process.pid;
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cuko-runner-anthropic-test-ud-'));

// 外部边界替身：运行器 → prompt-builder → mcp/client → infra/paths 加载时会取 electron app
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
  BrowserWindow: { fromWebContents: () => null, fromId: () => null, getAllWindows: () => [] },
  ipcMain: { handle() {}, on() {}, removeHandler() {} },
  shell: { openPath: async () => '' },
  dialog: {},
};
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return realLoad.call(this, request, ...rest);
};

let startCukoRun;
let cancelCukoRun;
let subscribeCukoRuns;

const FENCE = String.fromCharCode(96).repeat(3);
const ev = (type, obj) => 'event: ' + type + '\ndata: ' + JSON.stringify(obj) + '\n\n';

function sendText(res, text, usage) {
  const u = usage || {};
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(ev('message_start', { type: 'message_start', message: { id: 'msg_test', usage: { input_tokens: u.input_tokens ?? 10, output_tokens: 1, ...(u.cache_read_input_tokens ? { cache_read_input_tokens: u.cache_read_input_tokens } : {}), ...(u.cache_creation_input_tokens ? { cache_creation_input_tokens: u.cache_creation_input_tokens } : {}) } } }));
  res.write(ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  if (text) res.write(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }));
  res.write(ev('content_block_stop', { type: 'content_block_stop', index: 0 }));
  res.write(ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: u.output_tokens ?? 5 } }));
  res.write(ev('message_stop', { type: 'message_stop' }));
  res.end();
}

const DDL = [
  'CREATE TABLE cuko_providers (id TEXT PRIMARY KEY, name TEXT, base_url TEXT, api_key TEXT, protocol TEXT, auth_mode TEXT, created_at TEXT, updated_at TEXT, extra_params TEXT, reasoning_field TEXT, disable_reasoning_params TEXT)',
  'CREATE TABLE cuko_models (provider_id TEXT, model_id TEXT, name TEXT, created_at TEXT, updated_at TEXT, api_meta TEXT, user_meta TEXT, source TEXT, listed INTEGER, PRIMARY KEY (provider_id, model_id))',
  'CREATE TABLE cuko_sessions (id TEXT PRIMARY KEY, title TEXT, provider_session_id TEXT, provider_id TEXT, model_id TEXT, project_dir TEXT, system_prompt TEXT, created_at TEXT, updated_at TEXT, archived INTEGER DEFAULT 0, reasoning_effort TEXT)',
  'CREATE TABLE cuko_messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, think TEXT, usage_json TEXT, created_at TEXT, sent_role TEXT, sent_text TEXT, sent_attachments TEXT)',
  'CREATE TABLE cuko_workspaces (path TEXT PRIMARY KEY, name TEXT, created_at TEXT, archived INTEGER DEFAULT 0)',
];

let server;
let db;
const requests = [];
let handlers = [];
const events = [];
const openResponses = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('等待超时');
    await sleep(20);
  }
}

beforeAll(async () => {
  ({ startCukoRun, cancelCukoRun, subscribeCukoRuns } = await import('../src/app/cuko-runner.js'));
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = raw;
      try { body = JSON.parse(raw); } catch { /* 保留原文 */ }
      requests.push({ url: req.url, headers: req.headers, body });
      const h = handlers.shift();
      if (h) h(res);
      else sendText(res, 'fallback');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  db = new DatabaseSync(':memory:');
  for (const sql of DDL) db.exec(sql);
  db.prepare('INSERT INTO cuko_providers (id, name, base_url, api_key, protocol, auth_mode) VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'fake', baseUrl, 'k-test', 'anthropic', 'both');
  db.prepare('INSERT INTO cuko_models (provider_id, model_id, name) VALUES (?, ?, ?)').run('p1', 'm1', 'm1');
  globalThis.__globalDb = db;

  subscribeCukoRuns({ send: (_channel, ev) => events.push(ev), isDestroyed: () => false, once() {} });
});

afterAll(async () => {
  for (const res of openResponses) { try { res.end(); } catch { /* ignore */ } }
  if (server) {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  delete globalThis.__globalDb;
  Module._load = realLoad;
  fs.rmSync(USER_DATA, { recursive: true, force: true });
});

beforeEach(() => {
  requests.length = 0;
  handlers = [];
});

function newSession() {
  const id = randomUUID();
  db.prepare('INSERT INTO cuko_sessions (id, title, provider_id, model_id, project_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'test', 'p1', 'm1', null, '2026-12-05T00:00:00+08:00', '2026-12-05T00:00:00+08:00');
  return id;
}

async function startTurn(sessionId, text) {
  const r = await startCukoRun({ sessionId, input: [{ type: 'text', text }], userMessage: { id: randomUUID(), content: text } });
  expect(r).toMatchObject({ success: true });
  return r.runId;
}

async function runTurn(sessionId, text) {
  const runId = await startTurn(sessionId, text);
  return waitFor(() => events.find((e) => e.type === 'run-complete' && e.runId === runId));
}

const rowsOf = (sid) => db.prepare("SELECT role, content, sent_role, sent_text, usage_json FROM cuko_messages WHERE session_id = ? AND role != 'system' ORDER BY rowid ASC").all(sid);
const userText = (content) => {
  const c = String(content);
  const i = c.lastIndexOf('\n\n---\n\n');
  return i >= 0 ? c.slice(i + 7) : c;
};
const msgText = (m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n\n'));
const hasCache = (m) => Array.isArray(m.content) && m.content.some((b) => b.cache_control);

describe('cuko-runner：Anthropic 协议', () => {
  it('两轮对话：地址补 /v1、双认证头、缓存断点、前缀不变、用量落库', async () => {
    const sid = newSession();
    handlers = [
      (res) => sendText(res, '你好', { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 6 }),
      (res) => sendText(res, '再见', { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 16 }),
    ];
    expect((await runTurn(sid, 'hi')).status).toBe('complete');
    expect((await runTurn(sid, 'again')).status).toBe('complete');

    expect(requests).toHaveLength(2);
    const [a, b] = requests;
    expect(a.url).toBe('/v1/messages');
    expect(a.headers['x-api-key']).toBe('k-test');
    expect(a.headers.authorization).toBe('Bearer k-test');
    expect(a.headers['anthropic-version']).toBe('2023-06-01');
    expect(a.body).toMatchObject({ model: 'm1', stream: true, max_tokens: 8192 });
    expect(a.body.system).toBeUndefined();
    expect(a.body.thinking).toBeUndefined();

    expect(a.body.messages).toHaveLength(1);
    expect(a.body.messages[0].role).toBe('user');
    expect(userText(msgText(a.body.messages[0]))).toBe('hi');
    expect(hasCache(a.body.messages[0])).toBe(true);

    expect(b.body.messages).toHaveLength(3);
    expect(b.body.messages[0]).toEqual(a.body.messages[0]);
    expect(msgText(b.body.messages[1])).toBe('你好');
    expect(msgText(b.body.messages[2])).toBe('again');
    expect(hasCache(b.body.messages[2])).toBe(true);
    expect(b.body.messages.filter(hasCache)).toHaveLength(2);

    const rows = rowsOf(sid);
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const usage = JSON.parse(rows[3].usage_json);
    expect(usage).toMatchObject({ cache_read_tokens: 16, cache_miss_tokens: 20, input_tokens: 36 });
    expect(rows[3].sent_text).toBe('再见');
  }, 20000);

  it('工具循环：回复带 cuckoo 代码块时执行，结果以 user 消息重放', async () => {
    const sid = newSession();
    const reply = '先跑一下\n' + FENCE + 'cuckoo\nlog("tool-ok")\n' + FENCE;
    handlers = [(res) => sendText(res, reply), (res) => sendText(res, '完成')];
    expect((await runTurn(sid, 'hi')).status).toBe('complete');

    expect(requests).toHaveLength(2);
    const msgs = requests[1].body.messages;
    expect(msgs).toHaveLength(3);
    expect(msgText(msgs[1])).toBe(reply);
    expect(msgs[2].role).toBe('user');
    expect(/tool-ok|错误原因/.test(msgText(msgs[2]))).toBe(true);

    const rows = rowsOf(sid);
    expect(rows.map((r) => r.sent_role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  }, 60000);

  it('529 overloaded：自动重试，两次请求体完全一样', async () => {
    const sid = newSession();
    handlers = [
      (res) => { res.writeHead(529, { 'Content-Type': 'application/json' }); res.end('{"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}'); },
      (res) => sendText(res, 'ok'),
    ];
    expect((await runTurn(sid, 'hi')).status).toBe('complete');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].body)).toBe(JSON.stringify(requests[0].body));
    expect(events.some((e) => e.type === 'round-retry' && e.sessionId === sid && e.attempt === 1)).toBe(true);
    expect(rowsOf(sid).at(-1)).toMatchObject({ sent_role: 'assistant', sent_text: 'ok' });
  }, 20000);

  it('401 authentication_error：不重试、这一轮不进历史', async () => {
    const sid = newSession();
    handlers = [(res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'); }];
    const done = await runTurn(sid, 'hi');
    expect(done.status).toBe('error');
    expect(String(done.error)).toContain('认证失败');
    expect(requests).toHaveLength(1);
    expect(rowsOf(sid).at(-1)).toMatchObject({ role: 'assistant', sent_role: 'none', sent_text: null });

    handlers = [(res) => sendText(res, 'ok')];
    expect((await runTurn(sid, 'again')).status).toBe('complete');
    expect(requests[1].body.messages).toHaveLength(1);
    expect(userText(msgText(requests[1].body.messages[0]))).toBe('hi\n\nagain');
  }, 20000);

  it('用户停止：状态为已停止，已输出部分进历史', async () => {
    const sid = newSession();
    handlers = [(res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(ev('message_start', { type: 'message_start', message: { id: 'msg', usage: { input_tokens: 3, output_tokens: 1 } } }));
      res.write(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }));
      openResponses.push(res);
    }];
    const runId = await startTurn(sid, 'hi');
    await waitFor(() => events.find((e) => e.type === 'delta' && e.sessionId === sid && e.delta === 'partial'));
    expect(cancelCukoRun(sid)).toMatchObject({ success: true });
    const done = await waitFor(() => events.find((e) => e.type === 'run-complete' && e.runId === runId));
    expect(done.status).toBe('cancelled');
    expect(rowsOf(sid).at(-1)).toMatchObject({ role: 'assistant', sent_role: 'assistant', sent_text: 'partial' });
  }, 20000);
});
