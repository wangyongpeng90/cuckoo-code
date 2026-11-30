/**
 * [261130-sweep-cuko-attachments] 孤儿附件清理
 * 设计见 docs/requirements/261130-sweep-cuko-attachments.md
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sweepAttachments, removeSessionAttachments } from '../src/app/cuko-attachments.js';

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuko-sweep-test-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const put = (rel, content = "x") => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};

describe('sweepAttachments', () => {
  it('会话已删：整个目录被删掉', () => {
    put('gone/msg1/0.png', 'aaaa');
    put('live/msg1/0.png');
    const st = sweepAttachments(root, ['live'], ['live/msg1/0.png']);
    expect(st.removedDirs).toBe(1);
    expect(fs.existsSync(path.join(root, 'gone'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'live/msg1/0.png'))).toBe(true);
  });

  it('存活会话：没被引用的文件删掉，被引用的留下', () => {
    put('live/msg1/0.png', 'keep');
    put('live/msg1/0.norm.jpg', 'norm');
    put('live/msg1/1.png', 'orphan');
    const st = sweepAttachments(root, ['live'], ['live/msg1/0.png', 'live/msg1/0.norm.jpg']);
    expect(st.removedFiles).toBe(1);
    expect(st.freedBytes).toBe('orphan'.length);
    expect(fs.existsSync(path.join(root, 'live/msg1/0.png'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'live/msg1/0.norm.jpg'))).toBe(true);
  });

  it('引用里写的是反斜杠也能匹配上', () => {
    put('live/msg1/0.png', 'keep');
    const st = sweepAttachments(root, ['live'], ['live\\msg1\\0.png']);
    expect(st.removedFiles).toBe(0);
    expect(fs.existsSync(path.join(root, 'live/msg1/0.png'))).toBe(true);
  });

  it('根目录不存在：返回零，不抛', () => {
    fs.rmSync(root, { recursive: true, force: true });
    expect(sweepAttachments(root, [], [])).toEqual({ removedDirs: 0, removedFiles: 0, freedBytes: 0 });
  });

  it('空目录也按孤儿处理', () => {
    fs.mkdirSync(path.join(root, 'gone/msg1'), { recursive: true });
    const st = sweepAttachments(root, [], []);
    expect(st.removedDirs).toBe(1);
  });
});

describe('removeSessionAttachments', () => {
  it('删掉指定会话目录', () => {
    put('s1/msg/0.png');
    expect(removeSessionAttachments(root, 's1')).toBe(true);
    expect(fs.existsSync(path.join(root, 's1'))).toBe(false);
  });

  it('带路径分隔的 id 直接拒绝', () => {
    put('s1/msg/0.png');
    expect(removeSessionAttachments(root, '../etc')).toBe(false);
    expect(removeSessionAttachments(root, 'a/b')).toBe(false);
    expect(fs.existsSync(path.join(root, 's1'))).toBe(true);
  });
});
