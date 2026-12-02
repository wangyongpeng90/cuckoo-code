/**
 * [261202-cedcea] POST /v1/responses：把 Cuko 的一轮对话转成 Capy 侧线程的一轮。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ulid } from './client.js';
import { runTurnRealtime } from './realtime.js';
import {
  currentToken, ensureTunnel, forgetRequest, getSession, getTunnelStatus,
  loadRuntimeConfig, locks, makeClient, markRequest, seenRequest, setSession,
} from './runtime.js';
import { legacyPaths } from './legacy.js';
import { readDevice } from './device.js';
import { GATEWAY_ERRORS, errorBody } from '../../errors.js';

const EOL = String.fromCharCode(10);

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

  const cfg = loadRuntimeConfig();
  if (!cfg || !cfg.orgId) {
    sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, 'Capy 运行时未配置（缺 orgId 或数据目录）'));
    return;
  }

  const modelCfg = cfg.models.find((m) => m.id === model);
  if (!modelCfg || modelCfg.enabled === false) {
    sendJson(res, 404, errorBody(GATEWAY_ERRORS.modelNotFound, '未启用或不存在的模型：' + model));
    return;
  }

  const paths = legacyPaths();
  const device = paths ? readDevice(paths.deviceFile) : null;
  if (device !== null && getTunnelStatus() !== 'ready') {
    sendJson(res, 503, errorBody(GATEWAY_ERRORS.providerUnavailable, '设备未就绪（当前状态：' + getTunnelStatus() + '）'));
    return;
  }

  if (seenRequest(requestId)) {
    sendJson(res, 409, errorBody(GATEWAY_ERRORS.providerUnavailable, '重复的 requestId'));
    return;
  }
  markRequest(requestId);
  ensureTunnel(cfg);

  const text = inputToText(payload.input);
  const abort = new AbortController();
  req.on('close', () => abort.abort());
  const client = makeClient(cfg.orgId);

  let jamId: string = payload.providerSessionId ?? getSession(cuckSessionId)?.providerSessionId ?? '';
  let messageSentOnCreate = false;
  try {
    if (!jamId) {
      jamId = 'jam_' + ulid();
      await client.createJam({ message: text, modelId: modelCfg.id, deviceId: cfg.deviceId ?? device?.deviceId ?? '', jamId });
      messageSentOnCreate = true;
    }
  } catch (e: any) {
    forgetRequest(requestId);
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

  const startedAt = Date.now();
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive ' + Math.floor((Date.now() - startedAt) / 1000) + 's' + EOL + EOL);
  }, 20000);

  try {
    setSession(cuckSessionId, { providerSessionId: jamId, model });
    const gen = runTurnRealtime(
      { token: await currentToken(), orgId: cfg.orgId, jamId, send, text },
      { timeoutMs: cfg.turnTimeoutMs, signal: abort.signal },
    );
    let emitted = false;
    let chars = 0;
    for await (const chunk of gen) {
      if (chunk.type === 'delta') { emitted = true; chars += chunk.text.length; emit({ output: [chunk.text] }); }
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
    clearInterval(keepAlive);
    locks.delete(jamId);
    if (!res.writableEnded) res.end();
  }
}
