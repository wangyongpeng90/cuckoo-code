/**
 * [261202-cedcea] Capy 云端 API 的最小客户端。
 *
 * 约定都是实测出来的：基址是 /app（不是 /api/v1）；
 * 只带 Bearer 不够，必须带 x-capy-client-* 系列头，其中 ads-models 才是免费模型的放行开关。
 */

import { glog } from './log.js';

export const API_ORIGIN = 'https://api.capy.ai';

let transport: ((url: string, init: any) => Promise<any>) | null = null;

/** 上层可以把出站请求换成走代理 session 的实现；网关本身不依赖 Electron。 */
export function setHttpTransport(fn: ((url: string, init: any) => Promise<any>) | null): void {
  transport = fn;
}
export const APP_BASE = '/app';
export const WEB_ORIGIN = 'https://capy.ai';
export const CLIENT_FEATURES = ['message-edit', 'visual', 'ads-models'];

const STABLE_CLIENT_ID = 'web_' + Math.random().toString(36).slice(2, 18);

export interface HeaderOptions {
  surface?: string;
  clientId?: string;
  timezone?: string;
  features?: string[];
}

export function buildHeaders(token: string, opts: HeaderOptions = {}): Record<string, string> {
  const surface = opts.surface ?? 'web';
  const clientId = opts.clientId ?? STABLE_CLIENT_ID;
  const timezone = opts.timezone ?? 'Asia/Shanghai';
  const features = opts.features ?? CLIENT_FEATURES;
  return {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Origin: WEB_ORIGIN,
    'x-capy-client-features': features.join(','),
    'x-capy-client-surface': surface,
    'x-capy-client-id': clientId,
    'x-capy-client-timezone': timezone,
  };
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function ulid(now: number = Date.now()): string {
  let t = now;
  let time = '';
  for (let i = 0; i < 10; i += 1) { time = ALPHABET[t % 32] + time; t = Math.floor(t / 32); }
  let random = '';
  for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(16))) random += ALPHABET[byte % 32];
  return time + random;
}

export interface CapyClientDeps {
  token: () => Promise<string>;
  orgId: string;
  origin?: string;
  headers?: HeaderOptions;
}

export class CapyClient {
  private readonly getToken: () => Promise<string>;
  private readonly orgId: string;
  private readonly origin: string;
  private readonly headerOptions: HeaderOptions;

  constructor(deps: CapyClientDeps) {
    this.getToken = deps.token;
    this.orgId = deps.orgId;
    this.origin = deps.origin ?? API_ORIGIN;
    this.headerOptions = deps.headers ?? {};
  }

  async request(method: string, path: string, body?: unknown): Promise<any> {
    const t0 = Date.now();
    glog('http', '-> ' + method + ' ' + path);
    const token = await this.getToken();
    const init: any = { method, headers: buildHeaders(token, this.headerOptions), signal: AbortSignal.timeout(30000) };
    if (body !== undefined) init.body = JSON.stringify(body);
    const doFetch = transport ?? fetch;
    const res = await doFetch(this.origin + APP_BASE + path, init);
    const text = await res.text();
    glog('http', '<- ' + res.status + ' ' + method + ' ' + path + ' ' + (Date.now() - t0) + 'ms ' + text.length + 'B');
    if (!res.ok) {
      glog('http', '失败正文 ' + text.slice(0, 400));
      const err: any = new Error(method + ' ' + path + ' -> HTTP ' + res.status + ': ' + text.slice(0, 300));
      err.status = res.status;
      err.body = text;
      throw err;
    }
    return text.length === 0 ? undefined : JSON.parse(text);
  }

  listModels(): Promise<any> { return this.request('GET', '/models'); }
  listDevices(): Promise<any> { return this.request('GET', '/orgs/' + this.orgId + '/devices'); }
  listOrganizations(): Promise<any> { return this.request('GET', '/organizations'); }

  createJam(opts: { message: string; modelId: string; deviceId: string; jamId?: string; requestId?: string }): Promise<any> {
    const jamId = opts.jamId ?? 'jam_' + ulid();
    const requestId = opts.requestId ?? ulid();
    return this.request('POST', '/orgs/' + this.orgId + '/jams', {
      jamId,
      requestId,
      message: opts.message,
      model: { modelId: opts.modelId },
      mentions: [],
      files: [],
      device: { deviceId: opts.deviceId, workspace: { kind: 'worktree' } },
    });
  }

  sendMessage(jamId: string, text: string, opts: { modelId?: string; reasoningMode?: string } = {}): Promise<any> {
    const body: any = { text };
    if (opts.modelId) body.model = { modelId: opts.modelId, ...(opts.reasoningMode ? { reasoningMode: opts.reasoningMode } : {}) };
    return this.request('POST', '/orgs/' + this.orgId + '/jams/' + jamId + '/message', body);
  }
}
