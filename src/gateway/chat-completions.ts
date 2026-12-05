/**
 * [261202-cedcea] Chat Completions API 版免费模型网关（多账号）。
 *
 * Cuko 把 OpenAI 协议请求发到 /chat-completions/v1/...，这里按「别名/模型 id」路由到对应账号，
 * 补设备签名头与 Authorization: Bearer <csk> 后转发到该账号的上游网关，SSE 原样透传。
 * rest 形如 /models、/chat/completions（不带 /v1）。
 *
 * 目前只有 croli 一家上游；以后接别的 OpenAI 兼容上游，在这里按别名再分一层即可。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listCroliAccounts, getAccountCsk, signHeaders, invalidateCsk } from '../app/croli-account.js';
import type { CroliAccount } from '../app/croli-account.js';
import { GATEWAY_ERRORS, errorBody } from './errors.js';
import { glog } from './backends/capy/log.js';

const MODEL_TTL_MS = 300000;
const modelCache = new Map<string, { at: number; models: any[] }>();

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readRaw(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 每个账号的模型目录缓存 5 分钟：一次对话不该顺带打一次 /models。 */
async function accountModels(account: CroliAccount): Promise<any[]> {
  const hit = modelCache.get(account.id);
  if (hit && Date.now() - hit.at < MODEL_TTL_MS) return hit.models;
  const csk = await getAccountCsk(account);
  const r = await fetch(csk.baseUrl + '/models', {
    headers: {
      ...signHeaders('GET', '/v1/models', Buffer.alloc(0), csk),
      Accept: 'application/json',
      Authorization: 'Bearer ' + csk.sk,
    },
  });
  const text = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 120));
  let json: any;
  try { json = JSON.parse(text); } catch { throw new Error('模型目录返回不是 JSON'); }
  const models = Array.isArray(json?.data) ? json.data : [];
  modelCache.set(account.id, { at: Date.now(), models });
  return models;
}

async function forward(
  account: CroliAccount,
  method: string,
  rest: string,
  body: Buffer,
  accept: string,
  contentType: string,
  extra: Record<string, string>,
): Promise<Response> {
  const csk = await getAccountCsk(account);
  const headers: Record<string, string> = {
    ...signHeaders(method, '/v1' + rest, body, csk),
    ...extra,
    Accept: accept,
    Authorization: 'Bearer ' + csk.sk,
  };
  if (body.length > 0) headers['content-type'] = contentType;
  return fetch(csk.baseUrl + rest, { method, headers, body: body.length > 0 ? new Uint8Array(body) : undefined });
}

export async function handleChatCompletions(req: IncomingMessage, res: ServerResponse, rest: string): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRaw(req);
  const accounts = listCroliAccounts();
  if (accounts.length === 0) {
    sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, '还没有账号：打开「获取免费模型」→ Chat Completions API → 登录'));
    return;
  }

  if (method === 'GET' && rest === '/models') {
    const data: any[] = [];
    const errors: string[] = [];
    for (const account of accounts) {
      try {
        const models = await accountModels(account);
        for (const m of models) {
          const id = String(m.id);
          data.push({
            id: 'croli/' + account.alias + '/' + id,
            object: 'model',
            created: typeof m.created === 'number' ? m.created : 0,
            owned_by: 'croli',
            name: id + ' · croli · ' + account.alias,
          });
        }
      } catch (e: any) {
        errors.push(account.alias + ': ' + String(e?.message ?? e));
      }
    }
    if (data.length === 0 && errors.length > 0) {
      sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, errors.join('; ')));
      return;
    }
    sendJson(res, 200, { object: 'list', data });
    return;
  }

  let account = accounts[0];
  let outBody = body;
  if (body.length > 0) {
    let payload: any = null;
    try { payload = JSON.parse(body.toString('utf8')); } catch { payload = null; }
    const model = payload && typeof payload.model === 'string' ? payload.model : '';
    // 统一「渠道/别名/真实模型 id」；两段式与裸 id 继续兼容，别名不命中就原样发
    const parts = model.split('/');
    const prefixed = parts.length >= 3 && parts[0] === 'croli';
    const alias = prefixed ? parts[1] : parts.length >= 2 ? parts[0] : '';
    const hit = alias ? accounts.find((a) => a.alias === alias) : null;
    if (hit) {
      account = hit;
      payload.model = prefixed ? parts.slice(2).join('/') : parts.slice(1).join('/');
      outBody = Buffer.from(JSON.stringify(payload), 'utf8');
    }
  }

  let sentModel = '';
  let sentEffort = '';
  try {
    const p: any = JSON.parse(outBody.toString('utf8') || '{}');
    sentModel = String(p?.model ?? '');
    const budget = p?.thinking && typeof p.thinking === 'object' ? p.thinking.budget_tokens : undefined;
    sentEffort = String(p?.reasoning_effort ?? '') || (budget ? 'budget=' + String(budget) : '');
  } catch { /* 不是 JSON 就算了 */ }
  glog('ccapi', '请求 ' + rest + ' 账号=' + account.alias + ' 模型=' + (sentModel || '-') + ' 思考=' + (sentEffort || '未带'));

  const accept = String(req.headers.accept ?? 'application/json');
  const contentType = String(req.headers['content-type'] ?? 'application/json');
  // Anthropic 协议要求版本头；上游不认会直接 400，看得见
  const extraHeaders: Record<string, string> = { 'anthropic-version': String(req.headers['anthropic-version'] ?? '2023-06-01') };
  const beta = req.headers['anthropic-beta'];
  if (beta) extraHeaders['anthropic-beta'] = String(beta);
  let upstream = await forward(account, method, rest, outBody, accept, contentType, extraHeaders);
  if (upstream.status === 401 || upstream.status === 403) {
    invalidateCsk(account.id);
    upstream = await forward(account, method, rest, outBody, accept, contentType, extraHeaders);
  }

  const type = upstream.headers.get('content-type') ?? 'application/json';
  res.writeHead(upstream.status, { 'content-type': type, 'cache-control': 'no-cache' });
  if (!upstream.body) { res.end(); return; }
  const reader = (upstream.body as any).getReader();
  let tail = '';
  let sawReasoning = false;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const buf = Buffer.from(chunk.value);
    if (!sawReasoning) {
      const probe = tail + buf.toString('utf8');
      if (probe.includes('reasoning_content') || probe.includes('thinking_delta')) sawReasoning = true;
      tail = probe.slice(-120);
    }
    res.write(buf);
  }
  glog('ccapi', '响应 ' + rest + ' 模型=' + (sentModel || '-') + ' 状态=' + upstream.status + ' 思考内容=' + (sawReasoning ? '有' : '无'));
  res.end();
}
