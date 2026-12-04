/**
 * [261202-cedcea] 通过 realtime WebSocket 跑一轮对话。
 *
 * 正文在 message_user 工具参数里，以 tool-input-delta 分片流下来；
 * finish 只代表这一步生成结束，agent 还会带着工具结果继续下一步，
 * 所以 turn-end / run-end 只当静默计时起点，真正的收尾交给 grace 与 stall。
 *
 * 每一步都落盘到 gateway.log：这条链路出问题时，症状永远是「一个字都没有」，
 * 不给每一步留痕就只能靠猜。
 */
import { glog } from './log.js';

const WS_URL = 'wss://realtime-production.cloud.capy.ai/realtime';
const AUTH_DELAY_MS = 400;

export type TurnChunk =
  | { type: 'delta'; text: string }
  | { type: 'think'; text: string }
  | { type: 'done'; usage: any; empty: boolean; lastTool: string }
  | { type: 'error'; code?: string; message: string };

/** 分片可能停在字符串中间，只返回已确定的部分。 */
export function partialJsonText(raw: string): string {
  const key = raw.search(/"text"\s*:\s*"/);
  if (key === -1) return '';
  let i = raw.indexOf('"', raw.indexOf(':', key) + 1);
  if (i === -1) return '';
  i += 1;
  let out = '';
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) break;
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'r') out += '\r';
      else if (next === 'u') {
        const hex = raw.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      } else out += next;
      i += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    i += 1;
  }
  return out;
}

export interface TurnDeps {
  token: string;
  orgId: string;
  jamId: string;
  send: (jamId: string, text: string) => Promise<any>;
  text: string;
}

export interface TurnOptions {
  timeoutMs?: number;
  stallMs?: number;
  signal?: AbortSignal;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function mapUsage(capyUsage: any): any {
  if (!capyUsage || !Number.isFinite(capyUsage.inputTokens)) return null;
  const input = capyUsage.inputTokens;
  const output = capyUsage.outputTokens ?? 0;
  return { input_tokens: input, output_tokens: output, total_tokens: capyUsage.totalTokens ?? input + output };
}

export async function* runTurnRealtime(deps: TurnDeps, opts: TurnOptions = {}): AsyncGenerator<TurnChunk> {
  const { token, orgId, jamId, send, text } = deps;
  const { timeoutMs = 600000, signal, stallMs } = opts;
  const WS: any = (globalThis as any).WebSocket;
  const shortJam = jamId.slice(0, 18);
  glog('rt', '开始一轮 jam=' + shortJam + ' token=' + token.length + 'B org=' + orgId.slice(0, 12) + ' WS=' + (WS ? '有' : '缺失'));

  const queue: any[] = [];
  let notify: (() => void) | null = null;
  let closed = false;
  const push = (item: any) => { queue.push(item); notify?.(); notify = null; };

  const connectOnce = (attempt: number) => new Promise<any>((resolve, reject) => {
    const t0 = Date.now();
    glog('rt', '连接 #' + attempt + ' -> ' + WS_URL);
    const sock = new WS(WS_URL);
    let settled = false;
    const timer = setTimeout(() => { if (settled) return; settled = true; try { sock.close(); } catch {} reject(new Error('WS 连接超时 15s')); }, 15000);
    sock.addEventListener('open', () => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      glog('rt', '已连接 #' + attempt + ' 耗时=' + (Date.now() - t0) + 'ms');
      resolve(sock);
    });
    sock.addEventListener('error', (e: any) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      const detail = e?.error?.message ?? e?.message ?? (e?.error && String(e.error)) ?? e?.type ?? '未知';
      glog('rt', '连接错误 #' + attempt + ' ' + String(detail));
      reject(new Error('WS 连接失败: ' + String(detail)));
    });
    sock.addEventListener('close', (ev: any) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      glog('rt', '握手阶段被关闭 code=' + ev.code + ' reason=' + (ev.reason || '无'));
      reject(new Error('WS 握手被关闭 code=' + ev.code));
    });
  });

  let ws: any = null;
  let lastErr: any = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try { ws = await connectOnce(attempt); break; } catch (e: any) { lastErr = e; glog('rt', '第 ' + attempt + '/3 次失败：' + e.message); if (attempt < 3) await sleep(600 * attempt); }
  }
  if (ws === null) {
    try { await send(jamId, text); } catch {}
    yield { type: 'error', code: 'ws_connect_failed', message: String(lastErr?.message ?? 'WS 连接失败') };
    return;
  }

  const seenEvents = new Map<string, number>();
  let messageCount = 0;

  ws.addEventListener('message', (event: any) => {
    messageCount += 1;
    let msg: any;
    try { msg = JSON.parse(String(event.data)); } catch {
      glog('rt', '收到非 JSON 帧 ' + String(event.data).slice(0, 200));
      return;
    }
    const deltaType = msg?.delta?.type;
    const eventType = msg?.delta?.event?.type;
    const sameJam = msg.jamId === undefined || msg.jamId === jamId;
    if (msg.type !== 'delta') glog('rt', '完整帧#' + messageCount + ' ' + JSON.stringify(msg).slice(0, 1200));
    if (messageCount <= 8 || msg.type !== 'delta' || eventType === 'finish' || eventType === 'tool-call') {
      glog('rt', '帧#' + messageCount + ' type=' + msg.type + ' delta=' + (deltaType ?? '-') + ' event=' + (eventType ?? '-') + ' jam=' + String(msg.jamId ?? '-').slice(0, 18) + (sameJam ? '' : ' [非本轮]'));
    }
    if (msg.type === 'subscribed') {
      glog('rt', '订阅已确认 scopes=' + JSON.stringify(msg.scopes ?? null));
      push({ kind: 'subscribed' });
      return;
    }
    if (msg.type !== 'delta') return;
    if (!sameJam) return;
    const delta = msg.delta;
    if (!delta?.type) return;
    if (delta.type === 'llm-event') {
      const key = String(delta.event?.type ?? '?');
      seenEvents.set(key, (seenEvents.get(key) ?? 0) + 1);
      push({ kind: 'llm', event: delta.event });
    } else if (delta.type === 'turn-end') push({ kind: 'turn-end' });
    else if (delta.type === 'run-end') push({ kind: 'run-end' });
  });
  ws.addEventListener('close', (ev: any) => {
    closed = true;
    glog('rt', '通道关闭 code=' + ev.code + ' reason=' + (ev.reason || '无') + ' 已收帧=' + messageCount);
    push({ kind: 'closed' });
  });
  ws.addEventListener('error', (e: any) => {
    closed = true;
    glog('rt', '通道错误 ' + String(e?.message ?? e?.type ?? '未知'));
    push({ kind: 'closed' });
  });

  ws.send(JSON.stringify({ type: 'auth', token }));
  glog('rt', '已发 auth');
  await sleep(AUTH_DELAY_MS);
  ws.send(JSON.stringify({ type: 'subscribe', scopes: ['org:' + orgId, 'jam:' + jamId] }));
  glog('rt', '已发 subscribe scopes=[' + 'org:' + orgId + ', jam:' + shortJam + ']');
  try {
    const sent = await send(jamId, text);
    glog('rt', '消息已提交 ' + (sent === undefined ? '(建 jam 时已带)' : JSON.stringify(sent).slice(0, 200)));
  } catch (e: any) {
    glog('rt', '提交消息失败 ' + String(e?.message ?? e));
  }

  const startedAt = Date.now();
  let emitted = '';
  let textStreamed = '';
  const argsRaw = new Map<string, string>();
  let usage: any = null;
  let lastActivityAt = Date.now();
  const STALL_MS = Number(stallMs ?? 45000);
  const FINISH_GRACE_MS = 2000;
  const END_TURN_GRACE_MS = 2000;
  const EMPTY_FINISH_GRACE_MS = 30000;
  let endedAt = 0;
  let sawLlm = false;
  let lastTool = '';

  try {
    while (true) {
      if (Date.now() - startedAt > timeoutMs) { glog('rt', '总超时'); yield { type: 'error', message: '等待超时' }; return; }
      signal?.throwIfAborted?.();

      if (queue.length === 0) {
        const graceMs = emitted.length > 0 ? FINISH_GRACE_MS : lastTool === 'end_turn' ? END_TURN_GRACE_MS : EMPTY_FINISH_GRACE_MS;
        if (endedAt > 0 && Date.now() - lastActivityAt > graceMs) {
          glog('rt', '静默收尾 正文=' + emitted.length + '字 工具=' + (lastTool || '无'));
          break;
        }
        if (Date.now() - lastActivityAt > STALL_MS) {
          if (emitted.length > 0) break;
          glog('rt', '判定卡死：' + Math.round((Date.now() - lastActivityAt) / 1000) + 's 无事件 已收帧=' + messageCount + ' 事件统计=' + JSON.stringify(Object.fromEntries(seenEvents)));
          yield { type: 'error', code: 'stalled', message: '上游超过 ' + Math.round(STALL_MS / 1000) + ' 秒没有任何响应' };
          return;
        }
        if (closed) { glog('rt', '通道已关闭且无产出'); yield { type: 'error', message: 'WS 已断开' }; return; }
        await Promise.race([new Promise<void>((r) => { notify = r; }), sleep(1000)]);
        continue;
      }

      const item = queue.shift();
      lastActivityAt = Date.now();
      if (item.kind === 'llm') {
        const ev = item.event ?? {};
        sawLlm = true;
        if (ev.type === 'reasoning-delta' && typeof ev.text === 'string' && ev.text.length > 0) {
          yield { type: 'think', text: ev.text };
        } else if (ev.type === 'text-delta' && ev.text && !(emitted.length > 0 && textStreamed.length === 0)) {
          if (textStreamed.length === 0) glog('rt', '首个 text-delta ' + (Date.now() - startedAt) + 'ms');
          textStreamed += ev.text;
          emitted += ev.text;
          yield { type: 'delta', text: ev.text };
        } else if (ev.type === 'tool-input-delta' && ev.name === 'message_user' && textStreamed.length === 0) {
          const raw = (argsRaw.get(ev.id) ?? '') + (ev.text ?? '');
          argsRaw.set(ev.id, raw);
          const current = partialJsonText(raw);
          if (current.length > emitted.length && current.startsWith(emitted)) {
            if (emitted.length === 0) glog('rt', '首个 tool-input-delta 正文 ' + (Date.now() - startedAt) + 'ms');
            const chunk = current.slice(emitted.length);
            emitted = current;
            yield { type: 'delta', text: chunk };
          }
        } else if (ev.type === 'tool-call') {
          lastTool = ev.name ?? ev.toolName ?? '?';
          glog('rt', '工具调用 ' + lastTool);
          const final = typeof ev.input?.text === 'string' ? ev.input.text : '';
          if (lastTool === 'message_user' && textStreamed.length === 0 && final !== emitted) {
            if (final.startsWith(emitted)) yield { type: 'delta', text: final.slice(emitted.length) };
            emitted = final;
          }
        } else if (ev.type === 'finish') {
          if (ev.usage) usage = ev.usage;
          glog('rt', 'finish 正文=' + emitted.length + '字 耗时=' + (Date.now() - startedAt) + 'ms 事件=' + JSON.stringify(Object.fromEntries(seenEvents)));
          endedAt = Date.now();
        }
      } else if (item.kind === 'turn-end' || item.kind === 'run-end') {
        if (!sawLlm) continue;
        if (endedAt === 0) endedAt = Date.now();
      } else if (item.kind === 'closed') {
        glog('rt', '关闭时正文=' + emitted.length + '字');
        yield { type: 'error', message: 'WS 已断开' };
        return;
      }
    }
  } finally {
    try { ws.close(); } catch {}
  }

  glog('rt', '结束 正文=' + emitted.length + '字 工具=' + (lastTool || '无'));
  yield { type: 'done', usage: mapUsage(usage), empty: emitted.length === 0, lastTool };
}
