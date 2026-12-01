/**
 * [261130-h4n8qw-cuko-openai-attachments] 附件落盘的唯一真相源。
 *
 * 目录：<userData>/cuko-attachments/<sessionId>/<messageId>/<index>.<ext>
 * 这里只做「路径换算 + 读写 + 规范化（压缩）」，不含协议与请求体逻辑——那些在 cuko-openai.ts。
 * 设计见 docs/requirements/261130-h4n8qw-cuko-openai-attachments.md。
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  attachmentMime,
  formatAttachmentBytes,
  isImageAttachment,
  type SentAttachment,
  type StoredAttachmentMeta,
} from './cuko-openai.js';

// 与 src/app/ipc/cuko.ts 同一套写法：主进程模块用 createRequire 取 electron，不静态 import
const require = createRequire(import.meta.url);

/** 单张图片原始字节上限 */
export const ATTACHMENT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** 单条消息图片张数上限 */
export const ATTACHMENT_IMAGE_MAX_COUNT = 6;
/** 单条消息附件总字节上限 */
export const ATTACHMENT_TOTAL_MAX_BYTES = 50 * 1024 * 1024;
/** 超过这个字节数、或长边超过 NORMALIZE_MAX_EDGE，才压缩一次 */
const NORMALIZE_MIN_BYTES = 2 * 1024 * 1024;
const NORMALIZE_MAX_EDGE = 2048;
const NORMALIZE_QUALITY = 85;

/** <userData>/cuko-attachments */
export function attachmentsRoot(): string {
  return join(require('electron').app.getPath('userData'), 'cuko-attachments');
}

/** 相对路径 → 绝对路径；越界（../ 之类）返回 null */
export function resolveAttachmentPath(relPath: string): string | null {
  const root = attachmentsRoot();
  const abs = resolve(root, String(relPath || ''));
  const rel = relative(root, abs);
  // 防止 ../ 越权读到附件目录之外的文件
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return abs;
}

/**
 * [261130-h4n8qw] 附件清单里的路径 → 绝对路径。
 * 绝对路径原样返回（零拷贝的文档），相对路径才走上面那套越权校验。
 */
export function resolveAttachmentFsPath(relOrAbs: string): string | null {
  const p = String(relOrAbs || '');
  if (!p) return null;
  return isAbsolute(p) ? p : resolveAttachmentPath(p);
}

/** 读附件字节（base64）；越界或读失败返回错误，供 IPC 与运行器共用 */
export function readAttachmentBase64(relPath: string): { success: boolean; data?: string; error?: string } {
  const abs = resolveAttachmentPath(relPath);
  if (!abs) return { success: false, error: 'invalid path' };
  try {
    return { success: true, data: readFileSync(abs).toString('base64') };
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) };
  }
}

/**
 * 压缩一次并写盘；不需要压、解不开、压完反而更大都返回 null（那就发原图）。
 * 只在落库时调用一次，结果写进清单，之后每轮重放都读这份固化文件——不重算，缓存才稳。
 */
function normalizeImage(relPath: string, buf: Buffer): { path: string; bytes: number } | null {
  try {
    const { nativeImage } = require('electron');
    const image = nativeImage.createFromBuffer(buf);
    if (!image || image.isEmpty()) return null;
    const size = image.getSize();
    const longEdge = Math.max(size.width, size.height);
    if (buf.length <= NORMALIZE_MIN_BYTES && longEdge <= NORMALIZE_MAX_EDGE) return null;
    const scaled = longEdge > NORMALIZE_MAX_EDGE
      ? (size.width >= size.height ? image.resize({ width: NORMALIZE_MAX_EDGE }) : image.resize({ height: NORMALIZE_MAX_EDGE }))
      : image;
    const jpeg = scaled.toJPEG(NORMALIZE_QUALITY);
    if (!jpeg || jpeg.length === 0 || jpeg.length >= buf.length) return null;
    const normRel = String(relPath).replace(/\.[^./]*$/, '') + '.norm.jpg';
    writeFileSync(join(attachmentsRoot(), normRel), jpeg);
    return { path: normRel, bytes: jpeg.length };
  } catch {
    return null;
  }
}

/** 一条附件：读字节、算哈希、图片按需压缩 */
function prepareOne(meta: StoredAttachmentMeta): { ok: true; att: SentAttachment } | { ok: false; error: string } {
  const abs = resolveAttachmentFsPath(meta.path);
  if (!abs) return { ok: false, error: '附件路径不合法：' + meta.filename };
  let stat: any;
  try {
    stat = statSync(abs);
  } catch {
    return { ok: false, error: '附件文件不存在：' + meta.filename };
  }
  if (!stat.isFile()) return { ok: false, error: '附件不是文件：' + meta.filename };
  const image = isImageAttachment(meta);
  if (image && stat.size > ATTACHMENT_IMAGE_MAX_BYTES) {
    return { ok: false, error: '图片「' + meta.filename + '」' + formatAttachmentBytes(stat.size) + '，超过单张 20 MB 上限' };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(abs);
  } catch (err: any) {
    return { ok: false, error: '读取附件失败：' + meta.filename + '（' + (err?.message || String(err)) + '）' };
  }
  const att: SentAttachment = {
    filename: meta.filename,
    mimeType: attachmentMime(meta),
    path: meta.path,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex').slice(0, 12),
  };
  if (image) {
    const norm = normalizeImage(meta.path, buf);
    if (norm) {
      att.normPath = norm.path;
      att.normBytes = norm.bytes;
    }
  }
  return { ok: true, att };
}

export type PreparedAttachments = { ok: true; attachments: SentAttachment[] } | { ok: false; error: string };

/**
 * 一条用户消息的全部附件：上限校验 + 逐条固化；任何一条不合格整条消息失败（不留半成品）。
 *
 * 只在「发送」时跑一次，结果写进消息行；之后每轮重放只读固化结果，不再回看原文件。
 * 图片与文档的规则不同：图片要进请求体（受张数与体积限制），文档只登记路径（零拷贝，不设限）。
 */
export function prepareSentAttachments(metas: StoredAttachmentMeta[]): PreparedAttachments {
  const out: SentAttachment[] = [];
  let images = 0;
  let total = 0;
  for (const meta of metas) {
    const one = prepareOne(meta);
    if (!one.ok) return one;
    const att = one.att;
    // [261130-h4n8qw] 只有图片进请求体：张数与总量上限只对图片有意义，文档走句柄不占体积
    if (isImageAttachment(att)) {
      images += 1;
      total += att.bytes;
      if (images > ATTACHMENT_IMAGE_MAX_COUNT) {
        return { ok: false, error: '一条消息最多 ' + ATTACHMENT_IMAGE_MAX_COUNT + ' 张图片，请分开发送' };
      }
      if (total > ATTACHMENT_TOTAL_MAX_BYTES) {
        return { ok: false, error: '图片合计超过 ' + formatAttachmentBytes(ATTACHMENT_TOTAL_MAX_BYTES) + '，请分开发送' };
      }
    }
    out.push(att);
  }
  return { ok: true, attachments: out };
}

/**
 * [261130-sweep-cuko-attachments] 清理孤儿附件。
 *
 * - 会话已不存在的目录：整个删掉
 * - 存活会话里没被任何消息引用的文件：删掉（发送失败留下的残渣）
 *
 * 只看根目录内的相对路径——零拷贝文档登记的是绝对路径，在根目录之外，天然不会被碰到。
 * 任何一步失败都吞掉：清理是维护动作，不能影响启动或删会话。
 */
export function sweepAttachments(
  root: string,
  liveSessionIds: Iterable<string>,
  referencedRelPaths: Iterable<string>,
): { removedDirs: number; removedFiles: number; freedBytes: number } {
  const live = new Set(liveSessionIds);
  const refs = new Set<string>();
  for (const p of referencedRelPaths) refs.add(String(p).replace(/\\/g, '/'));
  const stats = { removedDirs: 0, removedFiles: 0, freedBytes: 0 };
  let entries: any[];
  try {
    entries = readdirSync(root, { withFileTypes: true }) as any[];
  } catch {
    return stats;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = join(root, e.name);
    if (!live.has(e.name)) {
      try {
        rmSync(dir, { recursive: true, force: true });
        stats.removedDirs += 1;
      } catch { /* 占用中就先留着，下次再删 */ }
      continue;
    }
    const walk = (p: string): void => {
      let items: any[];
      try {
        items = readdirSync(p, { withFileTypes: true }) as any[];
      } catch {
        return;
      }
      for (const m of items) {
        const q = join(p, m.name);
        if (m.isDirectory()) {
          walk(q);
          continue;
        }
        const rel = relative(root, q).replace(/\\/g, '/');
        if (refs.has(rel)) continue;
        try {
          const size = statSync(q).size;
          rmSync(q, { force: true });
          stats.removedFiles += 1;
          stats.freedBytes += size;
        } catch { /* 同上 */ }
      }
    };
    walk(dir);
  }
  return stats;
}

/** [261130-sweep-cuko-attachments] 删会话时同步删目录；id 只允许字母数字下划线连字符，挡住路径穿越 */
export function removeSessionAttachments(root: string, sessionId: string): boolean {
  const id = String(sessionId || '');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;
  try {
    rmSync(join(root, id), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** [261130-sweep-cuko-attachments] 删会话时同步删目录；id 只允许字母数字下划线连字符，挡住路径穿越 */
export function removeSessionAttachments(root: string, sessionId: string): boolean {
  const id = String(sessionId || '');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;
  try {
    rmSync(join(root, id), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
