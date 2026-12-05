/**
 * [261205-r3qb6b-cuko-anthropic] Anthropic Messages 协议纯函数单测
 * 覆盖：端点拼接、认证头、消息重放（图片块 / 句柄文本）、缓存断点、请求体、max_tokens 兜底、
 * 思考预算映射、SSE 解析、usage 归一、错误分类、模型列表与内置表。
 */
import { describe, it, expect } from 'vitest';
import {
  ANTHROPIC_VERSION,
  anthropicModelsFallbackUrl,
  anthropicUrl,
  apiRootOf,
  applyCacheControl,
  anthropicThinkingOf,
  buildAnthropicBody,
  buildAnthropicHeaders,
  buildAnthropicListHeaders,
  buildAnthropicMessages,
  builtinAnthropicMeta,
  classifyAnthropicFailure,
  createAnthropicStreamParser,
  dataUrlToImageBlock,
  normalizeAnthropicUsage,
  normalizeAuthMode,
  parseAnthropicModelList,
  resolveAnthropicMaxTokens,
} from '../src/app/cuko-anthropic.js';

describe('apiRootOf / anthropicUrl', () => {
  it('结尾没有 /v1 就补一个，有就原样', () => {
    expect(apiRootOf('https://api.anthropic.com')).toBe('https://api.anthropic.com/v1');
    expect(apiRootOf('https://api.anthropic.com/')).toBe('https://api.anthropic.com/v1');
    expect(apiRootOf('https://gw.example.com/v1')).toBe('https://gw.example.com/v1');
    expect(apiRootOf('https://gw.example.com/v1/')).toBe('https://gw.example.com/v1');
  });

  it('兼容端点的模型列表兜底地址', () => {
    expect(anthropicModelsFallbackUrl('https://api.deepseek.com/anthropic')).toBe('https://api.deepseek.com/models');
    expect(anthropicModelsFallbackUrl('https://api.deepseek.com/anthropic/v1')).toBe('https://api.deepseek.com/models');
    expect(anthropicModelsFallbackUrl('https://api.anthropic.com')).toBeNull();
    expect(anthropicModelsFallbackUrl('not a url')).toBeNull();
  });

  it('端点只拼一次 /v1', () => {
    expect(anthropicUrl('https://api.anthropic.com', '/messages')).toBe('https://api.anthropic.com/v1/messages');
    expect(anthropicUrl('https://gw.example.com/v1', 'messages')).toBe('https://gw.example.com/v1/messages');
    expect(anthropicUrl('https://gw.example.com', '/models')).toBe('https://gw.example.com/v1/models');
  });
});

describe('认证头', () => {
  it('三种模式', () => {
    expect(normalizeAuthMode('')).toBe('both');
    expect(normalizeAuthMode('x-api-key')).toBe('x-api-key');
    expect(normalizeAuthMode('Bearer')).toBe('bearer');

    const both = buildAnthropicHeaders('k1', 'both');
    expect(both['x-api-key']).toBe('k1');
    expect(both.Authorization).toBe('Bearer k1');
    expect(both['anthropic-version']).toBe(ANTHROPIC_VERSION);

    const x = buildAnthropicHeaders('k1', 'x-api-key');
    expect(x['x-api-key']).toBe('k1');
    expect(x.Authorization).toBeUndefined();

    const b = buildAnthropicHeaders('k1', 'bearer');
    expect(b['x-api-key']).toBeUndefined();
    expect(b.Authorization).toBe('Bearer k1');
  });

  it('没有密钥时不发认证头；列表请求用 JSON', () => {
    const none = buildAnthropicHeaders('', 'both');
    expect(none['x-api-key']).toBeUndefined();
    expect(none.Authorization).toBeUndefined();
    expect(buildAnthropicListHeaders('k', 'both').Accept).toBe('application/json');
  });
});

describe('消息重放', () => {
  const rows = [
    { sent_role: 'user', sent_text: '第一句', sent_attachments: null },
    { sent_role: 'user', sent_text: '第二句', sent_attachments: null },
    { sent_role: 'assistant', sent_text: '回答', sent_attachments: null },
  ];
  const assembly = { resolveAbsPath: (p) => 'C:/tmp/' + p, loadImageDataUrl: () => null };

  it('相邻同角色合并、空行跳过', () => {
    const messages = buildAnthropicMessages(rows, assembly);
    expect(messages).toEqual([
      { role: 'user', content: '第一句\n\n第二句' },
      { role: 'assistant', content: '回答' },
    ]);
  });

  it('图片转 image block，其余文件只发句柄文本', () => {
    const withAtt = [{
      sent_role: 'user',
      sent_text: '看图',
      sent_attachments: JSON.stringify([
        { filename: 'a.png', mimeType: 'image/png', path: 'x/a.png', bytes: 100, sha256: 'aaa' },
        { filename: 'b.pdf', mimeType: 'application/pdf', path: 'x/b.pdf', bytes: 200, sha256: 'bbb' },
      ]),
    }];
    const images = { resolveAbsPath: (p) => 'C:/tmp/' + p, loadImageDataUrl: () => 'data:image/png;base64,QUJD' };
    const [message] = buildAnthropicMessages(withAtt, images);
    expect(Array.isArray(message.content)).toBe(true);
    const blocks = message.content;
    expect(blocks[0]).toMatchObject({ type: 'text' });
    expect(blocks[0].text).toContain('看图');
    expect(blocks[0].text).toContain('[附件] b.pdf');
    expect(blocks[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
  });

  it('模型不支持图片时全部降级成句柄', () => {
    const withAtt = [{
      sent_role: 'user',
      sent_text: '看图',
      sent_attachments: JSON.stringify([{ filename: 'a.png', mimeType: 'image/png', path: 'x/a.png', bytes: 1, sha256: '' }]),
    }];
    const images = { resolveAbsPath: (p) => 'C:/tmp/' + p, loadImageDataUrl: () => 'data:image/png;base64,QUJD', imagesAllowed: false };
    const [message] = buildAnthropicMessages(withAtt, images);
    expect(typeof message.content).toBe('string');
    expect(message.content).toContain('[附件] a.png');
  });

  it('dataUrlToImageBlock 只认 image/*', () => {
    expect(dataUrlToImageBlock('data:text/plain;base64,QQ==')).toBeNull();
    expect(dataUrlToImageBlock('not-a-data-url')).toBeNull();
  });
});

describe('cache_control 断点', () => {
  it('首条 user 与最后一条消息各打一个，中间不打', () => {
    const messages = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ];
    const out = applyCacheControl(messages);
    expect(Array.isArray(out[0].content)).toBe(true);
    expect(out[0].content.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    expect(out[1].content).toEqual([{ type: 'text', text: 'b' }]);
    expect(out[2].content.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    // 不改入参
    expect(messages[0].content).toBe('a');
  });
});

describe('请求体', () => {
  it('保留字段不能被额外参数覆盖，thinking 只在开启时出现', () => {
    const body = buildAnthropicBody({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 1024,
      extraParams: { model: 'evil', messages: [], stream: false, max_tokens: 1, thinking: {}, temperature: 0.2 },
      thinking: { budgetTokens: 2048 },
    });
    expect(body.model).toBe('m');
    expect(body.messages).toHaveLength(1);
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(1024);
    expect(body.temperature).toBe(0.2);
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });

    const off = buildAnthropicBody({ model: 'm', messages: [], maxTokens: 10, thinking: null });
    expect(off.thinking).toBeUndefined();

    // DeepSeek：选 off 时合并显式关闭参数
    const deepseekOff = buildAnthropicBody({ model: 'm', messages: [], maxTokens: 10, thinking: null, disableThinkingParams: { thinking: { type: 'disabled' } } });
    expect(deepseekOff.thinking).toEqual({ type: 'disabled' });
  });

  it('max_tokens 三级兜底', () => {
    expect(resolveAnthropicMaxTokens(100, { maxTokens: 200 })).toBe(100);
    expect(resolveAnthropicMaxTokens(null, { maxTokens: 200 })).toBe(200);
    expect(resolveAnthropicMaxTokens(undefined, null)).toBe(8192);
    expect(resolveAnthropicMaxTokens(0, { maxTokens: -1 })).toBe(8192);
  });

  it('档位值或档位名都能映射成 budget_tokens，off 返回 null', () => {
    const meta = {
      reasoningEnabled: true,
      reasoningLevels: [
        { id: 'off', value: '' },
        { id: 'low', value: '1024' },
        { id: 'high', value: '8192' },
        { id: 'max', value: '16384' },
      ],
      defaultEffort: 'high',
    };
    expect(anthropicThinkingOf(meta, 'off', 8192)).toBeNull();
    expect(anthropicThinkingOf(meta, 'high', 8192)).toEqual({ budgetTokens: 8192, maxTokens: 9216 });
    expect(anthropicThinkingOf(meta, 'low', 4096)).toEqual({ budgetTokens: 1024, maxTokens: 4096 });
    // 档位名（用户没改成数字）
    const named = { reasoningEnabled: true, reasoningLevels: [{ id: 'high', value: 'high' }] };
    expect(anthropicThinkingOf(named, 'high', 2048)).toEqual({ budgetTokens: 8192, maxTokens: 9216 });
    expect(anthropicThinkingOf(null, 'high', 2048)).toBeNull();
  });
});

describe('SSE 解析', () => {
  const frame = (type, obj) => 'event: ' + type + '\ndata: ' + JSON.stringify(obj) + '\n\n';

  it('文本 / 思考增量、usage 分两次上报、message_stop 收尾', () => {
    const parser = createAnthropicStreamParser();
    parser.push(frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 6, cache_creation_input_tokens: 2, output_tokens: 1 } } }));
    parser.push(frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想一下' } }));
    parser.push(frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } }));
    parser.push(frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }));
    parser.push(frame('message_stop', { type: 'message_stop' }));
    const res = parser.finish();
    expect(res.content).toBe('你好');
    expect(res.think).toBe('想一下');
    expect(res.sawDone).toBe(true);
    expect(res.stopReason).toBe('end_turn');
    expect(res.usage).toMatchObject({ input_tokens: 18, output_tokens: 5, total_tokens: 23, cache_read_tokens: 6, cache_miss_tokens: 12, cache_creation_tokens: 2 });
  });

  it('没有 message_stop 但有 stop_reason 也算正常结束', () => {
    const parser = createAnthropicStreamParser();
    parser.push(frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } }));
    parser.push(frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1 } }));
    const res = parser.finish();
    expect(res.sawDone).toBe(true);
    expect(res.stopReason).toBe('max_tokens');
  });

  it('流内 error 事件带出类型', () => {
    const parser = createAnthropicStreamParser();
    parser.push(frame('error', { type: 'error', error: { type: 'overloaded_error', message: '过载' } }));
    const res = parser.finish();
    expect(res.error).toBe('过载');
    expect(res.errorType).toBe('overloaded_error');
    expect(res.sawDone).toBe(false);
  });
});

describe('usage 归一', () => {
  it('缓存读写并入 input_tokens，同时保留命中与未命中', () => {
    expect(normalizeAnthropicUsage({ input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 6, cache_creation_input_tokens: 4 }))
      .toMatchObject({ input_tokens: 20, output_tokens: 2, total_tokens: 22, cache_read_tokens: 6, cache_miss_tokens: 14 });
    // 没有缓存字段时不伪造命中
    const plain = normalizeAnthropicUsage({ input_tokens: 5, output_tokens: 1 });
    expect(plain.cache_read_tokens).toBeUndefined();
    expect(plain.cache_miss_tokens).toBeUndefined();
  });
});

describe('错误分类', () => {
  it('六类错误与重试判定', () => {
    expect(classifyAnthropicFailure({ status: 401 }).code).toBe('AUTH');
    expect(classifyAnthropicFailure({ status: 401 }).retry).toBe(false);
    expect(classifyAnthropicFailure({ status: 429 }).code).toBe('RATE_LIMIT');
    expect(classifyAnthropicFailure({ status: 429 }).retry).toBe(true);
    expect(classifyAnthropicFailure({ status: 529, type: 'overloaded_error' }).code).toBe('SERVER');
    expect(classifyAnthropicFailure({ status: 529 }).retry).toBe(true);
    expect(classifyAnthropicFailure({ status: 400, type: 'invalid_request_error' }).code).toBe('INVALID_REQUEST');
    expect(classifyAnthropicFailure({ status: 400, message: 'prompt is too long: 210000 tokens' }).code).toBe('CONTEXT_WINDOW_EXCEEDED');
    expect(classifyAnthropicFailure({ status: 403 }).code).toBe('AUTH');
  });

  it('retry-after 支持秒数与日期', () => {
    const now = Date.parse('2026-12-05T00:00:00Z');
    expect(classifyAnthropicFailure({ status: 429, retryAfter: '3', now }).retryAfterMs).toBe(3000);
    expect(classifyAnthropicFailure({ status: 429, retryAfter: '2026-12-05T00:00:10Z', now }).retryAfterMs).toBe(10000);
    expect(classifyAnthropicFailure({ status: 429, retryAfter: 'bogus', now }).retryAfterMs).toBeUndefined();
  });
});

describe('模型列表与内置表', () => {
  it('解析 data[].id 与 display_name', () => {
    const listed = parseAnthropicModelList({ data: [
      { type: 'model', id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
      { type: 'model', id: 'claude-sonnet-4-5', display_name: '重复' },
      { type: 'model', id: 'claude-haiku-4-5' },
    ] });
    expect(listed).toEqual([
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      { id: 'claude-haiku-4-5' },
    ]);
    expect(() => parseAnthropicModelList({})).toThrow();
  });

  it('内置前缀表：opus / sonnet / haiku，别的返回 null', () => {
    expect(builtinAnthropicMeta('claude-sonnet-4-5-20250929')).toMatchObject({ contextWindow: 200000, maxTokens: 64000, reasoningEnabled: true, defaultEffort: 'high' });
    expect(builtinAnthropicMeta('claude-opus-4-1')).toMatchObject({ maxTokens: 32000 });
    expect(builtinAnthropicMeta('gpt-4o')).toBeNull();
    expect(builtinAnthropicMeta('')).toBeNull();
  });
});
