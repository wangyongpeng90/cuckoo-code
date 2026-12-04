/**
 * [261202-cedcea] Capy 后端的运行时：配置、令牌、客户端、设备隧道。
 *
 * P2 复用旧 cuko-provider-capy 的数据目录：它已经有 orgId、deviceId 和登录态，
 * 这样搬迁期间可以直接拿新旧两边跑同一个 prompt 做对照。
 */
import fs from 'node:fs';
import path from 'node:path';
import { mintSessionToken, type StoredCredential } from './auth.js';
import { CapyClient } from './client.js';
import { legacyPaths, readJson } from './legacy.js';
import { readDevice, startTunnel, type DeviceInfo, type TunnelHandle } from './device.js';

export interface CapyModelConfig {
  id: string;
  name: string;
  enabled?: boolean;
  effort?: string;
}

export interface CapyRuntimeConfig {
  dataDir: string;
  orgId: string | null;
  deviceId: string | null;
  models: CapyModelConfig[];
  turnTimeoutMs: number;
}

export function loadRuntimeConfig(): CapyRuntimeConfig | null {
  const paths = legacyPaths();
  if (!paths) return null;
  const cfg = readJson<any>(paths.configFile) ?? {};
  const device = readDevice(paths.deviceFile) as any;
  const pick = (a: unknown, b: unknown): string | null => {
    if (typeof a === 'string' && a.length > 0) return a;
    if (typeof b === 'string' && b.length > 0) return b;
    return null;
  };
  return {
    dataDir: paths.dataDir,
    orgId: pick(cfg.orgId, device?.orgId),
    deviceId: pick(cfg.deviceId, device?.deviceId),
    models: Array.isArray(cfg.models) ? cfg.models : [],
    turnTimeoutMs: Number(cfg.turnTimeoutMs) > 0 ? Number(cfg.turnTimeoutMs) : 600000,
  };
}

export function loadCredential(): StoredCredential | null {
  const paths = legacyPaths();
  if (!paths) return null;
  return readJson<StoredCredential>(paths.credentialFile);
}

let tokenCache: { jwt: string; at: number } | null = null;
const TOKEN_TTL_MS = 5 * 60 * 1000;

export async function currentToken(): Promise<string> {
  if (tokenCache && Date.now() - tokenCache.at < TOKEN_TTL_MS) return tokenCache.jwt;
  const cred = loadCredential();
  if (!cred) throw new Error('没有找到 Capy 登录凭据（缺 credential.json）');
  const jwt = await mintSessionToken(cred);
  tokenCache = { jwt, at: Date.now() };
  return jwt;
}

export function makeClient(orgId: string, token: () => Promise<string> = currentToken): CapyClient {
  return new CapyClient({ token, orgId });
}

let tunnel: TunnelHandle | null = null;
let tunnelStatus = 'offline';

/** 等隧道建连：ensureTunnel 之后调用，最多等 timeoutMs。 */
export function waitForTunnel(timeoutMs: number): Promise<boolean> {
  if (tunnelStatus === 'ready') return Promise.resolve(true);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (tunnelStatus === 'ready') { clearInterval(timer); resolve(true); return; }
      if (Date.now() - startedAt >= timeoutMs) { clearInterval(timer); resolve(false); }
    }, 200);
  });
}

export function getTunnelStatus(): string {
  return tunnelStatus;
}

/** 设备隧道按需启动：没有设备凭据就保持 offline，让请求快速失败而不是白等。 */
export function ensureTunnel(cfg: CapyRuntimeConfig): void {
  if (tunnel !== null) return;
  const paths = legacyPaths();
  if (!paths) return;
  const info = readDevice(paths.deviceFile) as DeviceInfo | null;
  if (!info || !info.deviceId || !info.token) return;
  tunnel = startTunnel({ ...info, worktreeBase: path.join(paths.dataDir, 'worktrees') }, {
    onStatus: (status) => { tunnelStatus = status; },
    onLog: (message) => { console.log('[capy-device] ' + message); },
  });
}

/** 会话映射：Cuko 的 providerSessionId 就是 Capy 的 jamId。 */
const sessions = new Map<string, { providerSessionId: string; model: string }>();

export function getSession(cuckSessionId: string) {
  return sessions.get(cuckSessionId) ?? null;
}

export function setSession(cuckSessionId: string, value: { providerSessionId: string; model: string }): void {
  sessions.set(cuckSessionId, value);
}

/** 幂等表：同一个 requestId 只放行一次。 */
const seen = new Set<string>();
export function seenRequest(id: string): boolean { return seen.has(id); }
export function markRequest(id: string): void { seen.add(id); }
export function forgetRequest(id: string): void { seen.delete(id); }

/** 同一会话的并发锁：上一条还没跑完就不接新的。 */
export const locks = new Set<string>();

export function describeCredentials(): { hasCredential: boolean; hasDevice: boolean } {
  const paths = legacyPaths();
  if (!paths) return { hasCredential: false, hasDevice: false };
  return {
    hasCredential: fs.existsSync(paths.credentialFile),
    hasDevice: fs.existsSync(paths.deviceFile),
  };
}
