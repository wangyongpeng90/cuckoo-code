/**
 * [261130-h4n8qw-cuko-openai-attachments] 附件进请求体的纯函数测试
 * 设计见 docs/requirements/261130-h4n8qw-cuko-openai-attachments.md
 */
import { describe, it, expect } from 'vitest';
import {
  buildChatMessages,
  buildChatMessagesWithAttachments,
  buildAttachmentHandleText,
  parseSentAttachments,
  parseStoredAttachmentMeta,
  redactImageBase64,
  isImageRejection,
} from '../src/app/cuko-openai.js';

const DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

const img = (over) => ({
  filename: 'shot.png',
  mimeType: 'image/png',
  path: 's1/m1/0.png',
  bytes: 2048,
  sha256: '9f3a2c1b8d4e',
  ...(over || {}),
});

const row = (sent_role, sent_text, atts) => ({
  sent_role,
  sent_text,
  sent_attachments: atts ? JSON.stringify(atts) : null,
});

const assembly = (over) => ({
  resolveAbsPath: (rel) => 'C:\\data\\cuko-attachments\\' + rel.split('/').join('\\'),
  loadImageDataUrl: () => DATA_URL,
  ...(over || {}),
});

describe('无附件时与原实现逐字节一致', () => {
  it('纯文本历史', () => {
    const rows = [row('user', '你好'), row('assistant', '在'), row('user', '看下代码')];
    expect(buildChatMessagesWithAttachments(rows, assembly())).toEqual(buildChatMessages(rows));
  });

  it('相邻同角色合并', () => {
    const rows = [row('user', 'a'), row('user', 'b'), row('assistant', 'c')];
    expect(buildChatMessagesWithAttachments(rows, assembly())).toEqual([
      { role: 'user', content: 'a\n\nb' },
      { role: 'assistant', content: 'c' },
    ]);
  });
});

describe('缓存铁律：同一输入两次结果完全相同', () => {
  it('带图片也稳定', () => {
    const rows = [row('user', '看图', [img()]), row('assistant', '收到'), row('user', '继续')];
    const a = JSON.stringify(buildChatMessagesWithAttachments(rows, assembly()));
    const b = JSON.stringify(buildChatMessagesWithAttachments(rows, assembly()));
    expect(a).toBe(b);
  });
});

describe('图片走 image_url', () => {
  it('文本段在前，图片段在后', () => {
    const msgs = buildChatMessagesWithAttachments([row('user', '看图', [img()])], assembly());
    expect(msgs).toHaveLength(1);
    expect(Array.isArray(msgs[0].content)).toBe(true);
    expect(msgs[0].content[0]).toEqual({ type: 'text', text: '看图' });
    expect(msgs[0].content[1]).toEqual({ type: 'image_url', image_url: { url: DATA_URL } });
  });

  it('纯附件没有空的文本段', () => {
    const msgs = buildChatMessagesWithAttachments([row('user', '', [img()])], assembly());
    expect(msgs[0].content).toEqual([{ type: 'image_url', image_url: { url: DATA_URL } }]);
  });
});

describe('普通文件走句柄文本', () => {
  it('不内联字节，带文件名/大小/类型/路径', () => {
    const att = img({ filename: '报告.pdf', mimeType: 'application/pdf', path: 's1/m1/0.pdf', bytes: 1258291 });
    const msgs = buildChatMessagesWithAttachments([row('user', '看下这个', [att])], assembly());
    const text = msgs[0].content;
    expect(typeof text).toBe('string');
    expect(text).toContain('[附件] 报告.pdf');
    expect(text).toContain('1.2 MB');
    expect(text).toContain('application/pdf');
    expect(text).toContain('sha256: 9f3a2c1b8d4e');
    expect(text).toContain('C:\\data\\cuko-attachments\\s1\\m1\\0.pdf');
    expect(text).not.toContain('base64');
  });
});

describe('降级路径', () => {
  it('读图失败降级成句柄文本', () => {
    const msgs = buildChatMessagesWithAttachments([row('user', '看图', [img()])], assembly({ loadImageDataUrl: () => null }));
    expect(typeof msgs[0].content).toBe('string');
    expect(msgs[0].content).toContain('[附件] shot.png');
  });

  it('模型不支持看图时图片也走句柄', () => {
    const msgs = buildChatMessagesWithAttachments([row('user', '看图', [img()])], assembly({ imagesAllowed: false }));
    expect(typeof msgs[0].content).toBe('string');
    expect(msgs[0].content).toContain('shot.png');
  });

  it('没有 sha256 时不出现该段', () => {
    const text = buildAttachmentHandleText(img({ sha256: '' }), 'C:\\x\\0.png');
    expect(text).not.toContain('sha256');
  });
});

describe('相邻同角色合并后的 parts 顺序', () => {
  it('先拼文本，再按行序追加图片', () => {
    const rows = [
      row('user', '第一张', [img({ path: 's1/m1/0.png' })]),
      row('user', '第二张', [img({ path: 's1/m2/0.png' })]),
    ];
    const msgs = buildChatMessagesWithAttachments(rows, {
      resolveAbsPath: (rel) => 'X/' + rel,
      loadImageDataUrl: (att) => 'data:image/png;base64,' + att.path,
    });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content[0]).toEqual({ type: 'text', text: '第一张\n\n第二张' });
    expect(msgs[0].content[1].image_url.url).toBe('data:image/png;base64,s1/m1/0.png');
    expect(msgs[0].content[2].image_url.url).toBe('data:image/png;base64,s1/m2/0.png');
  });
});

describe('坏数据不抛错', () => {
  it('清单不是 JSON / 不是数组 / 路径是 data URL', () => {
    expect(parseSentAttachments('not json')).toEqual([]);
    expect(parseSentAttachments('{"a":1}')).toEqual([]);
    expect(parseSentAttachments(JSON.stringify([{ path: 'data:image/png;base64,AA' }]))).toEqual([]);
    expect(parseSentAttachments(null)).toEqual([]);
  });

  it('清单项缺字段时给默认值', () => {
    const [att] = parseSentAttachments(JSON.stringify([{ path: 's/1/0.png' }]));
    expect(att).toEqual({ filename: 'attachment', mimeType: '', path: 's/1/0.png', bytes: 0, sha256: '' });
  });
});

describe('parseStoredAttachmentMeta', () => {
  it('取 {v:1} 形状的 path', () => {
    const raw = JSON.stringify({ v: 1, text: '看图', attachments: [{ filename: 'a.png', mimeType: 'image/png', path: 's/1/0.png' }] });
    expect(parseStoredAttachmentMeta(raw)).toEqual([{ filename: 'a.png', mimeType: 'image/png', path: 's/1/0.png' }]);
  });

  it('兼容早期 file part 数组，并过滤 data URL', () => {
    const raw = JSON.stringify([
      { type: 'text', text: '看图' },
      { type: 'file', filename: 'a.png', mimeType: 'image/png', data: 's/1/0.png' },
      { type: 'file', filename: 'b.png', mimeType: 'image/png', data: 'data:image/png;base64,AA' },
    ]);
    expect(parseStoredAttachmentMeta(raw)).toEqual([{ filename: 'a.png', mimeType: 'image/png', path: 's/1/0.png' }]);
  });

  it('纯文本返回空', () => {
    expect(parseStoredAttachmentMeta('你好')).toEqual([]);
  });
});

describe('请求日志脱敏', () => {
  it('图片 base64 换成字节数摘要，其余原样', () => {
    const body = JSON.stringify({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }, { type: 'text', text: '看图' }] }],
    });
    const out = redactImageBase64(body);
    expect(out).not.toContain('iVBORw0KGgo=');
    expect(out).toMatch(/data:image\/png;base64,<已省略 \d+ 字节>/);
    expect(out).toContain('看图');
  });

  it('没有 base64 时原样返回', () => {
    const body = '{"model":"x","messages":[{"role":"user","content":"你好"}]}';
    expect(redactImageBase64(body)).toBe(body);
  });
});

describe('图片被拒判定', () => {
  it('认出常见的拒图报错', () => {
    expect(isImageRejection('unknown variant ' + String.fromCharCode(96) + 'image_url' + String.fromCharCode(96) + ', expected ' + String.fromCharCode(96) + 'text' + String.fromCharCode(96))).toBe(true);
    expect(isImageRejection('unsupported content type')).toBe(true);
    expect(isImageRejection('Invalid image format')).toBe(true);
  });

  it('普通 400 不误判', () => {
    expect(isImageRejection('max_tokens is too large')).toBe(false);
    expect(isImageRejection('')).toBe(false);
  });
});

describe('零拷贝：文档登记绝对路径', () => {
  it('parseStoredAttachmentMeta 认绝对路径', () => {
    const raw = JSON.stringify({ v: 1, text: '看下', attachments: [{ filename: 'a.pdf', mimeType: 'application/pdf', path: 'C:\\docs\\a.pdf' }] });
    expect(parseStoredAttachmentMeta(raw)).toEqual([{ filename: 'a.pdf', mimeType: 'application/pdf', path: 'C:\\docs\\a.pdf' }]);
  });

  it('parseSentAttachments 认绝对路径，data URL 仍被过滤', () => {
    const atts = parseSentAttachments(JSON.stringify([
      { filename: 'a.pdf', mimeType: 'application/pdf', path: 'C:\\docs\\a.pdf', bytes: 1234, sha256: 'abc' },
      { filename: 'x.png', mimeType: 'image/png', path: 'data:image/png;base64,AA' },
    ]));
    expect(atts).toHaveLength(1);
    expect(atts[0].path).toBe('C:\\docs\\a.pdf');
  });
});
