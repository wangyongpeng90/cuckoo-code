/**
 * [261130-sweep-cuko-attachments] 删会话时同步删附件目录
 * 设计见 docs/requirements/261130-sweep-cuko-attachments.md
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeSessionAttachments } from '../src/app/cuko-attachments.js';

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuko-rmsess-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const put = (rel) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
};

describe('removeSessionAttachments', () => {
  it('删掉该会话的整个目录，其他会话不受影响', () => {
    put('s1/msg1/0.png');
    put('s1/msg1/0.norm.jpg');
    put('s2/msg1/0.png');
    expect(removeSessionAttachments(root, 's1')).toBe(true);
    expect(fs.existsSync(path.join(root, 's1'))).toBe(false);
    expect(fs.existsSync(path.join(root, 's2/msg1/0.png'))).toBe(true);
  });

  it('目录不存在也算成功（幂等）', () => {
    expect(removeSessionAttachments(root, 'nope')).toBe(true);
  });

  it('带路径分隔的 id 直接拒绝', () => {
    put('s1/msg1/0.png');
    expect(removeSessionAttachments(root, '../etc')).toBe(false);
    expect(removeSessionAttachments(root, 'a/b')).toBe(false);
    expect(removeSessionAttachments(root, '..')).toBe(false);
    expect(fs.existsSync(path.join(root, 's1/msg1/0.png'))).toBe(true);
  });
});
