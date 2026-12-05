/**
 * [261109-8ms69z-cuko-api] Cuko 后台运行器（主进程）
 * 此文件属于 Cuko API 独立工作窗口需求，详细设计见：
 * docs/requirements/261109-8ms69z-cuko-api.md
 *
 * 为什么放主进程：原来 fetch / 工具循环都在渲染进程，关掉 Cuko 窗口就全停了，
 * 而且一个窗口只能跑一个会话。现在：
 *   - 每个会话一个独立的运行实例，可以同时跑多个会话（互不干扰）
 *   - 运行状态与消息落库都在主进程，窗口关掉也继续跑
 *   - 窗口重开后用 getRuns() 拿快照恢复现场，再靠 run-event 继续追增量
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildPrompt } from '../session/prompt-builder.js';
import { nowLocalIso } from '../infra/time.js';
import { jsRunner } from '../tools/index.js';
import { pickJsResultPhrase, pickJsResultItemTemplate, formatJsResultItemTitle } from '../overlay/js-result-phrases.js';
import {
  createSseDecoder,
  extractCuckooBlocks,
  extractToolNames,
  friendlyError,
  splitPromptByH1,
} from './cuko-run-protocol.js';
import {
  normalizeProtocol,
  normalizeUsage,
  joinApiUrl,
  composeFirstUserText,
  buildToolSentText,
  assistantSentText,
  parseStoredUserContent,
  buildChatMessages,
  buildChatCompletionsBody,
  parseJsonObjectParam,
  createChatStreamParser,
  classifyFailure,
  retryDelayMs,
  MAX_RETRIES,
  isContextOverflowError,
  effectiveModelMeta,
  reasoningRequestOf,
  backfillSentRows,
  parseToolCardParts,
  resolveEffortAfterSwitch,
  // [261130-h4n8qw-cuko-openai-attachments] 附件进请求体
  buildChatMessagesWithAttachments,
  parseStoredAttachmentMeta,
  attachmentMime,
  redactImageBase64,
  isImageRejection,
  type SentAttachment,
} from './cuko-openai.js';
import { prepareSentAttachments, resolveAttachmentFsPath } from './cuko-attachments.js';
import type { CukoProtocol, ToolRunItem, ModelMeta, ReasoningRequest } from './cuko-openai.js';
import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  anthropicThinkingOf,
  anthropicUrl,
  applyCacheControl,
  buildAnthropicBody,
  buildAnthropicHeaders,
  buildAnthropicMessages,
  classifyAnthropicFailure,
  createAnthropicStreamParser,
  normalizeAuthMode,
  resolveAnthropicMaxTokens,
} from './cuko-anthropic.js';
import type { AnthropicAuthMode, AnthropicFailure } from './cuko-anthropic.js';
// [261123-q4h7tn-cuko-openai] 密钥在库里是密文，发请求前先解密；永不出主进程
import { decryptSecret } from './secrets.js';
// [261126-q7mxk2-cuko-message-queue] 主进程消息队列（插话 / 排队）
import { cukoQueue } from './cuko-queue.js';
// [261127-w3pd8n-cuko-default-workspace] 会话没绑定工作区时用默认目录
import { resolveDefaultWorkspace, DEFAULT_WORKSPACE_NAME } from './cuko-default-workspace.js';

export type CukoRunStatus = 'complete' | 'cancelled' | 'error';

export interface CukoRunInputPart {
  type: string;
  [key: string]: any;
}

export interface StartRunParams {
  sessionId: string;
  input: CukoRunInputPart[];
  /** 发起运行的 Cuko 窗口 id（部分工具需要窗口上下文；窗口关了就是失效 id） */
  windowId?: number | null;
  /** [261123-q4h7tn-cuko-openai] 用户消息（由主进程落库；OpenAI 协议必需，Cuko 协议可选） */
  userMessage?: { id: string; content: string };
  /** [261126-q7mxk2-cuko-message-queue] 由队列自动发起：不恢复暂停的队列，并把这条用户消息推给界面 */
  fromQueue?: boolean;
}

export interface CukoRunSnapshot {
  sessionId: string;
  runId: string;
  phase: 'streaming' | 'tools';
  assistantId: string;
  content: string;
  think: string;
  usage?: any;
  toolMessageId?: string;
  toolParts?: any[];
  startedAt: number;
}

interface CukoRun extends CukoRunSnapshot {
  abort: AbortController;
  aborted: boolean;
  finished: boolean;
  providerSessionId: string;
  projectDir: string;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  initialInput: CukoRunInputPart[];
  windowId: number | null;
  /** [261123-q4h7tn-cuko-openai] 协议（未设置视为 cuko） */
  protocol?: CukoProtocol;
  /** [261205-r3qb6b-cuko-anthropic] Anthropic 认证方式（默认两者都发） */
  authMode?: AnthropicAuthMode;
}

/** [261205-r3qb6b-cuko-anthropic] 需要每轮重放历史的协议（OpenAI / Anthropic）：sent_text 与工具卡片原文都按这套规则，后端判断不要只认 'openai' */
function isReplayProtocol(protocol: CukoProtocol | undefined): boolean {
  return protocol === 'openai' || protocol === 'anthropic';
}

/** 当前正在运行的会话（sessionId → run） */
const runs = new Map<string, CukoRun>();

// ====== 请求日志（页面里可见；主进程发请求后 DevTools Network 看不到） ======
export interface CukoRequestLogEntry {
  id: string;
  ts: string;
  kind: 'run' | 'compress';
  sessionId: string;
  model: string;
  url: string;
  /** 请求体里的 type（Cuko：user / tool / compress；OpenAI 协议为 openai 或「第 N 次重试」） */
  type?: string;
  /** [261123-q4h7tn-cuko-openai] 请求所用协议 */
  protocol?: CukoProtocol;
  /** 第几次尝试（从 1 开始）与最多尝试次数；只有 OpenAI 协议会自动重试 */
  attempt?: number;
  maxAttempts?: number;
  /** 本次请求的条数 / 字数（OpenAI 协议是完整历史） */
  inputCount: number;
  inputChars: number;
  /** 和同会话上一轮相比新增的条数 / 字数（仅 OpenAI 协议；重试沿用该轮第一次尝试的值） */
  inputNewCount?: number;
  inputNewChars?: number;
  /** 最后 10 条的截断预览（每条 300 字）；index 是该条在本次请求里的序号（从 1 开始） */
  inputPreview: Array<{ index: number; type: string; text: string }>;
  /** 实际发出的请求参数：请求体里除 messages / input 以外的全部字段（密钥在请求头里，不会记录） */
  requestParams?: Record<string, any>;
  /** 用量（已归一：input_tokens / output_tokens / cache_read_tokens / cache_miss_tokens，原字段保留） */
  usage?: any;
  providerSessionId?: string;
  status: 'pending' | 'ok' | 'error';
  httpStatus?: number;
  error?: string;
  durationMs?: number;
  /** [261123-q4h7tn-cuko-openai] 原始报文（像开发者工具的网络面板）；只保留最近 20 条，列表接口不返回，点开时用 getCukoRequestLogRaw 取 */
  method?: string;
  /** 请求头（密钥已打码） */
  requestHeaders?: Record<string, string>;
  /** 实际发出的请求体原文 */
  requestBody?: string;
  /** 服务端返回的原始文本（SSE 流 / 错误正文） */
  responseText?: string;
  responseTruncated?: boolean;
  /** 原文已因超出保留条数被释放 */
  rawReleased?: boolean;
  /** 列表接口用：这一条当前是否还有原文 */
  hasRaw?: boolean;
}

const REQUEST_LOG_MAX = 100;
const REQUEST_LOG_PREVIEW = 10;
const requestLogs: CukoRequestLogEntry[] = [];

const truncate = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max) + '…' : text;

/** [261123-q4h7tn-cuko-openai] 请求体里除内容数组以外的字段（实际发出的参数） */
function requestParamsOf(body: Record<string, any>, contentKey: 'messages' | 'input'): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of Object.keys(body || {})) {
    if (key !== contentKey) out[key] = body[key];
  }
  return out;
}

/** 一条内容的文字：Cuko 的 text / OpenAI 的 content / 附件文件名 */
const partText = (p: any): string => {
  if (typeof p?.text === 'string') return p.text;
  if (typeof p?.content === 'string') return p.content;
  return String(p?.filename ?? '');
};

function pushRequestLog(entry: Omit<CukoRequestLogEntry, 'id' | 'ts' | 'status' | 'inputCount' | 'inputChars' | 'inputPreview' | 'inputNewCount' | 'inputNewChars'> & {
  input: any[];
}): string {
  // 只保留统计、预览和参数；完整 input 不进日志（OpenAI 协议每轮是完整历史）
  const { input: rawInput, ...rest } = entry;
  const id = randomUUID();
  const input = Array.isArray(rawInput) ? rawInput : [];
  const inputCount = input.length;
  const inputChars = input.reduce((sum: number, p: any) => sum + partText(p).length, 0);
  const start = Math.max(0, input.length - REQUEST_LOG_PREVIEW);
  const inputPreview = input.slice(start).map((p: any, i: number) => ({
    index: start + i + 1,
    type: String(p?.type || p?.role || ''),
    text: truncate(partText(p), 300),
  }));
  let inputNewCount: number | undefined;
  let inputNewChars: number | undefined;
  if (isReplayProtocol(rest.protocol)) {
    // requestLogs 最新在前：找同会话最近一轮的第一次尝试
    const prev = requestLogs.find((item) => item.sessionId === rest.sessionId && isReplayProtocol(item.protocol) && (item.attempt ?? 1) === 1);
    if ((rest.attempt ?? 1) > 1) {
      inputNewCount = prev?.inputNewCount;
      inputNewChars = prev?.inputNewChars;
    } else {
      inputNewCount = prev ? Math.max(0, inputCount - prev.inputCount) : inputCount;
      inputNewChars = prev ? Math.max(0, inputChars - prev.inputChars) : inputChars;
    }
  }
  requestLogs.unshift({
    ...rest,
    id,
    ts: nowLocalIso(),
    status: 'pending',
    inputCount,
    inputChars,
    inputNewCount,
    inputNewChars,
    inputPreview,
  });
  if (requestLogs.length > REQUEST_LOG_MAX) requestLogs.length = REQUEST_LOG_MAX;
  releaseOldRaw();
  return id;
}

// ===== [261123-q4h7tn-cuko-openai] 原始报文（请求头 / 请求体 / 响应） =====

/** 只保留最近这么多条请求的原文，更早的只留摘要 */
const REQUEST_LOG_RAW_KEEP = 20;
/** 单条响应原文最多保留的字符数 */
const RESPONSE_RAW_MAX = 2000000;

/** 请求头打码：Authorization / api-key 只保留最后 4 位 */
function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const v = String(value ?? '');
    if (/^(authorization|api-key|x-api-key)$/i.test(key)) {
      const m = /^(Bearer\s+)?([\s\S]*)$/i.exec(v);
      const prefix = m && m[1] ? m[1] : '';
      const secret = m ? m[2] : v;
      out[key] = prefix + '****' + (secret.length > 8 ? secret.slice(-4) : '');
    } else {
      out[key] = v;
    }
  }
  return out;
}

/** 记录请求原文，并原样返回请求体（直接包在 fetch 的 body 上） */
function tapRequestRaw(id: string, headers: Record<string, string>, body: string): string {
  const entry = requestLogs.find((item) => item.id === id);
  if (entry && !entry.rawReleased) {
    entry.method = 'POST';
    entry.requestHeaders = redactHeaders(headers);
    // [261130-h4n8qw] 图片 base64 换成摘要，否则一条消息几 MB 进日志表
    entry.requestBody = redactImageBase64(body);
  }
  return body;
}

/** 追加响应原文，并原样返回（直接包在解析器的 push 上） */
function tapResponseRaw(id: string, text: string): string {
  if (!text) return text;
  const entry = requestLogs.find((item) => item.id === id);
  if (!entry || entry.rawReleased || entry.responseTruncated) return text;
  const current = entry.responseText || '';
  if (current.length + text.length > RESPONSE_RAW_MAX) {
    entry.responseText = current + text.slice(0, Math.max(0, RESPONSE_RAW_MAX - current.length));
    entry.responseTruncated = true;
  } else {
    entry.responseText = current + text;
  }
  return text;
}

/** 超出保留条数的旧日志释放原文，只留摘要 */
function releaseOldRaw(): void {
  for (let i = REQUEST_LOG_RAW_KEEP; i < requestLogs.length; i++) {
    const entry = requestLogs[i];
    if (entry.requestBody === undefined && entry.responseText === undefined && entry.requestHeaders === undefined) continue;
    delete entry.requestHeaders;
    delete entry.requestBody;
    delete entry.responseText;
    entry.rawReleased = true;
  }
}

/** 日志面板点开某一条时读取原文 */
export function getCukoRequestLogRaw(id: string): Record<string, any> | null {
  const entry = requestLogs.find((item) => item.id === String(id || ''));
  if (!entry) return null;
  return {
    method: entry.method,
    url: entry.url,
    httpStatus: entry.httpStatus,
    requestHeaders: entry.requestHeaders,
    requestBody: entry.requestBody,
    responseText: entry.responseText,
    responseTruncated: entry.responseTruncated,
    rawReleased: entry.rawReleased,
  };
}

function finishRequestLog(id: string, patch: Partial<CukoRequestLogEntry>): void {
  const index = requestLogs.findIndex((item) => item.id === id);
  if (index < 0) return;
  requestLogs[index] = { ...requestLogs[index], ...patch };
}

/** 页面里的请求日志列表（最新在前） */
export function listCukoRequestLogs(): CukoRequestLogEntry[] {
  // 列表只给摘要（每 1.5 秒刷新一次），原文点开时再用 getCukoRequestLogRaw 取
  return requestLogs.map((item) => {
    const copy: CukoRequestLogEntry = { ...item, hasRaw: item.requestBody !== undefined };
    delete copy.requestHeaders;
    delete copy.requestBody;
    delete copy.responseText;
    return copy;
  });
}

export function clearCukoRequestLogs(): void {
  requestLogs.length = 0;
}

/** 订阅运行事件的 webContents（Cuko 窗口） */
const subscribers = new Set<any>();

function getDb(): any {
  return (global as any).__globalDb;
}

// [261126-q7mxk2-cuko-message-queue] 队列有变化就推给界面
cukoQueue.subscribe((snapshot) => {
  emit({ type: 'queue-update', ...snapshot });
});

/** 广播事件给所有 Cuko 窗口；窗口关了也不影响，事件直接丢弃 */
function emit(event: Record<string, any>): void {
  for (const wc of subscribers) {
    try {
      if (wc && typeof wc.isDestroyed === 'function' && wc.isDestroyed()) continue;
      wc.send('cuko:run-event', event);
    } catch { /* 窗口已关闭或正在销毁 */ }
  }
}

function snapshotOf(run: CukoRun): CukoRunSnapshot {
  return {
    sessionId: run.sessionId,
    runId: run.runId,
    phase: run.phase,
    assistantId: run.assistantId,
    content: run.content,
    think: run.think,
    usage: run.usage,
    toolMessageId: run.toolMessageId,
    toolParts: run.toolParts,
    startedAt: run.startedAt,
  };
}

/** 把一个 webContents 加入事件订阅（返回退订函数） */
export function subscribeCukoRuns(wc: any): () => void {
  subscribers.add(wc);
  const off = () => { subscribers.delete(wc); };
  try { wc.once('destroyed', off); } catch { /* ignore */ }
  return off;
}

/** 当前所有在跑的会话快照（窗口重开 / 切换会话时用来恢复现场） */
export function listCukoRuns(): CukoRunSnapshot[] {
  return Array.from(runs.values()).map(snapshotOf);
}

function insertMessage(msg: {
  id: string;
  sessionId: string;
  role: string;
  content: string;
  think?: string;
  usage?: any;
  /** [261123-q4h7tn-cuko-openai] 发给模型的原文（写入即固定） */
  sentRole?: string | null;
  sentText?: string | null;
  /** [261130-h4n8qw-cuko-openai-attachments] 固化的附件清单（写入即固定） */
  sentAttachments?: SentAttachment[] | null;
}): void {
  const db = getDb();
  if (!db) return;
  try {
    const now = nowLocalIso();
    db.prepare('INSERT INTO cuko_messages (id, session_id, role, content, think, usage_json, created_at, sent_role, sent_text, sent_attachments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(msg.id, msg.sessionId, msg.role, msg.content, msg.think || null, msg.usage ? JSON.stringify(msg.usage) : null, now, msg.sentRole || null, msg.sentText || null, msg.sentAttachments && msg.sentAttachments.length ? JSON.stringify(msg.sentAttachments) : null);
    db.prepare('UPDATE cuko_sessions SET updated_at = ? WHERE id = ?').run(now, msg.sessionId);
  } catch (err: any) {
    console.error('[Cuko] 消息落库失败:', err?.message || err);
  }
}

function persistProviderSessionId(sessionId: string, providerSessionId: string): void {
  const db = getDb();
  if (!db) return;
  try {
    const now = nowLocalIso();
    db.prepare('UPDATE cuko_sessions SET provider_session_id = ?, updated_at = ? WHERE id = ?')
      .run(providerSessionId, now, sessionId);
  } catch (err: any) {
    console.error('[Cuko] providerSessionId 落库失败:', err?.message || err);
  }
}

interface BuiltFirstInput {
  input: CukoRunInputPart[];
  /** 本轮实际注入的完整系统提示词（空串表示没有注入） */
  promptText: string;
}

/**
 * [261127-w3pd8n-cuko-default-workspace] 会话没绑定工作区：绑定默认目录、写回数据库、加入工作区列表。
 * 返回最终使用的目录；找不到可写目录时为空串（退回原来的行为）。
 */
function ensureSessionProjectDir(db: any, session: any): string {
  const current = String((session && session.project_dir) || '');
  if (current || !db || !session || !session.id) return current;
  const dir = resolveDefaultWorkspace();
  if (!dir) return '';
  try {
    db.prepare('UPDATE cuko_sessions SET project_dir = ? WHERE id = ?').run(dir, session.id);
    session.project_dir = dir;
  } catch (err: any) {
    console.error('[Cuko] 绑定默认工作区失败:', err?.message || err);
    return dir;
  }
  try {
    db.prepare('INSERT OR IGNORE INTO cuko_workspaces (path, name, created_at) VALUES (?, ?, ?)').run(dir, DEFAULT_WORKSPACE_NAME, nowLocalIso());
  } catch (err: any) {
    console.error('[Cuko] 默认工作区加入列表失败:', err?.message || err);
  }
  emit({ type: 'session-project', sessionId: String(session.id), projectDir: dir });
  return dir;
}

/** 首次对话（无 providerSessionId）时把系统提示词按 # 分段拼到 input 前面 */
function withSystemPrompt(input: CukoRunInputPart[], projectDir: string, providerSessionId: string): BuiltFirstInput {
  if (providerSessionId || !projectDir) return { input, promptText: '' };
  try {
    const built = buildPrompt({ providerId: 'cuko', selectedDir: projectDir });
    if (built.error || !built.prompt) return { input, promptText: '' };
    const segments = splitPromptByH1(built.prompt).filter((s) => s && s.trim());
    if (segments.length === 0) return { input, promptText: '' };
    return {
      input: [...segments.map((text) => ({ type: 'text', text })), ...input],
      promptText: built.prompt,
    };
  } catch (err: any) {
    console.error('[Cuko] 组装系统提示词失败:', err?.message || err);
    return { input, promptText: '' };
  }
}

/**
 * 首轮注入的完整提示词留档：
 * - cuko_sessions.system_prompt：会话级字段，切模型压缩时要用
 * - cuko_messages 里再插一条 role='system'，让消息表本身就能看到这次请求带了什么
 *   （渲染层 switchThread 会过滤 role='system'，聊天界面不展示）
 */
function persistSystemPrompt(sessionId: string, prompt: string): void {
  const db = getDb();
  if (!db) return;
  try {
    db.prepare('UPDATE cuko_sessions SET system_prompt = ? WHERE id = ?').run(prompt, sessionId);
  } catch (err: any) {
    console.error('[Cuko] 系统提示词落库失败:', err?.message || err);
    return;
  }
  try {
    // 同一段提示词重复注入（比如 provider 没返回 session id 又发了一轮）不重复插行
    const last = db.prepare("SELECT content FROM cuko_messages WHERE session_id = ? AND role = 'system' ORDER BY rowid DESC LIMIT 1").get(sessionId) as any;
    if (last && last.content === prompt) return;
    db.prepare('INSERT INTO cuko_messages (id, session_id, role, content, think, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), sessionId, 'system', prompt, null, null, nowLocalIso());
  } catch (err: any) {
    console.error('[Cuko] 系统提示词写入消息表失败:', err?.message || err);
  }
}

interface RoundResult {
  content: string;
  think: string;
  usage?: any;
  sawDone: boolean;
  aborted: boolean;
  error?: string;
  /** [261123-q4h7tn-cuko-openai] OpenAI 协议：本轮 assistant 原文（null = 不进历史） */
  sentText?: string | null;
}

/** 跑一轮请求：POST /v1/responses，解析 SSE，返回累计内容 */
async function streamRound(
  run: CukoRun,
  input: CukoRunInputPart[],
  providerSessionId: string,
  requestType: 'user' | 'tool',
): Promise<RoundResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (run.apiKey) headers.Authorization = 'Bearer ' + run.apiKey;

  const body: Record<string, any> = {
    cuckSessionId: run.sessionId,
    requestId: randomUUID(),
    model: run.modelId,
    // 顶层 type 区分请求来源：user=用户输入，tool=工具执行结果（compress 用于切模型压缩）
    type: requestType,
    input,
  };
  if (providerSessionId) body.providerSessionId = providerSessionId;

  let content = '';
  let think = '';
  let usage: any;
  let sawDone = false;
  let aborted = false;
  let error: string | undefined;
  let currentProviderSessionId = providerSessionId;

  const seeProviderSession = (value: string) => {
    if (!value || value === currentProviderSessionId) return;
    currentProviderSessionId = value;
    run.providerSessionId = value;
    persistProviderSessionId(run.sessionId, value);
    emit({ type: 'provider-session', sessionId: run.sessionId, providerSessionId: value });
  };

  const decoder = createSseDecoder((eventName, data) => {
    if (sawDone) return;
    if (eventName === 'message') {
      try {
        const payload = JSON.parse(data);
        if (payload.providerSessionId) seeProviderSession(payload.providerSessionId);
        let delta = '';
        if (Array.isArray(payload.output)) {
          delta = payload.output.map((x: any) => (typeof x === 'string' ? x : x && x.text ? x.text : '')).join('');
        } else if (typeof payload.output === 'string') {
          delta = payload.output;
        }
        const thinkDelta = typeof payload.think === 'string' ? payload.think : '';
        if (!delta && !thinkDelta) return;
        content += delta;
        think += thinkDelta;
        run.content = content;
        run.think = think;
        emit({ type: 'delta', sessionId: run.sessionId, assistantId: run.assistantId, delta, thinkDelta });
      } catch { /* 非 JSON 帧忽略 */ }
    } else if (eventName === 'done') {
      sawDone = true;
      try {
        const payload = JSON.parse(data);
        usage = payload.usage;
        if (payload.providerSessionId) seeProviderSession(payload.providerSessionId);
      } catch { /* ignore */ }
    } else if (eventName === 'error') {
      sawDone = true;
      try {
        const payload = JSON.parse(data);
        error = friendlyError(payload.code || 'internal_error', payload.message || '');
      } catch {
        error = data;
      }
      content += '\n\n⚠️ ' + error;
    }
  });

  const url = run.baseUrl.replace(/\/+$/, '') + '/v1/responses';
  const startedAt = Date.now();
  const logId = pushRequestLog({
    kind: 'run',
    sessionId: run.sessionId,
    model: run.modelId,
    url,
    type: requestType,
    protocol: 'cuko',
    requestParams: requestParamsOf(body, 'input'),
    input,
    providerSessionId: providerSessionId || undefined,
  });

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: tapRequestRaw(logId, headers, JSON.stringify(body)),
      signal: run.abort.signal,
    });
    finishRequestLog(logId, { httpStatus: response.status });
    if (!response.ok || !response.body) {
      let errText = 'HTTP ' + response.status;
      try { const t = tapResponseRaw(logId, await response.text()); if (t) errText += ': ' + t; } catch { /* ignore */ }
      throw new Error(errText);
    }
    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      decoder.push(tapResponseRaw(logId, textDecoder.decode(value, { stream: true })));
    }
    decoder.push(tapResponseRaw(logId, textDecoder.decode()));
    decoder.flush();
  } catch (err: any) {
    if (err?.name === 'AbortError' || run.aborted) {
      aborted = true;
      content += '\n\n（已停止）';
    } else {
      error = err?.message || '请求失败';
      content += '\n\n⚠️ ' + error;
    }
  }

  // [261123-q4h7tn-cuko-openai] 流读完却没收到 done / error：连接中途断开，回复不完整
  if (!aborted && !error && !sawDone) {
    error = '连接中断，回复不完整';
    content += '\n\n⚠️ ' + error;
  }
  run.content = content;
  run.think = think;
  run.usage = usage;
  finishRequestLog(logId, {
    status: error || aborted ? 'error' : 'ok',
    error: error || (aborted ? '已停止' : undefined),
    providerSessionId: run.providerSessionId || undefined,
    usage: normalizeUsage(usage),
    durationMs: Date.now() - startedAt,
  });
  return { content, think, usage, sawDone, aborted, error };
}

interface ToolExecResult {
  success: boolean;
  output?: string;
  error?: string;
}

/** 执行一组 cuckoo 代码块：发 tool-* 事件、落工具消息，返回每个脚本的结果 */
async function executeToolBlocks(run: CukoRun, blocks: string[]): Promise<ToolExecResult[]> {
  run.phase = 'tools';
  run.toolMessageId = randomUUID();
  run.toolParts = [];
  emit({ type: 'tool-start', sessionId: run.sessionId, toolMessageId: run.toolMessageId, parts: run.toolParts });

  const results: ToolExecResult[] = [];
  for (const code of blocks) {
    if (run.aborted) break;
    const toolCallId = randomUUID();
    const toolNames = extractToolNames(code);
    const part: any = {
      type: 'tool-call',
      toolCallId,
      toolName: toolNames.length ? toolNames.join(' + ') : 'cuckoo',
      args: {},
      argsText: code,
      result: undefined,
    };
    run.toolParts = [...(run.toolParts || []), part];
    emit({ type: 'tool-update', sessionId: run.sessionId, toolMessageId: run.toolMessageId, parts: run.toolParts });

    let r: ToolExecResult;
    try {
      r = await jsRunner.run(code, run.projectDir || null, run.windowId, {});
    } catch (err: any) {
      r = { success: false, error: err?.message || '执行失败' };
    }
    results.push(r);
    run.toolParts = (run.toolParts || []).map((p: any) =>
      p.toolCallId === toolCallId
        ? { ...p, result: r.success ? (r.output || '') : (r.error || ''), isError: !r.success }
        : p,
    );
    emit({ type: 'tool-update', sessionId: run.sessionId, toolMessageId: run.toolMessageId, parts: run.toolParts });
  }

  insertMessage({
    id: run.toolMessageId,
    sessionId: run.sessionId,
    role: 'assistant',
    content: JSON.stringify(run.toolParts || []),
    ...toolSentFields(run, results, blocks.length),
  });
  emit({ type: 'tool-complete', sessionId: run.sessionId, toolMessageId: run.toolMessageId, parts: run.toolParts });
  return results;
}

/** 工具执行结果 → 下一轮 input（回复语 + 每个结果） */
function buildToolInput(results: ToolExecResult[]): CukoRunInputPart[] {
  let phrase = '执行了 ' + results.length + ' 个脚本';
  try {
    const picked = pickJsResultPhrase(results.length || 1);
    if (picked) phrase = picked;
  } catch { /* 用默认回复语 */ }
  return [
    { type: 'text', text: phrase },
    ...results.map((r) => ({
      type: 'text',
      text: r.success ? (r.output || '(脚本执行完成，无输出)') : '错误原因: ' + (r.error || '未知错误'),
    })),
  ];
}

/** 运行主循环：请求 → 落库 → 有 cuckoo 块则执行工具 → 下一轮
 *  initialContent：切模型压缩的回复里已有 cuckoo 块时，先执行它们再继续 */
async function runLoop(run: CukoRun, initialContent?: string): Promise<void> {
  let currentInput = run.initialInput;
  let requestType: 'user' | 'tool' = 'user';
  try {
    if (initialContent) {
      const blocks = extractCuckooBlocks(initialContent);
      if (blocks.length === 0) {
        finishRun(run, 'complete');
        return;
      }
      const results = await executeToolBlocks(run, blocks);
      if (run.aborted) {
        finishRun(run, 'cancelled');
        return;
      }
      requestType = 'tool';
      currentInput = buildToolInput(results);
    }
    for (;;) {
      if (run.aborted) break;

      const assistantId = randomUUID();
      run.assistantId = assistantId;
      run.phase = 'streaming';
      run.content = '';
      run.think = '';
      run.usage = undefined;
      run.toolMessageId = undefined;
      run.toolParts = undefined;
      emit({ type: 'run-start', sessionId: run.sessionId, runId: run.runId, assistantId, startedAt: run.startedAt });

      // [261123-q4h7tn-cuko-openai] 按协议分流：OpenAI 每轮从库里重放原文，Cuko 只发增量
      const round = run.protocol === 'openai'
        ? await streamOpenAiRound(run)
        : run.protocol === 'anthropic'
          ? await streamAnthropicRound(run)
          : await streamRound(run, currentInput, run.providerSessionId, requestType);

      insertMessage({
        id: assistantId,
        sessionId: run.sessionId,
        role: 'assistant',
        content: round.content,
        think: round.think,
        usage: round.usage,
        // [261123-q4h7tn-cuko-openai] OpenAI 协议：出错 / 断开 / 停止无输出的回复标 none（不进历史，切模型补齐时也不再处理）
        sentRole: isReplayProtocol(run.protocol) ? (round.sentText ? 'assistant' : 'none') : null,
        sentText: round.sentText || null,
      });
      emit({
        type: 'round-complete',
        sessionId: run.sessionId,
        assistantId,
        content: round.content,
        think: round.think,
        usage: round.usage,
        status: round.aborted ? 'cancelled' : round.error ? 'error' : 'complete',
      });

      // 中断 / 出错不执行工具
      // [261123-q4h7tn-cuko-openai] 中断不执行工具；出错 / 中途断开同样不执行，并以 error 结束运行
      if (round.aborted) break;
      if (round.error || !round.sawDone) {
        finishRun(run, 'error', round.error || '连接中断，回复不完整');
        return;
      }

      const blocks = extractCuckooBlocks(round.content);
      if (blocks.length === 0) {
        // [261126-q7mxk2-cuko-message-queue] 本轮没调工具：有插话就作为新的用户消息继续，运行不结束
        const steer = takeSteerInput(run);
        if (steer.length === 0) break;
        requestType = 'user';
        currentInput = steer;
        continue;
      }

      const results = await executeToolBlocks(run, blocks);
      if (run.aborted) break;
      // 工具循环回传：input 元素仍是 text，靠外层 type: "tool" 区分
      requestType = 'tool';
      currentInput = buildToolInput(results);
      // [261126-q7mxk2-cuko-message-queue] 插话：跟这一轮的工具结果一起发（OpenAI 协议已落库，按相邻同角色合并）
      currentInput = [...currentInput, ...takeSteerInput(run)];
    }
  } catch (err: any) {
    finishRun(run, run.aborted ? 'cancelled' : 'error', err?.message || String(err));
    return;
  }
  finishRun(run, run.aborted ? 'cancelled' : 'complete');
}

// ================= [261126-q7mxk2-cuko-message-queue] 消息队列 =================

/** 用户消息落库格式：与界面 serializeUserMessage 一致，没有附件就存纯文本（界面才能正常显示） */
function storedUserText(text: string): string {
  return text;
}

/** 取出插话通道全部消息：每条落库成用户消息并推给界面，返回要拼进下一轮的 input */
function takeSteerInput(run: CukoRun): CukoRunInputPart[] {
  const parts: CukoRunInputPart[] = [];
  for (const item of cukoQueue.takeSteer(run.sessionId)) {
    const text = String(item.text || '');
    if (!text.trim()) continue;
    const id = randomUUID();
    const content = storedUserText(text);
    const replay = isReplayProtocol(run.protocol);
    insertMessage({ id, sessionId: run.sessionId, role: 'user', content, sentRole: replay ? 'user' : null, sentText: replay ? text : null });
    emit({ type: 'user-message', sessionId: run.sessionId, messageId: id, content, source: 'steer' });
    parts.push({ type: 'text', text });
  }
  return parts;
}

/** 正在续发的会话：防止「运行刚结束」和「界面入队」同时触发续发，开出两个运行 */
const drainingQueues = new Set<string>();

async function drainCukoQueue(sessionId: string): Promise<void> {
  if (runs.has(sessionId) || drainingQueues.has(sessionId) || cukoQueue.isPaused(sessionId)) return;
  drainingQueues.add(sessionId);
  try {
    await drainQueueOnce(sessionId);
  } finally {
    drainingQueues.delete(sessionId);
  }
}

/** 续发一次：先发残留的插话，再发普通排队第一条；启动失败就放回队首并暂停 */
async function drainQueueOnce(sessionId: string): Promise<void> {
  let items = cukoQueue.takeSteer(sessionId);
  if (items.length === 0) {
    const next = cukoQueue.takeNext(sessionId);
    if (!next) return;
    items = [next];
  }
  const text = items.map((x) => x.text).join('\n\n');
  const last = items[items.length - 1];
  const windowId = last ? last.windowId : null;
  let result: { success: boolean; error?: string };
  try {
    result = await startCukoRun({
      sessionId,
      input: [{ type: 'text', text }],
      userMessage: { id: randomUUID(), content: storedUserText(text) },
      windowId,
      fromQueue: true,
    });
  } catch (err: any) {
    result = { success: false, error: err?.message || String(err) };
  }
  if (result.success) return;
  // 启动失败：消息放回队首（不丢）；不是因为别的运行抢先开始，才暂停并提示界面
  const back = cukoQueue.enqueue(sessionId, text, { windowId });
  if (back.item) cukoQueue.move(sessionId, back.item.id, { lane: 'queue', insertAfter: null });
  if (!runs.has(sessionId)) {
    cukoQueue.pause(sessionId);
    emit({ type: 'queue-error', sessionId, error: result.error || '排队消息发送失败' });
  }
}

/** [261126-q7mxk2-cuko-message-queue] 界面改了队列：当前没有运行就接着发（resume=true 时先恢复暂停的队列） */
export function kickCukoQueue(sessionId: string, options?: { resume?: boolean }): void {
  const sid = String(sessionId || '');
  if (!sid || runs.has(sid)) return;
  if (options && options.resume) cukoQueue.resume(sid);
  void drainCukoQueue(sid);
}

/** [261126-q7mxk2-cuko-message-queue] 立即发送某条：移到插话通道最前；空闲时恢复队列并马上发 */
export function runQueueItemNow(sessionId: string, itemId: string): { success: boolean; error?: string } {
  const sid = String(sessionId || '');
  const r = cukoQueue.move(sid, itemId, { lane: 'steer', insertAfter: null });
  if (!r.success) return { success: false, error: r.error };
  kickCukoQueue(sid, { resume: true });
  return { success: true };
}

function finishRun(run: CukoRun, status: CukoRunStatus, error?: string): void {
  if (run.finished) return;
  run.finished = true;
  runs.delete(run.sessionId);
  emit({ type: 'run-complete', sessionId: run.sessionId, runId: run.runId, status, error });
  // [261126-q7mxk2-cuko-message-queue] 正常结束：接着发队列里的下一条；停止 / 出错：队列暂停（消息保留）
  if (status === 'complete') void drainCukoQueue(run.sessionId);
  else cukoQueue.pause(run.sessionId);
}

/** 启动一个会话的后台运行；同一会话同时只允许一个 */
// [261127-w3pd8n] code：no-model / provider-missing / api-key，界面据此弹窗引导去设置模型
export async function startCukoRun(params: StartRunParams): Promise<{ success: boolean; runId?: string; error?: string; code?: string }> {
  const sessionId = String(params?.sessionId || '');
  if (!sessionId) return { success: false, error: '缺少会话 ID' };
  if (runs.has(sessionId)) return { success: false, error: '该会话正在运行，请先停止' };

  const db = getDb();
  if (!db) return { success: false, error: '数据库未就绪' };

  let session: any;
  try {
    session = db.prepare('SELECT * FROM cuko_sessions WHERE id = ?').get(sessionId);
  } catch (err: any) {
    return { success: false, error: err?.message || '读取会话失败' };
  }
  if (!session) return { success: false, error: '会话不存在' };
  if (!session.provider_id || !session.model_id) return { success: false, error: '尚未选择模型，请先配置', code: 'no-model' };

  let provider: any;
  try {
    provider = db.prepare('SELECT * FROM cuko_providers WHERE id = ?').get(session.provider_id);
  } catch (err: any) {
    return { success: false, error: err?.message || '读取 Provider 失败' };
  }
  if (!provider || !provider.base_url) return { success: false, error: 'Provider 不存在，请重新配置', code: 'provider-missing' };
  // [261123-q4h7tn-cuko-openai] 库里的密钥是密文，用前解密；解不开就明确报错，不要拿空密钥去撞 401
  let providerApiKey = '';
  if (provider.api_key) {
    try {
      providerApiKey = await decryptSecret(provider.api_key);
    } catch (err: any) {
      return { success: false, error: '无法解密 API 密钥：' + String((err && err.message) || err) + '（可能在设置页重新填写）', code: 'api-key' };
    }
  }
  // [261126-q7mxk2-cuko-message-queue] 解密期间可能已有别的运行开始（队列续发 / 重复发送），再查一次
  if (runs.has(sessionId)) return { success: false, error: '该会话正在运行，请先停止' };

  const input = Array.isArray(params.input) ? params.input.filter((p) => p && typeof p.type === 'string') : [];
  if (input.length === 0) return { success: false, error: '消息内容为空' };

  const protocol = normalizeProtocol(provider.protocol);
  const providerSessionId = session.provider_session_id || '';
  // [261127-w3pd8n-cuko-default-workspace] 没绑定工作区就用默认目录，保证第一条消息带系统提示词
  const projectDir = ensureSessionProjectDir(db, session);
  let firstInput: CukoRunInputPart[] = input;
  if (isReplayProtocol(protocol)) {
    // [261123-q4h7tn-cuko-openai] 用户消息由主进程落库并固定原文（第一条拼上系统提示词）
    const prep = prepareOpenAiUserTurn(sessionId, projectDir, params.userMessage);
    if (!prep.ok) return { success: false, error: prep.error };
  } else {
    const first = withSystemPrompt(input, projectDir, providerSessionId);
    firstInput = first.input;
    if (first.promptText) persistSystemPrompt(sessionId, first.promptText);
    // 新版界面把用户消息交给主进程落库；旧版界面自己存（不传 userMessage）
    if (params.userMessage && params.userMessage.id) {
      insertMessage({ id: params.userMessage.id, sessionId, role: 'user', content: String(params.userMessage.content ?? '') });
    }
  }

  const run: CukoRun = {
    sessionId,
    runId: randomUUID(),
    phase: 'streaming',
    assistantId: '',
    content: '',
    think: '',
    usage: undefined,
    toolMessageId: undefined,
    toolParts: undefined,
    startedAt: Date.now(),
    abort: new AbortController(),
    aborted: false,
    finished: false,
    providerSessionId,
    projectDir,
    baseUrl: provider.base_url,
    apiKey: providerApiKey,
    authMode: normalizeAuthMode(provider.auth_mode),
    modelId: session.model_id,
    initialInput: firstInput,
    protocol,
    windowId: typeof params.windowId === 'number' ? params.windowId : null,
  };

  // [261126-q7mxk2-cuko-message-queue] 用户手动发送 → 恢复暂停的队列；队列发起 → 把这条用户消息推给界面
  if (params.fromQueue) {
    if (params.userMessage && params.userMessage.id) {
      emit({ type: 'user-message', sessionId, messageId: params.userMessage.id, content: String(params.userMessage.content ?? ''), source: 'queue' });
    }
  } else {
    cukoQueue.resume(sessionId);
  }
  runs.set(sessionId, run);
  // 不 await：IPC 立即返回，循环在后台继续跑（窗口关了也跑）
  void runLoop(run);
  return { success: true, runId: run.runId };
}

export interface ContinueAfterSwitchParams {
  sessionId: string;
  assistantId: string;
  windowId?: number | null;
}

/**
 * 切模型压缩的回复里如果带 cuckoo 工具块，从这条助手消息继续：
 * 先执行工具，再把结果以顶层 type:"tool" 发给新模型，进入正常循环。
 */
export async function continueAfterSwitch(params: ContinueAfterSwitchParams): Promise<{
  success: boolean;
  runId?: string;
  skipped?: boolean;
  error?: string;
}> {
  const sessionId = String(params?.sessionId || '');
  const assistantId = String(params?.assistantId || '');
  if (!sessionId || !assistantId) return { success: false, error: '参数不完整' };
  if (runs.has(sessionId)) return { success: false, error: '该会话正在运行' };

  const db = getDb();
  if (!db) return { success: false, error: '数据库未就绪' };

  let session: any;
  try {
    session = db.prepare('SELECT * FROM cuko_sessions WHERE id = ?').get(sessionId);
  } catch (err: any) {
    return { success: false, error: err?.message || '读取会话失败' };
  }
  if (!session) return { success: false, error: '会话不存在' };
  if (!session.provider_id || !session.model_id) return { success: false, error: '尚未选择模型，请先配置' };
  if (!session.provider_session_id) return { success: false, error: '缺少 Provider 会话状态，请重新切换模型' };

  let provider: any;
  try {
    provider = db.prepare('SELECT * FROM cuko_providers WHERE id = ?').get(session.provider_id);
  } catch (err: any) {
    return { success: false, error: err?.message || '读取 Provider 失败' };
  }
  if (!provider || !provider.base_url) return { success: false, error: 'Provider 不存在，请重新配置' };
  // [261123-q4h7tn-cuko-openai] 同上：密文先解密
  let providerApiKey = '';
  if (provider.api_key) {
    try {
      providerApiKey = await decryptSecret(provider.api_key);
    } catch (err: any) {
      return { success: false, error: '无法解密 API 密钥：' + String((err && err.message) || err) + '（可在设置页重新填写）' };
    }
  }

  let msg: any;
  try {
    msg = db.prepare("SELECT content FROM cuko_messages WHERE id = ? AND session_id = ? AND role = 'assistant'").get(assistantId, sessionId);
  } catch (err: any) {
    return { success: false, error: err?.message || '读取回复失败' };
  }
  if (!msg) return { success: false, error: '找不到切模型回复' };

  const content = String(msg.content || '');
  if (extractCuckooBlocks(content).length === 0) return { success: true, skipped: true };

  const run: CukoRun = {
    sessionId,
    runId: randomUUID(),
    phase: 'tools',
    assistantId: '',
    content: '',
    think: '',
    usage: undefined,
    toolMessageId: undefined,
    toolParts: undefined,
    startedAt: Date.now(),
    abort: new AbortController(),
    aborted: false,
    finished: false,
    providerSessionId: session.provider_session_id,
    projectDir: ensureSessionProjectDir(db, session),
    baseUrl: provider.base_url,
    apiKey: providerApiKey,
    authMode: normalizeAuthMode(provider.auth_mode),
    modelId: session.model_id,
    initialInput: [],
    windowId: typeof params.windowId === 'number' ? params.windowId : null,
  };

  runs.set(sessionId, run);
  void runLoop(run, content);
  return { success: true, runId: run.runId };
}


/** 停止某个会话的后台运行 */
export function cancelCukoRun(sessionId: string): { success: boolean; error?: string } {
  const run = runs.get(String(sessionId || ''));
  if (!run) return { success: false, error: '没有正在运行的任务' };
  // [261126-q7mxk2-cuko-message-queue] 先暂停队列：这次停止后不自动发下一条，消息保留
  cukoQueue.pause(run.sessionId);
  run.aborted = true;
  try { run.abort.abort(); } catch { /* ignore */ }
  return { success: true };
}

export interface SwitchModelParams {
  sessionId: string;
  providerId: string;
  modelId: string;
  /** 已压缩好的历史（每条消息一个 text 元素），由渲染层按规则生成 */
  history: Array<{ type: string; text: string }>;
}

/**
 * 切换模型：把历史对话以 type: "compress" 发给新模型，建立新的 Provider 会话状态，
 * 成功后才更新库里的 provider/model/provider_session_id。
 * 失败不改任何绑定，让用户可以重试或留在旧模型上。
 */
export async function switchModelWithHistory(params: SwitchModelParams): Promise<{
  success: boolean;
  error?: string;
  providerSessionId?: string;
  inputCount?: number;
  /** 压缩请求本身也是一次 /v1/responses，模型返回的正文要展示并落库 */
  reply?: { id: string; content: string; think?: string; usage?: any };
  /** 回复里是否带 cuckoo 工具块（需要继续执行工具） */
  hasToolBlocks?: boolean;
}> {
  const sessionId = String(params?.sessionId || '');
  const providerId = String(params?.providerId || '');
  const modelId = String(params?.modelId || '');
  if (!sessionId || !providerId || !modelId) return { success: false, error: '参数不完整' };
  if (runs.has(sessionId)) return { success: false, error: '该会话正在运行，请先停止再切换模型' };

  const db = getDb();
  if (!db) return { success: false, error: '数据库未就绪' };

  let session: any;
  let provider: any;
  try {
    session = db.prepare('SELECT * FROM cuko_sessions WHERE id = ?').get(sessionId);
    provider = db.prepare('SELECT * FROM cuko_providers WHERE id = ?').get(providerId);
  } catch (err: any) {
    return { success: false, error: err?.message || '读取配置失败' };
  }
  if (!session) return { success: false, error: '会话不存在' };
  if (!provider || !provider.base_url) return { success: false, error: 'Provider 不存在' };
  // [261123-q4h7tn-cuko-openai] 目标是 OpenAI 协议：历史本来就在本地，不发 compress，直接改绑定并补齐原文
  const nextProtocol = normalizeProtocol(provider.protocol);
  if (nextProtocol === 'openai' || nextProtocol === 'anthropic') return switchToOpenAiModel(db, session, providerId, modelId);

  const history = Array.isArray(params.history)
    ? params.history.filter((p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.trim())
    : [];
  if (history.length === 0) return { success: false, error: '没有可同步的历史内容' };

  // 新模型没有旧的会话状态，系统提示词要重新给一遍，否则它不知道工具怎么用
  const systemPrompt = String(session.system_prompt || '').trim();
  const systemParts = systemPrompt
    ? splitPromptByH1(systemPrompt).filter((s) => s && s.trim()).map((text) => ({ type: 'text', text }))
    : [];
  const input = [...systemParts, ...history];

  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  // [261123-q4h7tn-cuko-openai] 密文先解密再发
  if (provider.api_key) {
    try {
      const key = await decryptSecret(provider.api_key);
      if (key) headers.Authorization = 'Bearer ' + key;
    } catch (err: any) {
      return { success: false, error: '无法解密 API 密钥：' + String((err && err.message) || err) + '（可在设置页重新填写）' };
    }
  }

  const body: Record<string, any> = {
    cuckSessionId: sessionId,
    requestId: randomUUID(),
    model: modelId,
    input,
    type: 'compress',
  };

  let providerSessionId = '';
  let remoteError = '';
  let replyContent = '';
  let replyThink = '';
  let replyUsage: any;
  const decoder = createSseDecoder((eventName, data) => {
    if (eventName === 'message' || eventName === 'done') {
      try {
        const payload = JSON.parse(data);
        if (payload && payload.providerSessionId) providerSessionId = String(payload.providerSessionId);
        if (eventName === 'message') {
          let delta = '';
          if (Array.isArray(payload.output)) {
            delta = payload.output.map((x: any) => (typeof x === 'string' ? x : x && x.text ? x.text : '')).join('');
          } else if (typeof payload.output === 'string') {
            delta = payload.output;
          }
          replyContent += delta;
          if (typeof payload.think === 'string') replyThink += payload.think;
        } else {
          replyUsage = payload.usage;
        }
      } catch { /* 非 JSON 帧忽略 */ }
    } else if (eventName === 'error') {
      try {
        const payload = JSON.parse(data);
        remoteError = friendlyError(payload.code || 'internal_error', payload.message || '');
      } catch {
        remoteError = data;
      }
    }
  });

  const url = String(provider.base_url).replace(/\/+$/, '') + '/v1/responses';
  const startedAt = Date.now();
  const logId = pushRequestLog({
    kind: 'compress',
    sessionId,
    model: modelId,
    url,
    type: 'compress',
    protocol: 'cuko',
    requestParams: requestParamsOf(body, 'input'),
    input,
  });
  const fail = (message: string) => {
    finishRequestLog(logId, { status: 'error', error: message, durationMs: Date.now() - startedAt });
    return { success: false, error: message };
  };

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: tapRequestRaw(logId, headers, JSON.stringify(body)),
    });
    finishRequestLog(logId, { httpStatus: response.status });
    if (!response.ok || !response.body) {
      let errText = 'HTTP ' + response.status;
      try { const t = tapResponseRaw(logId, await response.text()); if (t) errText += ': ' + t; } catch { /* ignore */ }
      return fail(errText);
    }
    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      decoder.push(tapResponseRaw(logId, textDecoder.decode(value, { stream: true })));
    }
    decoder.push(tapResponseRaw(logId, textDecoder.decode()));
    decoder.flush();
  } catch (err: any) {
    return fail(err?.message || '历史同步请求失败');
  }

  if (remoteError) return fail(remoteError);

  try {
    const now = nowLocalIso();
    db.prepare('UPDATE cuko_sessions SET provider_id = ?, model_id = ?, provider_session_id = ?, updated_at = ? WHERE id = ?')
      .run(providerId, modelId, providerSessionId || null, now, sessionId);
  } catch (err: any) {
    return fail(err?.message || '保存模型绑定失败');
  }

  // 压缩请求的返回正文同样落库 + 回传渲染层展示（它也是一次正常的 responses 请求）
  let reply: { id: string; content: string; think?: string; usage?: any } | undefined;
  if (replyContent.trim() || replyThink.trim()) {
    const replyId = randomUUID();
    insertMessage({
      id: replyId,
      sessionId,
      role: 'assistant',
      content: replyContent,
      think: replyThink,
      usage: replyUsage,
    });
    reply = { id: replyId, content: replyContent, think: replyThink || undefined, usage: replyUsage };
  }

  finishRequestLog(logId, {
    status: 'ok',
    providerSessionId: providerSessionId || undefined,
    usage: normalizeUsage(replyUsage),
    durationMs: Date.now() - startedAt,
  });
  return {
    success: true,
    providerSessionId,
    inputCount: input.length,
    reply,
    hasToolBlocks: !!reply && extractCuckooBlocks(reply.content).length > 0,
  };
}

/** 进程退出前停掉所有运行 */
export function cancelAllCukoRuns(): void {
  for (const run of runs.values()) {
    run.aborted = true;
    try { run.abort.abort(); } catch { /* ignore */ }
  }
}

// ================= [261123-q4h7tn-cuko-openai] OpenAI 兼容协议（Chat Completions） =================
// 设计见 docs/requirements/261123-q4h7tn-cuko-openai.md：
// 原文写入即固定、每轮原样重放（前缀不变以命中缓存）；失败尝试不进历史；临时错误原样重发重试。

/** 与网页模式一致：单个脚本结果超过这个长度就截断 */
const OPENAI_TOOL_OUTPUT_MAX = 15000;

function truncateToolOutput(text: string): string {
  const s = String(text ?? '').trim();
  return s.length > OPENAI_TOOL_OUTPUT_MAX ? s.slice(0, OPENAI_TOOL_OUTPUT_MAX) + '\n...[输出过长已截断]...' : s;
}

/** 工具卡片的原文（仅 OpenAI 协议）：回复语 + 每个脚本「标题 + 结果」；被停止没跑的脚本标为未执行 */
function toolSentFields(run: CukoRun, results: ToolExecResult[], total: number): { sentRole?: string; sentText?: string } {
  if (!isReplayProtocol(run.protocol)) return {};
  const items: ToolRunItem[] = [];
  for (let i = 0; i < total; i++) {
    const r = results[i];
    if (!r) items.push({ status: 'skipped' });
    else if (r.success) items.push({ status: 'ok', text: truncateToolOutput(r.output || '') });
    else items.push({ status: 'error', text: r.error || '未知错误' });
  }
  let phrase = '执行了 ' + total + ' 个脚本，结果如下：';
  try {
    const picked = pickJsResultPhrase(total || 1);
    if (picked) phrase = picked;
  } catch { /* 用默认回复语 */ }
  let template = '';
  try {
    template = pickJsResultItemTemplate();
  } catch { /* 用默认标题 */ }
  const title = template ? (i: number, ok: boolean) => formatJsResultItemTitle(template, i, ok) : undefined;
  return { sentRole: 'user', sentText: buildToolSentText(phrase, items, title) };
}

/** 首轮完整系统提示词（未绑定工作区时为空） */
function buildSystemPromptText(projectDir: string): string {
  if (!projectDir) return '';
  try {
    const built = buildPrompt({ providerId: 'cuko', selectedDir: projectDir });
    if (built.error || !built.prompt) return '';
    return String(built.prompt).trim();
  } catch (err: any) {
    console.error('[Cuko] 组装系统提示词失败:', err?.message || err);
    return '';
  }
}

type PrepareUserTurnResult = { ok: true } | { ok: false; error: string };

/**
 * [261130-h4n8qw-cuko-openai-attachments] 图片 → data URL。
 * 读的是固化文件（有压缩就用压缩那份）；读不到返回 null，交给句柄文本兜底。
 */
function loadAttachmentDataUrl(att: SentAttachment, absPath: string): string | null {
  const target = att.normPath ? resolveAttachmentFsPath(att.normPath) : absPath;
  if (!target) return null;
  try {
    const buf = readFileSync(target);
    const mime = att.normPath ? 'image/jpeg' : attachmentMime(att);
    return 'data:' + mime + ';base64,' + buf.toString('base64');
  } catch {
    return null;
  }
}

/** [261130-h4n8qw] 附件清单一次性固化（读字节、算哈希、图片压缩）；之后每轮重放只读它 */
function resolveUserAttachments(raw: string): { ok: true; attachments: SentAttachment[] } | { ok: false; error: string } {
  const metas = parseStoredAttachmentMeta(raw);
  if (metas.length === 0) return { ok: true, attachments: [] };
  return prepareSentAttachments(metas);
}

/** OpenAI 协议：用户消息由主进程落库并固定原文；会话还没有任何原文时拼上系统提示词 */
function prepareOpenAiUserTurn(sessionId: string, projectDir: string, userMessage: StartRunParams['userMessage']): PrepareUserTurnResult {
  if (!userMessage || !userMessage.id) {
    return { ok: false, error: 'OpenAI 协议需要由主进程保存用户消息，当前界面版本过旧，请更新后重试' };
  }
  const raw = String(userMessage.content ?? '');
  const parsed = parseStoredUserContent(raw);
  const prepared = resolveUserAttachments(raw);
  if (!prepared.ok) return prepared;
  const db = getDb();
  if (!db) return { ok: false, error: '数据库未就绪' };
  let isFirst = true;
  try {
    const row = db.prepare("SELECT COUNT(*) AS c FROM cuko_messages WHERE session_id = ? AND sent_text IS NOT NULL AND sent_text != ''").get(sessionId) as any;
    isFirst = !row || !row.c;
  } catch (err: any) {
    return { ok: false, error: '读取历史失败：' + (err?.message || String(err)) };
  }
  let sentText = parsed.text;
  if (isFirst) {
    const prompt = buildSystemPromptText(projectDir);
    if (prompt) {
      persistSystemPrompt(sessionId, prompt);
      sentText = composeFirstUserText(prompt, sentText);
    }
  }
  // [261130-h4n8qw] 纯附件消息允许没有文字：只要附件存在就不算空
  if (!sentText.trim() && prepared.attachments.length === 0) return { ok: false, error: '消息内容为空' };
  insertMessage({ id: userMessage.id, sessionId, role: 'user', content: raw, sentRole: 'user', sentText, sentAttachments: prepared.attachments });
  return { ok: true };
}

interface OpenAiRequestOptions {
  extraParams: Record<string, any> | null;
  maxTokens: number | null;
  reasoning: ReasoningRequest | null;
  /** [261130-h4n8qw] 模型是否声明支持图片输入；undefined 表示接口没说（先按支持发，见档案 5） */
  imagesAllowed?: boolean;
}

function parseMetaJson(text: unknown): ModelMeta | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as ModelMeta) : null;
  } catch {
    return null;
  }
}

/** 每轮请求前从库里读：额外参数、模型最大输出、会话思考强度（改了从下一次请求生效） */
function loadOpenAiRequestOptions(run: CukoRun): OpenAiRequestOptions {
  const out: OpenAiRequestOptions = { extraParams: null, maxTokens: null, reasoning: null };
  const db = getDb();
  if (!db) return out;
  try {
    const session = db.prepare('SELECT provider_id, reasoning_effort FROM cuko_sessions WHERE id = ?').get(run.sessionId) as any;
    const providerId = session?.provider_id || '';
    const provider = db.prepare('SELECT extra_params, reasoning_field, disable_reasoning_params FROM cuko_providers WHERE id = ?').get(providerId) as any;
    const model = db.prepare('SELECT api_meta, user_meta FROM cuko_models WHERE provider_id = ? AND model_id = ?').get(providerId, run.modelId) as any;
    const extra = parseJsonObjectParam(String(provider?.extra_params || ''));
    if (extra.ok) out.extraParams = extra.value;
    const meta = effectiveModelMeta(parseMetaJson(model?.api_meta), parseMetaJson(model?.user_meta));
    // [261130-h4n8qw] 接口/用户明确声明了输入类型才据此判断；没说就按支持发
    const modalities = (meta as any)?.inputModalities;
    if (Array.isArray(modalities)) out.imagesAllowed = modalities.includes('image');
    if (typeof meta.maxTokens === 'number' && meta.maxTokens > 0) out.maxTokens = meta.maxTokens;
    const disable = parseJsonObjectParam(String(provider?.disable_reasoning_params || ''));
    out.reasoning = reasoningRequestOf(meta, session?.reasoning_effort, {
      field: provider?.reasoning_field || null,
      disableParams: disable.ok ? disable.value : null,
    });
  } catch (err: any) {
    console.error('[Cuko] 读取 OpenAI 请求参数失败:', err?.message || err);
  }
  return out;
}

/** 等待 ms 毫秒；期间被停止返回 false */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface OpenAiAttempt {
  content: string;
  think: string;
  usage?: any;
  sawDone: boolean;
  aborted: boolean;
  httpStatus?: number;
  networkError: boolean;
  streamError?: string;
  errorText?: string;
}

/** 一次 Chat Completions 请求（流式）；每次尝试都记一条请求日志 */
async function openAiAttempt(run: CukoRun, url: string, headers: Record<string, string>, bodyText: string, logInput: any[], attempt: number, requestParams?: Record<string, any>): Promise<OpenAiAttempt> {
  const parser = createChatStreamParser((delta, thinkDelta) => {
    run.content += delta;
    run.think += thinkDelta;
    emit({ type: 'delta', sessionId: run.sessionId, assistantId: run.assistantId, delta, thinkDelta });
  });
  const startedAt = Date.now();
  const logId = pushRequestLog({
    kind: 'run',
    sessionId: run.sessionId,
    model: run.modelId,
    url,
    type: attempt > 0 ? 'openai（第 ' + attempt + ' 次重试）' : 'openai',
    protocol: 'openai',
    attempt: attempt + 1,
    maxAttempts: MAX_RETRIES + 1,
    requestParams,
    input: logInput,
  });
  let httpStatus: number | undefined;
  let networkError = false;
  let aborted = false;
  let errorText: string | undefined;
  try {
    const response = await fetch(url, { method: 'POST', headers, body: tapRequestRaw(logId, headers, bodyText), signal: run.abort.signal });
    httpStatus = response.status;
    finishRequestLog(logId, { httpStatus });
    if (!response.ok || !response.body) {
      let detail = '';
      try {
        detail = tapResponseRaw(logId, await response.text());
      } catch { /* ignore */ }
      errorText = 'HTTP ' + response.status + (detail ? ': ' + detail.slice(0, 2000) : '');
    } else {
      const reader = response.body.getReader();
      const textDecoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(tapResponseRaw(logId, textDecoder.decode(value, { stream: true })));
      }
      parser.push(tapResponseRaw(logId, textDecoder.decode()));
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' || run.aborted) {
      aborted = true;
    } else {
      networkError = true;
      errorText = err?.message || '网络错误';
    }
  }
  if (run.aborted) aborted = true;
  const res = parser.finish();
  const failed = aborted || !!errorText || !!res.error || !res.sawDone;
  finishRequestLog(logId, {
    status: failed ? 'error' : 'ok',
    error: aborted ? '已停止' : (errorText || res.error || (res.sawDone ? undefined : '连接中断，回复不完整')),
    usage: res.usage,
    durationMs: Date.now() - startedAt,
  });
  return {
    content: res.content,
    think: res.think,
    usage: res.usage,
    sawDone: res.sawDone,
    aborted,
    httpStatus,
    networkError,
    streamError: res.error,
    errorText: errorText || res.error,
  };
}

// ================= [261205-r3qb6b-cuko-anthropic] Anthropic Messages 协议 =================

interface AnthropicRequestOptions {
  extraParams: Record<string, any> | null;
  maxTokens: number | null;
  imagesAllowed?: boolean;
  meta: ModelMeta | null;
  effort: string | null;
  /** 选 off 时合并进请求体（DeepSeek 要显式 thinking.disabled） */
  disableParams: Record<string, any> | null;
}

/** [261205-r3qb6b-cuko-anthropic] 每轮请求前从库里读：额外参数、关闭思考参数、模型设置、会话思考档位 */
function loadAnthropicRequestOptions(run: CukoRun): AnthropicRequestOptions {
  const out: AnthropicRequestOptions = { extraParams: null, maxTokens: null, meta: null, effort: null, disableParams: null };
  const db = getDb();
  if (!db) return out;
  try {
    const session = db.prepare('SELECT provider_id, reasoning_effort FROM cuko_sessions WHERE id = ?').get(run.sessionId) as any;
    const providerId = session?.provider_id || '';
    const provider = db.prepare('SELECT extra_params, disable_reasoning_params FROM cuko_providers WHERE id = ?').get(providerId) as any;
    const model = db.prepare('SELECT api_meta, user_meta FROM cuko_models WHERE provider_id = ? AND model_id = ?').get(providerId, run.modelId) as any;
    const extra = parseJsonObjectParam(String(provider?.extra_params || ''));
    if (extra.ok) out.extraParams = extra.value;
    const disable = parseJsonObjectParam(String(provider?.disable_reasoning_params || ''));
    if (disable.ok) out.disableParams = disable.value;
    out.meta = effectiveModelMeta(parseMetaJson(model?.api_meta), parseMetaJson(model?.user_meta));
    out.effort = session?.reasoning_effort || null;
    const modalities = (out.meta as any)?.inputModalities;
    if (Array.isArray(modalities)) out.imagesAllowed = modalities.includes('image');
    if (typeof out.meta?.maxTokens === 'number' && out.meta.maxTokens > 0) out.maxTokens = out.meta.maxTokens;
  } catch (err: any) {
    console.error('[Cuko] 读取 Anthropic 请求参数失败:', err?.message || err);
  }
  return out;
}

interface AnthropicAttempt {
  content: string;
  think: string;
  usage?: any;
  sawDone: boolean;
  aborted: boolean;
  httpStatus?: number;
  networkError: boolean;
  streamError?: string;
  errorType?: string;
  errorText?: string;
  retryAfter?: string | null;
  requestId?: string;
}

/** [261205-r3qb6b-cuko-anthropic] 从 Anthropic 的 HTTP 错误体里读出 type / message（错误分类靠它区分 AUTH / RATE_LIMIT 等） */
function parseAnthropicErrorBody(text: string): { type?: string; message?: string } {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    const error = parsed && typeof parsed === 'object' ? (parsed as any).error : undefined;
    if (error && typeof error === 'object') {
      return {
        ...(typeof error.type === 'string' ? { type: error.type } : {}),
        ...(typeof error.message === 'string' ? { message: error.message } : {}),
      };
    }
  } catch { /* 不是 JSON，交给原文 */ }
  return {};
}

/** [261205-r3qb6b-cuko-anthropic] 一次 Messages 请求（流式）；每次尝试都记一条请求日志，重试时请求体必须逐字节相同（前缀缓存） */
async function anthropicAttempt(
  run: CukoRun,
  url: string,
  headers: Record<string, string>,
  bodyText: string,
  logInput: any[],
  attempt: number,
  requestParams?: Record<string, any>,
): Promise<AnthropicAttempt> {
  const parser = createAnthropicStreamParser((delta, thinkDelta) => {
    run.content += delta;
    run.think += thinkDelta;
    emit({ type: 'delta', sessionId: run.sessionId, assistantId: run.assistantId, delta, thinkDelta });
  });
  const startedAt = Date.now();
  const logId = pushRequestLog({
    kind: 'run',
    sessionId: run.sessionId,
    model: run.modelId,
    url,
    type: attempt > 0 ? 'anthropic（第 ' + attempt + ' 次重试）' : 'anthropic',
    protocol: 'anthropic',
    attempt: attempt + 1,
    maxAttempts: MAX_RETRIES + 1,
    requestParams,
    input: logInput,
  });
  let httpStatus: number | undefined;
  let networkError = false;
  let aborted = false;
  let errorText: string | undefined;
  let errorType: string | undefined;
  let retryAfter: string | null = null;
  let requestId: string | undefined;
  try {
    const response = await fetch(url, { method: 'POST', headers, body: tapRequestRaw(logId, headers, bodyText), signal: run.abort.signal });
    httpStatus = response.status;
    retryAfter = response.headers.get('retry-after');
    requestId = response.headers.get('request-id') || response.headers.get('x-request-id') || undefined;
    finishRequestLog(logId, { httpStatus });
    if (!response.ok || !response.body) {
      let detail = '';
      try {
        detail = tapResponseRaw(logId, await response.text());
      } catch { /* ignore */ }
      const parsed = parseAnthropicErrorBody(detail);
      if (parsed.type) errorType = parsed.type;
      errorText = 'HTTP ' + response.status + (parsed.message ? ': ' + parsed.message : detail ? ': ' + detail.slice(0, 2000) : '');
    } else {
      const reader = response.body.getReader();
      const textDecoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(tapResponseRaw(logId, textDecoder.decode(value, { stream: true })));
      }
      parser.push(tapResponseRaw(logId, textDecoder.decode()));
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' || run.aborted) {
      aborted = true;
    } else {
      networkError = true;
      errorText = err?.message || '网络错误';
    }
  }
  if (run.aborted) aborted = true;
  const res = parser.finish();
  if (!errorType && res.errorType) errorType = res.errorType;
  const failed = aborted || !!errorText || !!res.error || !res.sawDone;
  finishRequestLog(logId, {
    status: failed ? 'error' : 'ok',
    error: aborted ? '已停止' : (errorText || res.error || (res.sawDone ? undefined : '连接中断，回复不完整')),
    usage: res.usage,
    durationMs: Date.now() - startedAt,
  });
  return {
    content: res.content,
    think: res.think,
    usage: res.usage,
    sawDone: res.sawDone,
    aborted,
    httpStatus,
    networkError,
    streamError: res.error,
    errorType,
    errorText: errorText || res.error,
    retryAfter,
    requestId,
  };
}

/**
 * [261205-r3qb6b-cuko-anthropic] Anthropic 协议的一轮：按 rowid 顺序重放原文 → 打缓存断点 → 请求 → 解析；
 * 网络 / 断开 / 429 / 5xx / 529 原样重发，最多 MAX_RETRIES 次，尊重 retry-after。
 */
async function streamAnthropicRound(run: CukoRun): Promise<RoundResult> {
  const db = getDb();
  let rows: any[] = [];
  try {
    rows = db ? (db.prepare('SELECT sent_role, sent_text, sent_attachments FROM cuko_messages WHERE session_id = ? ORDER BY rowid ASC').all(run.sessionId) as any[]) : [];
  } catch (err: any) {
    const error = '读取历史失败：' + (err?.message || String(err));
    return { content: '⚠️ ' + error, think: '', sawDone: false, aborted: false, error };
  }
  const opts = loadAnthropicRequestOptions(run);
  const buildPayload = (allowImages: boolean | undefined) => {
    const raw = buildAnthropicMessages(rows, {
      resolveAbsPath: (rel) => resolveAttachmentFsPath(rel) || rel,
      loadImageDataUrl: loadAttachmentDataUrl,
      imagesAllowed: allowImages,
    });
    const messages = applyCacheControl(raw);
    const maxTokens = resolveAnthropicMaxTokens(opts.maxTokens, opts.meta);
    const thinking = anthropicThinkingOf(opts.meta, opts.effort, maxTokens);
    const body = buildAnthropicBody({
      model: run.modelId,
      messages,
      maxTokens: thinking ? thinking.maxTokens : maxTokens,
      extraParams: opts.extraParams,
      thinking,
      disableThinkingParams: opts.disableParams,
    });
    const input = messages.map((m) => ({
      type: m.role,
      text: typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).filter((s) => s !== '').join('\n\n'),
      ...(typeof m.content === 'string' ? {} : { images: m.content.filter((p) => p.type === 'image').length }),
    }));
    return { messages, body, bodyText: JSON.stringify(body), logInput: input, hasImages: input.some((x: any) => x.images > 0) };
  };
  let payload = buildPayload(opts.imagesAllowed);
  if (payload.messages.length === 0) {
    const error = '没有可发送的内容';
    return { content: '⚠️ ' + error, think: '', sawDone: false, aborted: false, error };
  }
  const url = anthropicUrl(run.baseUrl, ANTHROPIC_MESSAGES_ENDPOINT);
  const headers = buildAnthropicHeaders(run.apiKey, normalizeAuthMode(run.authMode));
  let requestParams = requestParamsOf(payload.body, 'messages');

  for (let attempt = 0; ; attempt++) {
    run.content = '';
    run.think = '';
    run.usage = undefined;
    const a = await anthropicAttempt(run, url, headers, payload.bodyText, payload.logInput, attempt, requestParams);
    if (a.httpStatus === 400 && payload.hasImages && isImageRejection((a.errorText || '') + ' ' + (a.streamError || ''))) {
      payload = buildPayload(false);
      requestParams = requestParamsOf(payload.body, 'messages');
      emit({ type: 'round-retry', sessionId: run.sessionId, assistantId: run.assistantId, attempt: attempt + 1, maxRetries: MAX_RETRIES, error: '该模型不接受图片，改用文件路径重试' });
      continue;
    }
    if (a.aborted) {
      return { content: a.content + '\n\n（已停止）', think: a.think, usage: a.usage, sawDone: false, aborted: true, sentText: assistantSentText(a.content) };
    }
    if (!a.errorText && !a.streamError && a.sawDone) {
      return { content: a.content, think: a.think, usage: a.usage, sawDone: true, aborted: false, sentText: assistantSentText(a.content) };
    }
    const failure: AnthropicFailure = classifyAnthropicFailure({
      status: a.httpStatus,
      type: a.errorType,
      message: a.streamError || a.errorText,
      retryAfter: a.retryAfter,
      requestId: a.requestId,
    });
    const retriable = a.networkError || failure.retry || (!a.sawDone && !a.errorText && !a.streamError) || (!a.sawDone && !a.httpStatus);
    if (retriable && attempt < MAX_RETRIES) {
      emit({ type: 'round-retry', sessionId: run.sessionId, assistantId: run.assistantId, attempt: attempt + 1, maxRetries: MAX_RETRIES, error: a.errorText || '连接中断，回复不完整' });
      const wait = failure.retryAfterMs !== undefined ? Math.min(failure.retryAfterMs, 60000) : retryDelayMs(attempt + 1);
      const waited = await sleepUnlessAborted(wait, run.abort.signal);
      if (!waited) {
        return { content: '（已停止）', think: '', sawDone: false, aborted: true, sentText: null };
      }
      continue;
    }
    let error = a.errorText || a.streamError || '连接中断，回复不完整';
    if (failure.code === 'CONTEXT_WINDOW_EXCEEDED') error = '对话已超出模型上下文长度，请新开会话，或切换到上下文更长的模型（' + error + '）';
    else if (failure.code === 'AUTH') error = '认证失败（' + error + '）';
    else if (failure.code === 'QUOTA') error = '额度不足（' + error + '）';
    if (retriable) error = '已重试 ' + MAX_RETRIES + ' 次仍失败：' + error;
    return { content: '⚠️ ' + error, think: a.think, usage: a.usage, sawDone: false, aborted: false, error };
  }
}

/**
 * OpenAI 协议的一轮：按 rowid 顺序重放库里的原文 → 请求 → 解析；
 * 临时错误（网络 / 断开 / 429 / 5xx）原样重发，最多 MAX_RETRIES 次。
 * 停止：已输出的正文进历史；出错 / 断开：不进历史（sentText 为空）。
 */
async function streamOpenAiRound(run: CukoRun): Promise<RoundResult> {
  const db = getDb();
  let rows: any[] = [];
  try {
    rows = db ? (db.prepare('SELECT sent_role, sent_text, sent_attachments FROM cuko_messages WHERE session_id = ? ORDER BY rowid ASC').all(run.sessionId) as any[]) : [];
  } catch (err: any) {
    const error = '读取历史失败：' + (err?.message || String(err));
    return { content: '⚠️ ' + error, think: '', sawDone: false, aborted: false, error };
  }
  const opts = loadOpenAiRequestOptions(run);
  // [261130-h4n8qw] 附件在这里才变成字节/句柄；没有附件的行仍是字符串，与改造前逐字节一致。
  // 抽成函数是为了「接口拒图」时能按同一套规则重建一次（把图片换成句柄文本）。
  const buildPayload = (allowImages: boolean | undefined) => {
    const msgs = buildChatMessagesWithAttachments(rows, {
      resolveAbsPath: (rel) => resolveAttachmentFsPath(rel) || rel,
      loadImageDataUrl: loadAttachmentDataUrl,
      imagesAllowed: allowImages,
    });
    const b = buildChatCompletionsBody({ model: run.modelId, messages: msgs, extraParams: opts.extraParams, maxTokens: opts.maxTokens, reasoning: opts.reasoning });
    // 日志只留文本与图片张数，base64 不进日志表
    const input = msgs.map((m) => ({
      type: m.role,
      text: typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).filter((s) => s !== '').join('\n\n'),
      ...(typeof m.content === 'string' ? {} : { images: m.content.filter((p) => p.type === 'image_url').length }),
    }));
    return { messages: msgs, body: b, bodyText: JSON.stringify(b), logInput: input, hasImages: input.some((x: any) => x.images > 0) };
  };
  let payload = buildPayload(opts.imagesAllowed);
  if (payload.messages.length === 0) {
    const error = '没有可发送的内容';
    return { content: '⚠️ ' + error, think: '', sawDone: false, aborted: false, error };
  }
  const url = joinApiUrl(run.baseUrl, '/v1/chat/completions');
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (run.apiKey) headers.Authorization = 'Bearer ' + run.apiKey;
  let requestParams = requestParamsOf(payload.body, 'messages');

  for (let attempt = 0; ; attempt++) {
    run.content = '';
    run.think = '';
    run.usage = undefined;
    const a = await openAiAttempt(run, url, headers, payload.bodyText, payload.logInput, attempt, requestParams);
    // [261130-h4n8qw] 接口明确拒图（400 且报错提到 image/unsupported）：换成句柄文本重发一次，之后不再试
    if (a.httpStatus === 400 && payload.hasImages && isImageRejection(a.errorText || '')) {
      payload = buildPayload(false);
      requestParams = requestParamsOf(payload.body, 'messages');
      emit({ type: 'round-retry', sessionId: run.sessionId, assistantId: run.assistantId, attempt: attempt + 1, maxRetries: MAX_RETRIES, error: '该模型不接受图片，改用文件路径重试' });
      continue;
    }
    const kind = classifyFailure({ aborted: a.aborted, httpStatus: a.httpStatus, networkError: a.networkError, streamError: a.streamError, sawDone: a.sawDone });
    if (kind === 'none') {
      return { content: a.content, think: a.think, usage: a.usage, sawDone: true, aborted: false, sentText: assistantSentText(a.content) };
    }
    if (kind === 'aborted') {
      return { content: a.content + '\n\n（已停止）', think: a.think, usage: a.usage, sawDone: false, aborted: true, sentText: assistantSentText(a.content) };
    }
    if (kind === 'retry' && attempt < MAX_RETRIES) {
      emit({ type: 'round-retry', sessionId: run.sessionId, assistantId: run.assistantId, attempt: attempt + 1, maxRetries: MAX_RETRIES, error: a.errorText || '连接中断，回复不完整' });
      const waited = await sleepUnlessAborted(retryDelayMs(attempt + 1), run.abort.signal);
      if (!waited) {
        // 重试等待期间被停止：失败的那次尝试不进历史
        return { content: '（已停止）', think: '', sawDone: false, aborted: true, sentText: null };
      }
      continue;
    }
    let error = a.errorText || '连接中断，回复不完整';
    if (isContextOverflowError(error)) error = '对话已超出模型上下文长度，请新开会话，或切换到上下文更长的模型（' + error + '）';
    if (kind === 'retry') error = '已重试 ' + MAX_RETRIES + ' 次仍失败：' + error;
    return { content: (a.content ? a.content + '\n\n' : '') + '⚠️ ' + error, think: a.think, usage: a.usage, sawDone: false, aborted: false, error };
  }
}

// ================= [261123-q4h7tn-cuko-openai] 切换到 OpenAI 协议模型 =================

/**
 * 切到 OpenAI 协议模型：不发 compress，直接改绑定；缺原文的旧消息按规则补齐（补好即固定）。
 * - 已有 sent_role 的行（含 none）不动，保证已经发过的前缀不变
 * - 判断为不需要补的旧行标 none，以后不再处理
 * - 补齐 + 改绑定在一个事务里，失败整体回滚，原绑定不变
 */
function switchToOpenAiModel(db: any, session: any, providerId: string, modelId: string): { success: boolean; error?: string; inputCount?: number } {
  const sessionId = String(session.id);
  let rows: any[] = [];
  try {
    rows = db.prepare('SELECT id, role, content, sent_role, sent_text FROM cuko_messages WHERE session_id = ? ORDER BY rowid ASC').all(sessionId) as any[];
  } catch (err: any) {
    return { success: false, error: '读取历史失败：' + (err?.message || String(err)) };
  }

  // 第一条用户消息还没原文时才需要系统提示词：优先用会话留档，没有就现在组装并留档
  let systemPrompt = String(session.system_prompt || '').trim();
  const firstUser = rows.find((r) => r.role === 'user');
  if (firstUser && !firstUser.sent_role && !systemPrompt) {
    systemPrompt = buildSystemPromptText(ensureSessionProjectDir(db, session));
    if (systemPrompt) persistSystemPrompt(sessionId, systemPrompt);
  }

  const pending = new Set<string>();
  const prepared = rows.map((r) => {
    if (r.sent_role) return { id: String(r.id), role: String(r.role), content: String(r.content ?? ''), sent_text: r.sent_text || '(fixed)' };
    if (r.role === 'user' || r.role === 'assistant') pending.add(String(r.id));
    let content = String(r.content ?? '');
    if (r.role === 'assistant') {
      const parts = parseToolCardParts(content);
      if (parts) content = JSON.stringify(parts.map((p: any) => (typeof p?.result === 'string' ? { ...p, result: truncateToolOutput(p.result) } : p)));
    }
    return { id: String(r.id), role: String(r.role), content, sent_text: null };
  });
  const filled = backfillSentRows(prepared, systemPrompt);
  const filledIds = new Set(filled.map((f) => f.id));

  // [261130-h4n8qw] 带附件的旧用户行：补原文时一并把附件清单固化（切回 OpenAI 不用重算）
  const manifests = new Map<string, string>();
  for (const row of rows) {
    if (row.role !== 'user') continue;
    const metas = parseStoredAttachmentMeta(String(row.content ?? ''));
    if (metas.length === 0) continue;
    const built = prepareSentAttachments(metas);
    if (built.ok && built.attachments.length > 0) manifests.set(String(row.id), JSON.stringify(built.attachments));
  }

  // 思考强度：新模型有同名档位就沿用，否则用新模型的默认档位
  let effort: string | undefined;
  try {
    const model = db.prepare('SELECT api_meta, user_meta FROM cuko_models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId) as any;
    const meta = effectiveModelMeta(parseMetaJson(model?.api_meta), parseMetaJson(model?.user_meta));
    effort = resolveEffortAfterSwitch(session.reasoning_effort || null, meta);
  } catch (err: any) {
    console.error('[Cuko] 读取模型档位失败:', err?.message || err);
  }

  try {
    db.exec('BEGIN');
    const upd = db.prepare('UPDATE cuko_messages SET sent_role = ?, sent_text = ? WHERE id = ? AND sent_role IS NULL');
    for (const f of filled) upd.run(f.sentRole, f.sentText, f.id);
    const updAtt = db.prepare('UPDATE cuko_messages SET sent_attachments = ? WHERE id = ? AND sent_attachments IS NULL');
    for (const [attId, attJson] of manifests) updAtt.run(attJson, attId);
    for (const id of pending) {
      if (!filledIds.has(id)) upd.run('none', null, id);
    }
    db.prepare('UPDATE cuko_sessions SET provider_id = ?, model_id = ?, reasoning_effort = ?, updated_at = ? WHERE id = ?')
      .run(providerId, modelId, effort ?? null, nowLocalIso(), sessionId);
    db.exec('COMMIT');
  } catch (err: any) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    return { success: false, error: '切换模型失败：' + (err?.message || String(err)) };
  }
  return { success: true, inputCount: filled.length };
}

