/**
 * [261202-cedcea] POST /v1/responses：把 Cuko 的一轮对话转成 Capy 侧线程的一轮。
 *
 * 模型 id 形如「别名/原模型 id」时走多账号路由：用该账号自己的 orgId、设备与令牌；
 * 不带别名时回落到旧 provider 的单账号配置。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ulid } from './client.js';
import { runTurnRealtime } from './realtime.js';
import {
  currentToken, ensureTunnel, forgetRequest, getSession, getTunnelStatus,
  loadRuntimeConfig, locks, makeClient, markRequest, seenRequest, setSession, waitForTunnel,
} from './runtime.js';
import { accountOrgId, gatewayAccounts, mintSessionToken } from './accounts.js';
import { EXPOSED_MODEL_IDS } from './catalog.js';
import { legacyPaths } from './legacy.js';
import { readDevice } from './device.js';
import { glog } from './log.js';
import { GATEWAY_ERRORS, errorBody } from '../../errors.js';

const EOL = String.fromCharCode(10);
const TUNNEL_WAIT_MS = 20000;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text.length === 0 ? {} : JSON.parse(text);
}

function inputToText(input: any): string {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.map((i) => (typeof i === 'string' ? i : String(i?.text ?? i?.content ?? ''))).join('');
  if (input && typeof input.text === 'string') return input.text;
  return '';
}

export async function handleResponses(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let payload: any;
  try { payload = await readBody(req); } catch {
    sendJson(res, 400, errorBody(GATEWAY_ERRORS.providerUnavailable, '请求体不是合法 JSON'));
    return;
  }

  const { cuckSessionId, requestId, model } = payload;
  if (!cuckSessionId || !requestId || !model) {
    sendJson(res, 400, errorBody(GATEWAY_ERRORS.providerUnavailable, '缺少 cuckSessionId / requestId / model'));
    return;
  }

  glog('req', '收到 model=' + model + ' 会话=' + String(cuckSessionId).slice(0, 16) + ' 请求=' + String(requestId).slice(0, 12));
  const cfg = loadRuntimeConfig();
  const accounts = gatewayAccounts().filter((a) => a.alias);

  let account: (typeof accounts)[number] | null = null;
  let realModelId: string = model;
  if (accounts.length > 0) {
    // 模型 id 统一是「渠道/别名/真实模型 id」，capy 这个渠道固定；两段式的老 id 继续认
    const parts = model.split('/');
    const prefixed = parts.length >= 3 && parts[0] === 'capy';
    const alias = prefixed ? parts[1] : parts.length >= 2 ? parts[0] : '';
    account = accounts.find((a) => a.alias === alias) ?? null;
    if (account === null) {
      glog('reject', '别名不存在 model=' + model);
      sendJson(res, 404, errorBody(GATEWAY_ERRORS.modelNotFound, '模型不存在或账号已删除：' + model));
      return;
    }
    realModelId = prefixed ? parts.slice(2).join('/') : parts.slice(1).join('/');
    glog('req', '账号路由 别名=' + alias + ' 真实模型=' + realModelId + ' 在线=' + account.tunnel);
  }

  const baseModels: Array<{ id: string; name: string; effort?: string }> =
    cfg && cfg.models.length > 0
      ? cfg.models.filter((m) => m.enabled !== false).map((m) => ({ id: m.id, name: m.name, effort: m.effort }))
      : EXPOSED_MODEL_IDS.map((id) => ({ id, name: id }));
  const modelCfg = baseModels.find((m) => m.id === realModelId);
  if (!modelCfg) {
    sendJson(res, 404, errorBody(GATEWAY_ERRORS.modelNotFound, '未启用或不存在的模型：' + realModelId));
    return;
  }

  let orgId: string;
  let deviceId: string;
  let token: () => Promise<string>;
  if (account !== null) {
    const resolvedOrgId = await accountOrgId(account);
    if (!resolvedOrgId) {
      glog('reject', '缺组织 别名=' + String(account?.alias ?? '-'));
      sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, '这个账号没有可用组织：' + account.alias));
      return;
    }
    if (!account.device || !account.device.deviceId) {
      glog('reject', '缺设备 别名=' + String(account?.alias ?? '-'));
      sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, '账号还没注册设备，请重新登录：' + account.alias));
      return;
    }
    if (account.tunnel !== 'ready') {
      glog('reject', '账号离线 别名=' + account.alias + ' 状态=' + account.tunnel + ' 详情=' + account.tunnelDetail);
      sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, '账号设备离线（' + account.tunnel + '）：' + account.alias));
      return;
    }
    orgId = resolvedOrgId;
    deviceId = account.device.deviceId;
    const target = account;
    token = () => mintSessionToken(target);
  } else {
    if (!cfg || !cfg.orgId) {
      sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, 'Capy 运行时未配置（缺 orgId 或数据目录）'));
      return;
    }
    const paths = legacyPaths();
    const device = paths ? readDevice(paths.deviceFile) : null;
    ensureTunnel(cfg);
    if (device !== null && getTunnelStatus() !== 'ready' && !(await waitForTunnel(TUNNEL_WAIT_MS))) {
      glog('reject', '旧通道未就绪');
      sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, '设备未就绪（当前状态：' + getTunnelStatus() + '）'));
      return;
    }
    orgId = cfg.orgId;
    deviceId = cfg.deviceId ?? device?.deviceId ?? '';
    token = currentToken;
  }

  if (seenRequest(requestId)) {
    sendJson(res, 409, errorBody(GATEWAY_ERRORS.providerUnavailable, '重复的 requestId'));
    return;
  }
  markRequest(requestId);

  const text = inputToText(payload.input);
  const abort = new AbortController();
  req.on('close', () => abort.abort());
  const client = makeClient(orgId, token);

  let jamId: string = payload.providerSessionId ?? getSession(cuckSessionId)?.providerSessionId ?? '';
  let messageSentOnCreate = false;
  try {
    if (!jamId) {
      jamId = 'jam_' + ulid();
      const tJam = Date.now();
      const created = await client.createJam({ message: text, modelId: modelCfg.id, deviceId, jamId });
      glog('jam', 'createJam 返回 ' + JSON.stringify(created).slice(0, 4000));
      glog('jam', 'createJam 成功 ' + (Date.now() - tJam) + 'ms model=' + modelCfg.id + ' device=' + deviceId.slice(0, 16));
      messageSentOnCreate = true;
    }
  } catch (e: any) {
    forgetRequest(requestId);
    glog('jam', 'createJam 失败 ' + String(e?.message ?? e).slice(0, 300));
    sendJson(res, 502, errorBody(GATEWAY_ERRORS.providerUnavailable, String(e?.message ?? e)));
    return;
  }

  if (locks.has(jamId)) {
    forgetRequest(requestId);
    sendJson(res, 429, errorBody(GATEWAY_ERRORS.providerUnavailable, '这个会话还在处理上一条消息'));
    return;
  }
  locks.add(jamId);

  const attempt = { modelId: modelCfg.id, ...(modelCfg.effort ? { reasoningMode: modelCfg.effort } : {}) };
  const send = messageSentOnCreate ? async () => {} : (j: string, t: string) => client.sendMessage(j, t, attempt);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  glog('sse', '响应流已打开 jam=' + jamId + ' 等待上游');
  const write = (event: string, data: any) => res.write('event: ' + event + EOL + 'data: ' + JSON.stringify(data) + EOL + EOL);

  let firstFrame = true;
  const emit = (frame: { output?: string[]; think?: string }) => {
    const data: any = {};
    if (frame.output && frame.output.length > 0) data.output = frame.output;
    if (frame.think) data.think = frame.think;
    if (!data.output && !data.think) return;
    if (firstFrame) { data.cuckSessionId = cuckSessionId; data.providerSessionId = jamId; firstFrame = false; }
    write('message', data);
  };

  let gotChunk = false;
  let jamWatch: any = null;
  let jamFailed = false;
  /** 服务端不跑这一轮时会往 jam 里写一条 error 事件，读到就把原文推回去，别让用户干等 45 秒。 */
  const checkJam = async () => {
    if (gotChunk || jamFailed) return;
    try {
      const jam: any = await client.request('GET', '/orgs/' + orgId + '/jams/' + jamId);
      if (!jam || jam.status !== 'failed') return;
      const events: any = await client.request('GET', '/orgs/' + orgId + '/jams/' + jamId + '/events');
      const item = (events && Array.isArray(events.items) ? events.items : []).find((i: any) => i && i.kind === 'error');
      const code = item && item.payload && item.payload.code ? String(item.payload.code) : 'provider_unavailable';
      const message = item && item.payload && item.payload.message ? String(item.payload.message) : '这个会话在 Capy 侧直接失败了，没有给出原因';
      jamFailed = true;
      glog('jam', '上游报错 ' + code + ': ' + message.slice(0, 300));
      if (jamWatch) { clearInterval(jamWatch); jamWatch = null; }
      if (!res.writableEnded) { write('error', { code, message }); res.end(); }
      abort.abort();
    } catch (e: any) {
      glog('jam', '探测失败 ' + String(e?.message ?? e).slice(0, 200));
    }
  };
  jamWatch = setInterval(() => { void checkJam(); }, 3000);

  const startedAt = Date.now();
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive ' + Math.floor((Date.now() - startedAt) / 1000) + 's' + EOL + EOL);
  }, 20000);

  try {
    setSession(cuckSessionId, { providerSessionId: jamId, model });
    const gen = runTurnRealtime(
      { token: await token(), orgId, jamId, send, text },
      { timeoutMs: cfg ? cfg.turnTimeoutMs : 600000, signal: abort.signal },
    );
    let emitted = false;
    let chars = 0;
    for await (const chunk of gen) {
      if (chunk.type === 'delta') {
        if (!gotChunk) { gotChunk = true; glog('sse', '首个正文 chunk 到达'); }
        emitted = true; chars += chunk.text.length; emit({ output: [chunk.text] });
      }
      else if (chunk.type === 'think') emit({ think: chunk.text });
      else if (chunk.type === 'done') {
        write('done', emitted ? { finishReason: 'stop', usage: chunk.usage ?? undefined } : { finishReason: 'stop', empty: true, usage: chunk.usage ?? undefined });
        return;
      } else if (chunk.type === 'error') {
        write('error', { code: chunk.code ?? 'provider_unavailable', message: chunk.message });
        return;
      }
    }
    write('error', { code: 'provider_unavailable', message: '实时通道没有产出（正文=' + chars + '字）' });
  } catch (e: any) {
    if (!abort.signal.aborted && !res.writableEnded) write('error', { code: 'internal_error', message: String(e?.message ?? e) });
  } finally {
    if (jamWatch) clearInterval(jamWatch);
    clearInterval(keepAlive);
    locks.delete(jamId);
    if (!res.writableEnded) res.end();
  }
}
