/**
 * [261205-r3qb6b-cuko-anthropic] Cuko 接入 Anthropic Messages API 的纯函数
 * 设计见 docs/requirements/261205-r3qb6b-cuko-anthropic.md
 *
 * 不依赖 Electron / 数据库，主进程运行器、IPC 与测试共用：
 *   - API 根地址与端点拼接（结尾 /v1 语义与 harness 一致）
 *   - 认证头（x-api-key / Bearer / 两者都发）
 *   - 原文重放成 Anthropic messages（图片块 + 句柄文本）
 *   - 请求体构建（额外参数 / max_tokens / thinking）
 *   - cache_control 双断点
 *   - SSE 流解析与 usage 归一
 *   - 错误分类（六类）与 retry-after
 *   - 模型列表解析与内置前缀表
 */
import { createSseDecoder } from './cuko-run-protocol.js';
import type {
  AttachmentAssembly,
  ModelMeta,
  ReasoningLevel,
  SentRole,
  SentRow,
} from './cuko-openai.js';
import {
  buildAttachmentHandleText,
  groupSentRows,
  isContextOverflowError,
  isImageAttachment,
  reasoningRequestOf,
} from './cuko-openai.js';

// ================= 端点与认证 =================

/** Anthropic 协议版本头；官方与兼容中转都必须带 */
export const ANTHROPIC_VERSION = '2023-06-01';

/** 没配置最大输出时的兜底值（Anthropic 的 max_tokens 是必填） */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

/** 官方要求思考预算不小于 1024 */
export const MIN_ANTHROPIC_THINKING_BUDGET = 1024;

/** 不允许被额外请求参数覆盖的字段 */
export const ANTHROPIC_RESERVED_BODY_KEYS = ['model', 'messages', 'stream', 'max_tokens', 'system', 'thinking'];

/** 认证方式：官方只认 x-api-key，部分中转只认 Bearer，默认两个都发 */
export type AnthropicAuthMode = 'both' | 'x-api-key' | 'bearer';

export function normalizeAuthMode(value: unknown): AnthropicAuthMode {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'x-api-key' || v === 'x_api_key' || v === 'xapikey') return 'x-api-key';
  if (v === 'bearer') return 'bearer';
  return 'both';
}

/** [261205-r3qb6b-cuko-anthropic] API 根地址：base 结尾是 /v1 就原样用，否则补一个 /v1（与 deepseek-harness 的 messagesApiRoot 一致，决策 9） */
export function apiRootOf(baseUrl: string): string {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return '';
  return /\/v1$/i.test(base) ? base : base + '/v1';
}

/** 根地址 + 端点（如 /messages、/models），只保证 /v1 不重复 */
export function anthropicUrl(baseUrl: string, endpoint: string): string {
  const root = apiRootOf(baseUrl);
  const path = '/' + String(endpoint ?? '').trim().replace(/^\/+/, '');
  return root + path;
}

/** [261205-r3qb6b-cuko-anthropic] 请求头：anthropic-version 固定 2023-06-01；认证头按下拉（官方 x-api-key / 中转 Bearer / 默认两者都发，决策 2） */
export function buildAnthropicHeaders(apiKey: string, authMode: AnthropicAuthMode): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'anthropic-version': ANTHROPIC_VERSION,
  };
  const key = String(apiKey ?? '').trim();
  if (!key) return headers;
  const mode = normalizeAuthMode(authMode);
  if (mode === 'x-api-key' || mode === 'both') headers['x-api-key'] = key;
  if (mode === 'bearer' || mode === 'both') headers.Authorization = 'Bearer ' + key;
  return headers;
}

/** 模型列表请求不需要流式响应 */
export function buildAnthropicListHeaders(apiKey: string, authMode: AnthropicAuthMode): Record<string, string> {
  const headers = buildAnthropicHeaders(apiKey, authMode);
  headers.Accept = 'application/json';
  return headers;
}

// ================= 请求消息 =================

export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface AnthropicMessage {
  role: SentRole;
  content: string | AnthropicContentBlock[];
}

/** data URL → Anthropic 图片块；只认 image/*，其余返回 null 交给句柄文本兜底 */
export function dataUrlToImageBlock(dataUrl: string): AnthropicContentBlock | null {
  const match = /^data:([^;,]+);base64,(.*)$/i.exec(String(dataUrl ?? ''));
  if (!match) return null;
  const mediaType = match[1].trim().toLowerCase();
  if (!mediaType.startsWith('image/')) return null;
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: match[2] } };
}

/**
 * 原文行 → Anthropic messages。
 * 与 OpenAI 协议的 buildChatMessagesWithAttachments 同构：相邻同角色合并、文档只发句柄文本、图片进图片块。
 * 同一段历史两次重放必须得到完全相同的字节，否则前缀缓存失效。
 */
export function buildAnthropicMessages(rows: SentRow[], assembly: AttachmentAssembly): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const group of groupSentRows(rows)) {
    const images: AnthropicContentBlock[] = [];
    const handles: string[] = [];
    for (const item of group.items) {
      for (const att of item.atts) {
        const absPath = assembly.resolveAbsPath(att.path);
        const dataUrl = assembly.imagesAllowed === false || !isImageAttachment(att) ? null : assembly.loadImageDataUrl(att, absPath);
        const block = dataUrl ? dataUrlToImageBlock(dataUrl) : null;
        if (block) images.push(block);
        else handles.push(buildAttachmentHandleText(att, absPath));
      }
    }
    const text = [group.text, ...handles].filter((s) => s !== '').join('\n\n');
    if (images.length === 0) {
      if (text !== '') out.push({ role: group.role, content: text });
      continue;
    }
    const blocks: AnthropicContentBlock[] = text === '' ? [] : [{ type: 'text', text }];
    for (const image of images) blocks.push(image);
    out.push({ role: group.role, content: blocks });
  }
  return out;
}

// ================= cache_control 双断点 =================

export const CACHE_CONTROL_EPHEMERAL = { type: 'ephemeral' } as const;

/** [261205-r3qb6b-cuko-anthropic]
 * 打两个缓存断点（决策 6）：第一条 user（承载系统提示词）的最后一个块 + 最后一条消息的最后一个块。
 * 复制出新数组，不改入参；空消息原样保留。
 */
export function applyCacheControl(messages: AnthropicMessage[]): AnthropicMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const out: AnthropicMessage[] = messages.map((message) => ({
    role: message.role,
    content:
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content } as AnthropicContentBlock]
        : message.content.map((block) => ({ ...block })),
  }));
  const mark = (index: number): void => {
    const message: any = out[index];
    if (!message || !Array.isArray(message.content)) return;
    for (let i = message.content.length - 1; i >= 0; i--) {
      const block = message.content[i];
      if (block && (block.type === 'text' || block.type === 'image')) {
        block.cache_control = { ...CACHE_CONTROL_EPHEMERAL };
        return;
      }
    }
  };
  const firstUser = out.findIndex((message) => message.role === 'user');
  if (firstUser >= 0) mark(firstUser);
  mark(out.length - 1);
  return out;
}

// ================= 请求体 =================

export interface AnthropicBodyOptions {
  model: string;
  messages: AnthropicMessage[];
  maxTokens: number;
  extraParams?: Record<string, any> | null;
  thinking?: { budgetTokens: number } | null;
  /** 选 off 时合并进请求体（DeepSeek 等兼容端点要显式 thinking.disabled 才能关思考） */
  disableThinkingParams?: Record<string, any> | null;
}

function isPlainObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mergeAnthropicUnreserved(body: Record<string, any>, extra: unknown): void {
  if (!isPlainObject(extra)) return;
  const src = extra as Record<string, any>;
  for (const key of Object.keys(src)) {
    if (ANTHROPIC_RESERVED_BODY_KEYS.includes(key)) continue;
    body[key] = src[key];
  }
}

/** [261205-r3qb6b-cuko-anthropic] 合并顺序（后者覆盖前者）：额外参数 → 必需字段；thinking 只在开了思考时出现；选 off 时合并关闭参数（DeepSeek 必须显式 disabled） */
export function buildAnthropicBody(options: AnthropicBodyOptions): Record<string, any> {
  const body: Record<string, any> = {};
  mergeAnthropicUnreserved(body, options.extraParams);
  body.model = options.model;
  body.max_tokens = options.maxTokens;
  body.messages = options.messages;
  body.stream = true;
  if (options.thinking && options.thinking.budgetTokens > 0) {
    body.thinking = { type: 'enabled', budget_tokens: options.thinking.budgetTokens };
  } else if (isPlainObject(options.disableThinkingParams)) {
    // 显式关闭：允许覆盖保留字段（用户自己填的 thinking.disabled 等）
    const disable = options.disableThinkingParams as Record<string, any>;
    for (const key of Object.keys(disable)) body[key] = disable[key];
  }
  return body;
}

/** [261205-r3qb6b-cuko-anthropic] max_tokens 三级兜底（决策 5）：请求参数 → 模型目录 → 默认 8192；Anthropic 该字段必填 */
export function resolveAnthropicMaxTokens(
  explicit: number | null | undefined,
  meta: ModelMeta | null | undefined,
  fallback = DEFAULT_ANTHROPIC_MAX_TOKENS,
): number {
  const pick = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  return pick(explicit) ?? pick(meta && meta.maxTokens) ?? fallback;
}

/** 档位名兜底映射：用户没把 API 参数值改成数字时也能用 */
const NAMED_THINKING_BUDGETS: Record<string, number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
  max: 16384,
};

export interface AnthropicThinking {
  budgetTokens: number;
  /** 预算必须严格小于 max_tokens，必要时这里已经抬过 */
  maxTokens: number;
}

/** [261205-r3qb6b-cuko-anthropic]
 * 会话档位 → thinking.budget_tokens（决策 4）。
 * 复用现有档位表：档位的 API 参数值是数字就直接用，是档位名就按 NAMED_THINKING_BUDGETS 映射；
 * 选 off / 模型没开档位 → 返回 null（完全不发 thinking 字段）。
 */
export function anthropicThinkingOf(
  meta: ModelMeta | null | undefined,
  effort: string | null | undefined,
  maxTokens: number,
): AnthropicThinking | null {
  const request = reasoningRequestOf(meta, effort, null);
  if (!request || request.off) return null;
  const raw = String(request.value ?? '').trim();
  const parsed = parseInt(raw, 10);
  const budget = Number.isFinite(parsed) && parsed > 0 ? parsed : NAMED_THINKING_BUDGETS[raw.toLowerCase()];
  if (!budget) return null;
  const budgetTokens = Math.max(MIN_ANTHROPIC_THINKING_BUDGET, budget);
  return { budgetTokens, maxTokens: Math.max(maxTokens, budgetTokens + 1024) };
}

// ================= 流式解析 =================

export interface AnthropicStreamResult {
  content: string;
  think: string;
  usage?: any;
  stopReason?: string;
  /** 正常结束：收到 message_stop，或至少收到带 stop_reason 的 message_delta */
  sawDone: boolean;
  /** 流内 error 事件 */
  error?: string;
  /** 流内 error 的类型（overloaded_error / rate_limit_error 等） */
  errorType?: string;
}

export interface AnthropicStreamParser {
  push(chunk: string): void;
  finish(): AnthropicStreamResult;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 合并 message_start / message_delta 分两次上报的 usage 原始字段 */
function mergeUsageRaw(previous: any, next: any): any {
  const out: Record<string, any> = { ...(isPlainObject(previous) ? previous : {}) };
  if (!isPlainObject(next)) return out;
  const src = next as Record<string, any>;
  for (const key of Object.keys(src)) {
    if (num(src[key]) !== undefined) out[key] = src[key];
  }
  return out;
}

/** [261205-r3qb6b-cuko-anthropic]
 * usage 归一成项目统一字段：
 *   input_tokens = 未命中输入 + 缓存读 + 缓存写（提示词总量）
 *   cache_read_tokens / cache_miss_tokens = 命中与未命中，供命中率复用
 *   cache_creation_tokens 保留原始写入量
 */
export function normalizeAnthropicUsage(raw: any): any {
  if (!isPlainObject(raw)) return raw;
  const source = raw as Record<string, any>;
  const nonCached = num(source.input_tokens);
  const cacheRead = num(source.cache_read_input_tokens);
  const cacheWrite = num(source.cache_creation_input_tokens);
  const output = num(source.output_tokens);
  const out: Record<string, any> = { ...source };
  const hasCache = cacheRead !== undefined || cacheWrite !== undefined;
  const input = nonCached === undefined ? undefined : nonCached + (cacheRead || 0) + (cacheWrite || 0);
  if (input !== undefined) out.input_tokens = input;
  if (output !== undefined) out.output_tokens = output;
  if (input !== undefined || output !== undefined) out.total_tokens = (input || 0) + (output || 0);
  if (cacheRead !== undefined) out.cache_read_tokens = cacheRead;
  if (hasCache) out.cache_miss_tokens = (nonCached || 0) + (cacheWrite || 0);
  if (cacheWrite !== undefined) out.cache_creation_tokens = cacheWrite;
  return out;
}

function streamErrorText(payload: any, fallback: string): string {
  if (isPlainObject(payload)) {
    const envelope = payload as Record<string, any>;
    const error = isPlainObject(envelope.error) ? envelope.error : envelope;
    if (typeof error.message === 'string' && error.message) return error.message;
    if (typeof error.type === 'string' && error.type) return error.type;
    if (typeof envelope.message === 'string' && envelope.message) return envelope.message;
  }
  return fallback || '未知错误';
}

/** [261205-r3qb6b-cuko-anthropic] Anthropic SSE：每条 data 是一个带 type 的 JSON 事件；message_stop 或带 stop_reason 的 message_delta 才算正常结束 */
export function createAnthropicStreamParser(
  onDelta?: (delta: string, thinkDelta: string) => void,
): AnthropicStreamParser {
  const result: AnthropicStreamResult = { content: '', think: '', sawDone: false };
  let usage: any;
  let ended = false;
  const decoder = createSseDecoder((eventName, data) => {
    if (ended) return;
    const text = String(data ?? '').trim();
    if (!text) return;
    let payload: any;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    if (!isPlainObject(payload)) return;
    const type = String(payload.type || eventName || '');
    if (type === 'error' || payload.error) {
      result.error = streamErrorText(payload, text);
      const envelope: any = isPlainObject(payload.error) ? payload.error : payload;
      if (envelope && typeof envelope.type === 'string' && envelope.type !== 'error') result.errorType = envelope.type;
      ended = true;
      return;
    }
    if (type === 'message_start') {
      const message = payload.message;
      if (isPlainObject(message) && isPlainObject(message.usage)) usage = mergeUsageRaw(usage, message.usage);
      return;
    }
    if (type === 'content_block_delta') {
      const delta = isPlainObject(payload.delta) ? payload.delta : {};
      let textDelta = '';
      let thinkDelta = '';
      if (delta.type === 'text_delta' && typeof delta.text === 'string') textDelta = delta.text;
      else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') thinkDelta = delta.thinking;
      if (!textDelta && !thinkDelta) return;
      result.content += textDelta;
      result.think += thinkDelta;
      if (onDelta) onDelta(textDelta, thinkDelta);
      return;
    }
    if (type === 'message_delta') {
      const delta = isPlainObject(payload.delta) ? payload.delta : {};
      if (typeof delta.stop_reason === 'string' && delta.stop_reason) result.stopReason = delta.stop_reason;
      if (isPlainObject(payload.usage)) usage = mergeUsageRaw(usage, payload.usage);
      return;
    }
    if (type === 'message_stop') {
      result.sawDone = true;
      ended = true;
    }
  });
  return {
    push(chunk: string) {
      decoder.push(chunk);
    },
    finish() {
      decoder.flush();
      if (!result.sawDone && !result.error && result.stopReason) result.sawDone = true;
      const out: AnthropicStreamResult = { ...result };
      if (usage !== undefined) out.usage = normalizeAnthropicUsage(usage);
      return out;
    },
  };
}

// ================= 错误分类 =================

export type AnthropicFailureCode =
  | 'AUTH'
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'INVALID_REQUEST'
  | 'SERVER'
  | 'UNKNOWN';

export interface AnthropicFailure {
  code: AnthropicFailureCode;
  retry: boolean;
  message: string;
  retryAfterMs?: number;
  status?: number;
  requestId?: string;
}

/** retry-after 支持秒数与 HTTP 日期两种写法 */
export function parseRetryAfterMs(value: unknown, now = Date.now()): number | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000));
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export interface AnthropicFailureInput {
  status?: number;
  type?: string;
  message?: string;
  retryAfter?: unknown;
  requestId?: string | null;
  now?: number;
}

/** [261205-r3qb6b-cuko-anthropic] 六类错误码（决策 11）：AUTH / QUOTA / RATE_LIMIT / CONTEXT / INVALID / SERVER；只有后两类默认可重试 */
export function classifyAnthropicFailure(input: AnthropicFailureInput): AnthropicFailure {
  const status = input.status;
  const type = String(input.type ?? '').trim().toLowerCase();
  const message = String(input.message ?? '').trim() || '请求失败';
  const detail = (type + ' ' + message).toLowerCase();
  let code: AnthropicFailureCode = 'UNKNOWN';
  if (status === 401 || status === 403 || type === 'authentication_error' || type === 'permission_error') code = 'AUTH';
  else if (status === 402 || /quota|credit|balance|余额|额度/.test(detail)) code = 'QUOTA';
  else if (status === 429 || type === 'rate_limit_error') code = 'RATE_LIMIT';
  else if (isContextOverflowError(message)) code = 'CONTEXT_WINDOW_EXCEEDED';
  else if (status === 400 || status === 413 || type === 'invalid_request_error') code = 'INVALID_REQUEST';
  else if ((typeof status === 'number' && status >= 500) || type === 'api_error' || type === 'overloaded_error') code = 'SERVER';
  const retryAfterMs = parseRetryAfterMs(input.retryAfter, input.now);
  const out: AnthropicFailure = { code, retry: code === 'RATE_LIMIT' || code === 'SERVER', message };
  if (retryAfterMs !== undefined) out.retryAfterMs = retryAfterMs;
  if (status !== undefined) out.status = status;
  if (input.requestId) out.requestId = String(input.requestId);
  return out;
}

// ================= 模型列表 / 内置表 =================

export const ANTHROPIC_MODELS_ENDPOINT = '/models';
export const ANTHROPIC_MESSAGES_ENDPOINT = '/messages';

export interface AnthropicListedModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** [261205-r3qb6b-cuko-anthropic]
 * 兼容端点的模型列表兜底地址：DeepSeek 的 Anthropic 基址是 /anthropic，
 * 但模型列表在站点根 /models，不在 /anthropic/v1/models。
 */
export function anthropicModelsFallbackUrl(baseUrl: string): string | null {
  try {
    const url = new URL(String(baseUrl ?? '').trim());
    if (!url.pathname || url.pathname === '/') return null;
    return url.origin + '/models';
  } catch {
    return null;
  }
}

/** GET /v1/models 的返回：data[].id + display_name（不同中转字段名不一样，都认） */
export function parseAnthropicModelList(json: any): AnthropicListedModel[] {
  const data = isPlainObject(json) ? (json as Record<string, any>).data : undefined;
  if (!Array.isArray(data)) throw new Error('返回格式不正确：缺少 data 数组');
  const out: AnthropicListedModel[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    if (!isPlainObject(entry)) continue;
    const item = entry as Record<string, any>;
    const id = item.id;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    const model: AnthropicListedModel = { id };
    const display = item.display_name ?? item.name;
    if (typeof display === 'string' && display.trim()) model.name = display.trim();
    const ctx = positiveInt(item.context_window) ?? positiveInt(item.max_input_tokens);
    if (ctx !== undefined) model.contextWindow = ctx;
    const max = positiveInt(item.max_tokens) ?? positiveInt(item.max_output_tokens);
    if (max !== undefined) model.maxTokens = max;
    out.push(model);
  }
  return out;
}

/** 内置前缀表：Anthropic 的 /v1/models 不给容量，只能靠这里兜底 */
export const ANTHROPIC_BUILTIN_FAMILIES: Array<{ prefix: string; contextWindow: number; maxTokens: number }> = [
  { prefix: 'claude-opus', contextWindow: 200000, maxTokens: 32000 },
  { prefix: 'claude-sonnet', contextWindow: 200000, maxTokens: 64000 },
  { prefix: 'claude-haiku', contextWindow: 200000, maxTokens: 64000 },
];

/** 思考档位预填：值是 budget_tokens 数字，off 留空 */
export const ANTHROPIC_DEFAULT_REASONING_LEVELS: ReasoningLevel[] = [
  { id: 'off', value: '' },
  { id: 'low', value: '1024' },
  { id: 'high', value: '8192' },
  { id: 'max', value: '16384' },
];

export interface AnthropicBuiltinMeta {
  contextWindow?: number;
  maxTokens?: number;
  reasoningEnabled?: boolean;
  reasoningLevels?: ReasoningLevel[];
  defaultEffort?: string;
}

/** 按模型 ID 前缀匹配内置表；匹配不到返回 null，交给用户手填 */
export function builtinAnthropicMeta(modelId: string): AnthropicBuiltinMeta | null {
  const id = String(modelId ?? '').trim().toLowerCase();
  if (!id) return null;
  const family = ANTHROPIC_BUILTIN_FAMILIES.find((item) => id.startsWith(item.prefix));
  if (!family) return null;
  return {
    contextWindow: family.contextWindow,
    maxTokens: family.maxTokens,
    reasoningEnabled: true,
    reasoningLevels: ANTHROPIC_DEFAULT_REASONING_LEVELS.map((level) => ({ ...level })),
    defaultEffort: 'high',
  };
}
