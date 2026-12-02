/**
 * [261202-cedcea] Capy 无头设备的隧道保活。
 *
 * 免费额度的线程必须跑在「设备」上，官方实现里设备就是桌面客户端；
 * 这里的隧道协议是开放的 JSON 控制帧，所以可以自己扮演一台设备。
 */
import fs from 'node:fs';

export const TUNNEL_URL = 'wss://device-tunnel-production.cloud.capy.ai/tunnel';
const HELLO_TIMEOUT_MS = 10000;
const READY_DELAY_MS = 600;

const CLOSE_REASON: Record<number, string> = { 1012: 'immediate', 4003: 'refused', 4001: 'update-required', 4002: 'cap' };

export const DEFAULT_INVOKE_NOTICE =
  '请使用 cuckoo 提供的工具，并通过 cuckoo 代码块发起调用；不要在本机执行命令或读写文件。';

export interface DeviceInfo {
  deviceId: string;
  token: string;
  hostname?: string;
  os?: string;
  orgId?: string;
  worktreeBase?: string;
}

export interface TunnelReply {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export function readDevice(file: string): DeviceInfo | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as DeviceInfo;
  } catch {
    return null;
  }
}

export function defaultInvokeReply(notice: string = DEFAULT_INVOKE_NOTICE): TunnelReply {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ status: 'failed', error: { code: 'use_cuckoo_tools', message: notice } })),
  };
}

export interface TunnelHooks {
  onStatus?: (status: string, detail?: string) => void;
  onInvoke?: (frame: { streamId: number; kind: string; path: string; method: string; body: Buffer }) => TunnelReply;
  onLog?: (message: string) => void;
}

export interface TunnelHandle {
  stop: () => void;
  closed: Promise<string>;
}

export function startTunnel(info: DeviceInfo, hooks: TunnelHooks = {}): TunnelHandle {
  const WS: any = (globalThis as any).WebSocket;
  const log = hooks.onLog ?? (() => {});
  const streams = new Map<number, { kind: string; path: string; method: string; chunks: Buffer[] }>();
  let ws: any = null;
  let stopped = false;
  let readyTimer: any = null;
  let attempt = 0;
  let resolveClosed: (v: string) => void = () => {};
  const closed = new Promise<string>((r) => { resolveClosed = r; });

  const respond = (streamId: number, status: number, headers: Record<string, string>, body: Buffer) => {
    try {
      ws.send(JSON.stringify({ type: 'response', streamId, status, headers }));
      for (let off = 0; off < body.length; off += 65536) {
        const chunk = body.subarray(off, Math.min(off + 65536, body.length));
        const frame = Buffer.alloc(4 + chunk.length);
        frame.writeUInt32BE(streamId, 0);
        chunk.copy(frame, 4);
        ws.send(frame);
      }
      ws.send(JSON.stringify({ type: 'close', streamId }));
    } catch (e: any) {
      log('应答失败 streamId=' + streamId + ' ' + String(e?.message ?? e));
    }
  };

  const connect = () => {
    if (stopped) return;
    hooks.onStatus?.('connecting');
    ws = new WS(TUNNEL_URL, { headers: { Authorization: 'Bearer ' + info.token } });
    ws.binaryType = 'arraybuffer';
    let helloSent = false;
    const failTimer = setTimeout(() => { if (!helloSent) { hooks.onStatus?.('hello-timeout'); try { ws.close(); } catch {} } }, HELLO_TIMEOUT_MS);

    const sendHello = () => {
      if (helloSent) return;
      helloSent = true;
      clearTimeout(failTimer);
      try {
        ws.send(JSON.stringify({
          type: 'hello',
          contractVersion: 2,
          deviceId: info.deviceId,
          hostname: info.hostname ?? 'cuko',
          os: info.os ?? process.platform,
          workspaces: [],
          worktreeBase: info.worktreeBase ?? process.cwd(),
          clientVersion: '0.10.0',
          drive: false,
        }));
        log('已发送 hello deviceId=' + String(info.deviceId).slice(0, 24));
      } catch (e: any) {
        log('发送 hello 失败：' + String(e?.message ?? e));
      }
    };

    ws.addEventListener('open', () => sendHello());
    ws.addEventListener('message', (event: any) => {
      if (typeof event.data !== 'string') {
        try {
          const buf = Buffer.from(event.data);
          if (buf.length >= 4) {
            const st = streams.get(buf.readUInt32BE(0));
            if (st) st.chunks.push(buf.subarray(4));
          }
        } catch {}
        return;
      }
      let frame: any;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong' })); } catch {}
        sendHello();
        return;
      }
      if (frame.type === 'open') {
        streams.set(frame.streamId, { kind: frame.kind, path: frame.path, method: frame.method, chunks: [] });
      } else if (frame.type === 'close' && streams.has(frame.streamId)) {
        const st = streams.get(frame.streamId)!;
        streams.delete(frame.streamId);
        const reply = hooks.onInvoke
          ? hooks.onInvoke({ streamId: frame.streamId, kind: st.kind, path: st.path, method: st.method, body: Buffer.concat(st.chunks) })
          : defaultInvokeReply();
        respond(frame.streamId, reply.status, reply.headers, reply.body);
      } else if (frame.type === 'reset') {
        streams.delete(frame.streamId);
      }
      if (frame.type === 'session-config') {
        clearTimeout(readyTimer);
        readyTimer = setTimeout(() => {
          try { ws.send(JSON.stringify({ type: 'ready' })); hooks.onStatus?.('ready'); log('已发送 ready'); } catch {}
        }, READY_DELAY_MS);
      }
    });
    ws.addEventListener('error', () => {});
    ws.addEventListener('close', (event: any) => {
      clearTimeout(failTimer);
      clearTimeout(readyTimer);
      if (stopped) { resolveClosed('stopped'); return; }
      const reason = CLOSE_REASON[event.code] ?? ('code:' + event.code);
      hooks.onStatus?.('closed', reason);
      if (reason === 'refused' || reason === 'update-required' || reason === 'cap') { resolveClosed(reason); return; }
      attempt += 1;
      const base = Math.min(2000 * 2 ** Math.min(attempt - 1, 3), 15000);
      const delay = attempt >= 8 ? 300000 : attempt >= 5 ? 60000 : base;
      log('隧道断开 code=' + event.code + '，' + Math.round(delay / 1000) + 's 后重连');
      hooks.onStatus?.('connecting', 'reconnect');
      setTimeout(connect, delay);
    });
  };

  setTimeout(connect, 1500);

  return {
    closed,
    stop() {
      stopped = true;
      clearTimeout(readyTimer);
      try { ws?.close(); } catch {}
    },
  };
}
