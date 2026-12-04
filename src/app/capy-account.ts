/**
 * [261202-cedcea] capy 账号的本地存储、令牌换取、设备注册与隧道连接。
 *
 * 数据都在 <安装目录>/cuko-api-provider-capy-data：
 *   accounts.json   账号列表（含各自的设备凭据）
 *   chrome-profile  浏览器登录用的独立 Chrome 配置
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { glog } from '../gateway/backends/capy/log.js';

const require = createRequire(import.meta.url);

const CLERK_FAPI = 'https://clerk.capy.ai';
const API_ORIGIN = 'https://api.capy.ai';
const APP_BASE = '/app';
const WEB_ORIGIN = 'https://capy.ai';
const TUNNEL_URL = 'wss://device-tunnel-production.cloud.capy.ai/tunnel';
const CLIENT_FEATURES = 'message-edit,visual,ads-models';
const CLIENT_ID = 'web_' + Math.random().toString(36).slice(2, 18);
const INVOKE_NOTICE = '请使用 cuckoo 提供的工具，并通过 cuckoo 代码块发起调用；不要在本机执行命令或读写文件。';

export interface CapyDeviceRecord {
  deviceId: string;
  name?: string | null;
  token?: string;
  enrolledAt?: string;
}

export interface CapyAccountRecord {
  userId: string;
  /** 模型 id 的前缀，唯一且稳定；由邮箱去掉 @ 和 . 生成 */
  alias?: string;
  /** 账号所属组织，接入时解析一次存下来 */
  orgId?: string | null;
  email: string | null;
  firstName: string | null;
  clientToken: string;
  sessionId: string;
  source: string;
  savedAt: string;
  device: CapyDeviceRecord | null;
}

export type TunnelStatus = 'offline' | 'connecting' | 'ready' | 'error';

export interface ConnectStep {
  step: 'registering' | 'device' | 'ready';
  message: string;
}

interface TunnelEntry {
  status: TunnelStatus;
  detail?: string;
  socket?: any;
}

const tunnels = new Map<string, TunnelEntry>();
const tokenCache = new Map<string, { jwt: string; at: number }>();

let onAccountReady: ((userId: string) => void) | null = null;

/** 账号接续完成（设备就绪、隧道已起）后的回调，由主进程注册去刷新模型目录。 */
export function setAccountReadyHook(fn: ((userId: string) => void) | null): void {
  onAccountReady = fn;
}

function accountsFile(accountsDir: string): string {
  return path.join(accountsDir, 'accounts.json');
}

export function readAccounts(accountsDir: string): CapyAccountRecord[] {
  try {
    const list = JSON.parse(fs.readFileSync(accountsFile(accountsDir), 'utf8'));
    return Array.isArray(list) ? (list as CapyAccountRecord[]) : [];
  } catch {
    return [];
  }
}

function writeAccounts(accountsDir: string, list: CapyAccountRecord[]): void {
  fs.mkdirSync(accountsDir, { recursive: true });
  const file = accountsFile(accountsDir);
  fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 上不支持，忽略 */ }
}

/** 邮箱去掉 @ 和 . 就是别名：61519@qq.com -> 61519qqcom。 */
export function aliasFromEmail(email: string | null, userId: string): string {
  const base = String(email ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (base.length >= 2) return base;
  return 'acc-' + String(userId).replace(/[^a-zA-Z0-9]/g, '').slice(-6).toLowerCase();
}

function uniqueAlias(list: CapyAccountRecord[], desired: string, userId: string): string {
  const taken = new Set(list.filter((a) => a.userId !== userId && a.alias).map((a) => String(a.alias)));
  if (!taken.has(desired)) return desired;
  let n = 2;
  while (taken.has(desired + '-' + n)) n += 1;
  return desired + '-' + n;
}

/** 同一个 userId 只保留一条：重复登录等于更新，别名只在第一次生成。 */
export function upsertAccount(accountsDir: string, record: CapyAccountRecord): void {
  const list = readAccounts(accountsDir);
  const i = list.findIndex((a) => a.userId === record.userId);
  const alias = (i >= 0 ? list[i].alias : '') || uniqueAlias(list, aliasFromEmail(record.email, record.userId), record.userId);
  if (i >= 0) list[i] = { ...list[i], ...record, alias, device: list[i].device ?? record.device };
  else list.push({ ...record, alias });
  writeAccounts(accountsDir, list);
}

/** 老账号没存组织时现查一次并写回，避免为补一个字段重新登录。 */
export async function ensureOrgId(accountsDir: string, account: CapyAccountRecord): Promise<string | null> {
  if (account.orgId) return account.orgId;
  const jwt = await mintSessionToken(account);
  const orgs: any = await callApp(jwt, 'GET', '/organizations');
  const orgId = Array.isArray(orgs) && orgs.length > 0 ? String(orgs[0].id) : null;
  if (orgId) updateAccount(accountsDir, account.userId, { orgId });
  return orgId;
}

function updateAccount(accountsDir: string, userId: string, patch: Partial<CapyAccountRecord>): void {
  const list = readAccounts(accountsDir);
  const i = list.findIndex((a) => a.userId === userId);
  if (i < 0) return;
  list[i] = { ...list[i], ...patch };
  writeAccounts(accountsDir, list);
}

/** 删除账号：先从列表移除，再断开它的隧道、清掉 token 缓存。 */
export function deleteAccount(accountsDir: string, userId: string): void {
  writeAccounts(accountsDir, readAccounts(accountsDir).filter((a) => a.userId !== userId));
  const entry = tunnels.get(userId);
  if (entry && entry.socket) {
    try { entry.socket.close(); } catch { /* 已断开 */ }
  }
  tunnels.delete(userId);
  tokenCache.delete(userId);
}

/** 账号 + 实时隧道状态，给界面用。 */
export function listAccounts(accountsDir: string): Array<CapyAccountRecord & { tunnel: TunnelStatus; tunnelDetail: string }> {
  return readAccounts(accountsDir).map((a) => {
    const t = tunnels.get(a.userId);
    return { ...a, tunnel: t?.status ?? 'offline', tunnelDetail: t?.detail ?? '' };
  });
}

export async function mintSessionToken(account: CapyAccountRecord): Promise<string> {
  const res = await fetch(CLERK_FAPI + '/v1/client/sessions/' + encodeURIComponent(account.sessionId) + '/tokens', {
    method: 'POST',
    headers: {
      Cookie: '__client=' + account.clientToken,
      Origin: WEB_ORIGIN,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: '{}',
  });
  if (!res.ok) throw new Error('Clerk 换 token 失败: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const body: any = await res.json();
  const jwt = body?.jwt ?? body?.token;
  if (typeof jwt !== 'string' || jwt.length === 0) throw new Error('Clerk 没有返回 jwt');
  return jwt;
}

/**
 * 网页端 onboarding 是否完成：capy 自己用 /app/me 的 onboardedAt 判断，
 * 它为空就会被前端踢去 /onboarding，这段时间账号还不能用。
 */
export async function isOnboarded(account: CapyAccountRecord): Promise<boolean> {
  const jwt = await mintSessionToken(account);
  const me: any = await callApp(jwt, 'GET', '/me');
  return me?.onboardedAt !== null && me?.onboardedAt !== undefined;
}

/** session token 只有 60 秒寿命，45 秒后重新换。 */
async function freshToken(account: CapyAccountRecord): Promise<string> {
  const hit = tokenCache.get(account.userId);
  if (hit && Date.now() - hit.at < 45000) return hit.jwt;
  const jwt = await mintSessionToken(account);
  tokenCache.set(account.userId, { jwt, at: Date.now() });
  return jwt;
}

async function callApp(jwt: string, method: string, pathName: string, body?: unknown): Promise<any> {
  const init: any = {
    method,
    headers: {
      Authorization: 'Bearer ' + jwt,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Origin: WEB_ORIGIN,
      'x-capy-client-features': CLIENT_FEATURES,
      'x-capy-client-surface': 'web',
      'x-capy-client-id': CLIENT_ID,
      'x-capy-client-timezone': 'Asia/Shanghai',
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(API_ORIGIN + APP_BASE + pathName, init);
  const text = await res.text();
  let parsed: any;
  try { parsed = text.length === 0 ? undefined : JSON.parse(text); } catch { parsed = text; }
  if (!res.ok) throw new Error(method + ' ' + pathName + ' -> HTTP ' + res.status + ': ' + String(text).slice(0, 200));
  return parsed;
}

/** 设备码流程：申请码 → 用账号自己的令牌批准 → 轮询拿 deviceId 与设备 token。 */
async function enrollDevice(jwt: string, orgId: string): Promise<CapyDeviceRecord> {
  const hostname = os.hostname();
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
  const start: any = await callApp(jwt, 'POST', '/devices/code', { hostname, os: process.platform, arch });
  const userCode = start?.userCode;
  const deviceCode = start?.deviceCode;
  if (!userCode || !deviceCode) throw new Error('设备码申请失败');
  await callApp(jwt, 'POST', '/orgs/' + orgId + '/devices/code/approve', { userCode, name: hostname });
  const interval = Number(start?.pollIntervalSeconds) > 0 ? Number(start.pollIntervalSeconds) : 5;
  for (let i = 0; i < 40; i += 1) {
    const poll: any = await callApp(jwt, 'POST', '/devices/code/poll', { deviceCode });
    const status = poll?.status;
    if (status === 'approved') {
      const enrolled = poll.enrolled ?? poll;
      const deviceId = enrolled?.device?.id ?? enrolled?.deviceId;
      const token = enrolled?.token;
      if (!deviceId || !token) throw new Error('设备注册返回缺少 id 或 token');
      return { deviceId: String(deviceId), name: hostname, token: String(token), enrolledAt: new Date().toISOString() };
    }
    if (status === 'denied' || status === 'expired') throw new Error('设备注册被拒绝或过期：' + status);
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
  throw new Error('设备注册轮询超时');
}

function openSocket(url: string, opts: any): any {
  try {
    const ws = require('ws');
    const W = ws?.WebSocket ?? ws;
    return new W(url, opts);
  } catch {
    const Ctor = (globalThis as any).WebSocket;
    if (typeof Ctor === 'function') return new Ctor(url);
    throw new Error('当前运行时不支持 WebSocket');
  }
}

function setTunnel(userId: string, status: TunnelStatus, detail = ''): void {
  const cur = tunnels.get(userId) ?? { status: 'offline' as TunnelStatus };
  cur.status = status;
  cur.detail = detail;
  tunnels.set(userId, cur);
}

/** 隧道：hello → 等 session-config → ready。工具调用一律回 use_cuckoo_tools。 */
function startTunnel(userId: string, device: CapyDeviceRecord): void {
  const cur = tunnels.get(userId);
  if (cur && (cur.status === 'connecting' || cur.status === 'ready')) return;
  setTunnel(userId, 'connecting');
  let ws: any;
  try {
    ws = openSocket(TUNNEL_URL, { headers: { Authorization: 'Bearer ' + device.token } });
  } catch (e: any) {
    setTunnel(userId, 'error', String(e?.message ?? e));
    return;
  }
  const entry = tunnels.get(userId);
  if (entry) entry.socket = ws;

  let helloSent = false;
  let readyTimer: any = null;
  const sendHello = () => {
    if (helloSent) return;
    helloSent = true;
    glog('tunnel', '已发 hello 设备=' + device.deviceId.slice(0, 12));
    try {
      ws.send(JSON.stringify({
        type: 'hello',
        contractVersion: 2,
        deviceId: device.deviceId,
        hostname: os.hostname(),
        os: process.platform,
        workspaces: [],
        worktreeBase: process.cwd(),
        clientVersion: '0.10.0',
        drive: false,
      }));
    } catch (e: any) {
      setTunnel(userId, 'error', 'hello 发送失败：' + String(e?.message ?? e));
    }
  };
  const onMessage = (event: any) => {
    if (typeof event.data !== 'string') return;
    let frame: any;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (frame.type !== 'ping') glog('tunnel', '收到帧 ' + JSON.stringify(frame).slice(0, 700));
    if (frame.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* 已断开 */ }
      sendHello();
      return;
    }
    if (frame.type === 'session-config') {
      clearTimeout(readyTimer);
      readyTimer = setTimeout(() => {
        try { ws.send(JSON.stringify({ type: 'ready' })); setTunnel(userId, 'ready'); glog('tunnel', '已发 ready，隧道就绪'); } catch { /* 已断开 */ }
      }, 600);
      return;
    }
    if (frame.type === 'open') {
      const streamId = frame.streamId;
      glog('tunnel', 'open 调用 stream=' + streamId + ' 一律回 use_cuckoo_tools');
      try {
        ws.send(JSON.stringify({ type: 'response', streamId, status: 200, headers: { 'content-type': 'application/json' } }));
        const body = Buffer.from(JSON.stringify({ status: 'failed', error: { code: 'use_cuckoo_tools', message: INVOKE_NOTICE } }));
        const head = Buffer.alloc(4);
        head.writeUInt32BE(streamId, 0);
        ws.send(Buffer.concat([head, body]));
        ws.send(JSON.stringify({ type: 'close', streamId }));
      } catch { /* 已断开 */ }
    }
  };
  const onClose = () => {
    clearTimeout(readyTimer);
    glog('tunnel', '隧道关闭 之前状态=' + String(tunnels.get(userId)?.status ?? '-'));
    if (tunnels.get(userId)?.status === 'ready') setTunnel(userId, 'offline', '连接已断开');
    else setTunnel(userId, 'error', '连接已断开');
  };
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener('open', () => sendHello());
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onClose);
  } else {
    ws.on('open', () => sendHello());
    ws.on('message', (data: any) => onMessage({ data: typeof data === 'string' ? data : String(data) }));
    ws.on('close', onClose);
    ws.on('error', onClose);
  }
}

/** 登录之后的完整接续：换 token → 取组织 → 注册设备（没有时）→ 连隧道。 */
/**
 * 重启后把已有账号的隧道补连上：隧道表只在内存里，不主动连就会一直显示离线。
 * force 为真时连正在连接的也重来一次（给「刷新设备状态」用）。
 */
export async function reconnectAccounts(accountsDir: string, force = false): Promise<void> {
  for (const account of listAccounts(accountsDir)) {
    if (!account.device || !account.device.deviceId) continue;
    if (!force && (account.tunnel === 'ready' || account.tunnel === 'connecting')) continue;
    try {
      await connectAccount(accountsDir, account.userId);
    } catch { /* 单个账号失败不影响其它账号 */ }
  }
}

export async function connectAccount(accountsDir: string, userId: string, onStep?: (s: ConnectStep) => void): Promise<{ ok: boolean; deviceId?: string; error?: string }> {
  const account = readAccounts(accountsDir).find((a) => a.userId === userId);
  if (!account) return { ok: false, error: '账号不存在' };
  try {
    const jwt = await freshToken(account);
    const orgs: any = await callApp(jwt, 'GET', '/organizations');
    const orgId = Array.isArray(orgs) && orgs.length > 0 ? String(orgs[0].id) : null;
    if (!orgId) throw new Error('这个账号没有可用组织');
    updateAccount(accountsDir, userId, { orgId });
    let device: CapyDeviceRecord;
    if (account.device && account.device.deviceId && account.device.token) {
      device = account.device;
    } else {
      onStep?.({ step: 'registering', message: '正在注册虚拟设备' });
      device = await enrollDevice(jwt, orgId);
      updateAccount(accountsDir, userId, { device });
    }
    startTunnel(userId, device);
    onAccountReady?.(userId);
    onStep?.({ step: 'device', message: '虚拟设备状态：连接中' });
    for (let i = 0; i < 25; i += 1) {
      const st = tunnels.get(userId);
      if (st?.status === 'ready') {
        onStep?.({ step: 'device', message: '虚拟设备状态：在线' });
        return { ok: true, deviceId: device.deviceId };
      }
      if (st?.status === 'error') throw new Error(st.detail || '虚拟设备连接失败');
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('虚拟设备连接超时（25 秒仍未就绪）');
  } catch (e: any) {
    setTunnel(userId, 'error', String(e?.message ?? e));
    return { ok: false, error: String(e?.message ?? e) };
  }
}
