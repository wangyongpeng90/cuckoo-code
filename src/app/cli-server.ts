/**
 * [261201-m7x2qd-cuko-cli-provider] cuko 命令行的本地服务端。
 * Windows 用命名管道，macOS/Linux 用 userData 下的 unix socket；
 * 协议是一行一条 JSON，带 token 鉴权（token 文件在 userData 下，靠目录 ACL 保护）。
 * 详见 docs/requirements/261201-m7x2qd-cuko-cli-provider.md
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { saveProvider, refreshProviderModels, setActiveIfNone } from './cuko-provider-store.js';

export interface CliPaths {
  socketPath: string;
  tokenPath: string;
}

/** 客户端要按同样的规则算出通道位置，两边必须一致 */
export function cliPaths(userDataDir: string): CliPaths {
  const tokenPath = path.join(userDataDir, 'cuko-cli.token');
  if (process.platform === 'win32') {
    const safe = String(userDataDir).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
    return { socketPath: '\\\\.\\pipe\\cukocode-' + safe, tokenPath };
  }
  return { socketPath: path.join(userDataDir, 'cuko-cli.sock'), tokenPath };
}

function ensureToken(tokenPath: string): string {
  try {
    const v = fs.readFileSync(tokenPath, 'utf8').trim();
    if (v) return v;
  } catch { /* 不存在就重建 */ }
  const token = randomBytes(24).toString('hex');
  try { fs.writeFileSync(tokenPath, token, { mode: 0o600 }); } catch { /* ignore */ }
  return token;
}

/** 地址 -> 稳定 id：host:port 归一化成 127-0-0-1-8787 */
export function providerIdFromUrl(rawUrl: string): string {
  let host = '';
  try {
    host = new URL(String(rawUrl)).host;
  } catch {
    host = String(rawUrl || '');
  }
  const id = host.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  return id || 'provider';
}

export interface ProviderAddResult {
  ok: boolean;
  code?: number;
  error?: string;
  providerId?: string;
  name?: string;
  modelCount?: number;
  activeSet?: boolean;
}

/** provider.add 的完整流程：写 Provider -> 拉模型 -> 没选中过就设默认 */
export async function addProviderFromCli(db: any, args: any): Promise<ProviderAddResult> {
  const url = String((args && args.url) || '').trim();
  if (!url) return { ok: false, code: 2, error: '缺少 --url' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, code: 2, error: '地址不合法：' + url };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 2, error: '只支持 http/https 地址' };
  }
  const id = String((args && args.id) || '').trim() || providerIdFromUrl(url);
  const name = String((args && args.name) || '').trim() || parsed.host;
  const protocol = String((args && args.protocol) || '').trim() || 'cuko';
  const saved = await saveProvider(db, { id, name, baseUrl: url, protocol, apiKey: args && args.apiKey });
  if (!saved.success) return { ok: false, code: 2, error: saved.error || '保存失败' };
  let modelCount = 0;
  let modelError: string | undefined;
  try {
    const r = await refreshProviderModels(db, id);
    modelCount = r.count;
    if (r.error) modelError = r.error;
  } catch (err: any) {
    modelError = String((err && err.message) || err);
  }
  const first = db.prepare('SELECT model_id FROM cuko_models WHERE provider_id = ? ORDER BY rowid ASC LIMIT 1').get(id) as any;
  let activeSet = false;
  if (!modelError && first && first.model_id) activeSet = setActiveIfNone(db, id, String(first.model_id));
  if (modelError) return { ok: false, code: 4, error: modelError, providerId: id, name, modelCount: 0, activeSet };
  return { ok: true, providerId: id, name, modelCount, activeSet };
}

export interface CliServerOptions {
  db: any;
  userDataDir: string;
  /** 处理完成后通知界面（打开设置页 + toast） */
  onProviderAdded?: (result: ProviderAddResult) => void;
}

export interface CliServerHandle {
  paths: CliPaths;
  close: () => void;
}

export function startCliServer(opts: CliServerOptions): CliServerHandle {
  const paths = cliPaths(opts.userDataDir);
  const token = ensureToken(paths.tokenPath);
  try {
    if (process.platform !== 'win32' && fs.existsSync(paths.socketPath)) fs.unlinkSync(paths.socketPath);
  } catch { /* ignore */ }
  const server = net.createServer((socket: net.Socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => { /* 客户端提前断开，忽略 */ });
    let buf = '';
    socket.on('data', (chunk: any) => {
      buf += String(chunk);
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf('\n');
        if (line) void handleLine(line, socket, token, opts);
      }
    });
  });
  server.on('error', (err: any) => console.error('[cli] 本地通道监听失败:', (err && err.message) || err));
  try {
    server.listen(paths.socketPath);
  } catch (err: any) {
    console.error('[cli] 本地通道启动异常:', (err && err.message) || err);
  }
  return {
    paths,
    close: () => { try { server.close(); } catch { /* ignore */ } },
  };
}

function reply(socket: net.Socket, payload: any): void {
  try { socket.write(JSON.stringify(payload) + '\n'); } catch { /* ignore */ }
}

function tokenMatches(given: unknown, expected: string): boolean {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try { return timingSafeEqual(a, b); } catch { return false; }
}

async function handleLine(line: string, socket: net.Socket, token: string, opts: CliServerOptions): Promise<void> {
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    reply(socket, { ok: false, code: 2, error: '请求不是合法 JSON' });
    return;
  }
  if (!req || typeof req !== 'object') {
    reply(socket, { ok: false, code: 2, error: '请求格式不正确' });
    return;
  }
  const id = typeof req.id === 'string' ? req.id : '';
  if (!tokenMatches(req.token, token)) {
    reply(socket, { id, ok: false, code: 5, error: '鉴权失败' });
    return;
  }
  if (req.cmd === 'ping') {
    reply(socket, { id, ok: true, data: { version: 1 } });
    return;
  }
  if (req.cmd === 'provider.add') {
    const r = await addProviderFromCli(opts.db, req.args || {});
    reply(socket, {
      id,
      ok: r.ok,
      code: r.code,
      error: r.error,
      data: { providerId: r.providerId, name: r.name, modelCount: r.modelCount, activeSet: r.activeSet },
    });
    try {
      if (opts.onProviderAdded) opts.onProviderAdded(r);
    } catch { /* ignore */ }
    return;
  }
  reply(socket, { id, ok: false, code: 2, error: '未知命令：' + String(req.cmd) });
}
