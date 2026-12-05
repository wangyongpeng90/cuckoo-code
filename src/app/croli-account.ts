/**
 * [261202-cedcea] croli 免费模型：多账号凭据、csk 换取、请求签名。
 *
 * 与 capy 那边同一套约定：一个账号一组「别名/模型 id」，网关按第一个斜杠切别名；
 * 设备私钥是机器级的，账号共用。
 *
 * 三样东西缺一不可：账号的 Clerk access_token（本文件 croli-accounts.json 存）、
 * 设备私钥（凭据管理器 secret:free-device-key.croli，ECDSA P-256）、网关 Key csk_（每个账号各换各的）。
 *
 * 网关是 OpenAI 兼容的，但每个请求都要带四个签名头（六行签名串，第六行是 csk 自身哈希）
 * 外加 Authorization: Bearer <csk>——签名只防篡改，认证靠这个头。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const LF = String.fromCharCode(10);
const RELAY_BASE = 'https://api.croli.net';
const ISSUER = 'https://clerk.croli.net';
const CLIENT_ID = 'znV4SkcUsY1AektQ';
const CRED_TARGET = 'secret:free-device-key.croli';
// [261202-k7m2qd] 积分/额度接口：和 /messages 不同，它认 Clerk access_token 而不是 csk，也不要求设备签名
const CREDITS_BASE = 'https://ds.croli.net/credits';
const CSK_TTL_MS = 600000;

export interface CroliAccount {
  id: string;
  email: string;
  alias: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  addedAt: string;
}

export interface CroliTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

export interface CroliCsk {
  sk: string;
  baseUrl: string;
  at: number;
}

let dataDir = '';
export function setCroliDataDir(dir: string): void {
  dataDir = dir;
}

function accountsFile(dir: string): string {
  return path.join(dir, 'croli-accounts.json');
}

/** Clerk 的 access_token 是 JWT，sub/email 直接从载荷取，取不到再去问 userinfo。 */
export function decodeJwt(token: string): any {
  const parts = String(token).split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** 邮箱去掉 @ 和 . 就是别名：61519@qq.com -> 61519qqcom。 */
export function croliAliasFromEmail(email: string, id: string): string {
  const base = String(email ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (base.length >= 2) return base;
  return 'acc-' + String(id).replace(/[^a-zA-Z0-9]/g, '').slice(-6).toLowerCase();
}

function uniqueAlias(list: CroliAccount[], desired: string, id: string): string {
  const taken = new Set(list.filter((a) => a.id !== id && a.alias).map((a) => String(a.alias)));
  if (!taken.has(desired)) return desired;
  let n = 2;
  while (taken.has(desired + '-' + n)) n += 1;
  return desired + '-' + n;
}

function readAccountsRaw(dir: string): CroliAccount[] {
  try {
    const raw = JSON.parse(fs.readFileSync(accountsFile(dir), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((a: any) => a && typeof a.id === 'string' && typeof a.accessToken === 'string' && a.accessToken.length > 20);
  } catch {
    return [];
  }
}

function writeAccounts(dir: string, list: CroliAccount[]): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = accountsFile(dir);
  fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 上不支持，忽略 */ }
}

/** 单账号时代的 croli-auth.json 并进来，老账号升级后不用重新登录。 */
function migrateLegacy(dir: string): void {
  if (readAccountsRaw(dir).length > 0) return;
  let raw: any;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, 'croli-auth.json'), 'utf8')); } catch { return; }
  if (!raw || typeof raw.accessToken !== 'string' || raw.accessToken.length < 20) return;
  const claims = decodeJwt(raw.accessToken) ?? {};
  const id = String(claims.sub ?? 'legacy');
  const email = String(claims.email ?? '');
  writeAccounts(dir, [{
    id,
    email,
    alias: croliAliasFromEmail(email, id),
    accessToken: raw.accessToken,
    refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : null,
    expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : null,
    addedAt: new Date().toISOString(),
  }]);
}

export function listCroliAccounts(dir = dataDir): CroliAccount[] {
  if (!dir) return [];
  migrateLegacy(dir);
  return readAccountsRaw(dir);
}

/** 同一个 id 只保留一条：重复登录等于更新令牌，别名只在第一次生成。 */
export function upsertCroliAccount(dir: string, tokens: CroliTokens, profile: { id: string; email: string }): CroliAccount {
  // 迁移进来的 legacy 记录没有真实 sub，真账号登录后顶掉它，避免同一个号出现两条
  const list = listCroliAccounts(dir).filter((a) => a.id !== 'legacy' || profile.id === 'legacy');
  const i = list.findIndex((a) => a.id === profile.id);
  // 迁移时取不到邮箱只能给 acc-xxx 兜底别名；后来登录拿到了邮箱就换成邮箱别名
  const prev = i >= 0 ? list[i].alias : '';
  const keepPrev = prev && !(prev.startsWith('acc-') && profile.email);
  const alias = keepPrev ? prev : uniqueAlias(list, croliAliasFromEmail(profile.email, profile.id), profile.id);
  const record: CroliAccount = {
    id: profile.id,
    email: profile.email,
    alias,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? (i >= 0 ? list[i].refreshToken : null),
    expiresAt: tokens.expiresAt,
    addedAt: i >= 0 ? list[i].addedAt : new Date().toISOString(),
  };
  if (i >= 0) list[i] = record;
  else list.push(record);
  writeAccounts(dir, list);
  return record;
}

function patchAccount(dir: string, id: string, patch: Partial<CroliAccount>): void {
  const list = listCroliAccounts(dir);
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return;
  list[i] = { ...list[i], ...patch };
  writeAccounts(dir, list);
}

export function removeCroliAccount(dir: string, id: string): void {
  const list = listCroliAccounts(dir).filter((a) => a.id !== id);
  writeAccounts(dir, list);
  cskCache.delete(id);
}

function readDeviceKeyRaw(): string | null {
  if (process.platform !== 'win32') return null;
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class Cred {',
    '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);',
    '  [DllImport("advapi32.dll")]',
    '  public static extern void CredFree(IntPtr buffer);',
    '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]',
    '  public struct CREDENTIAL {',
    '    public uint Flags; public uint Type; public string TargetName; public string Comment;',
    '    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
    '    public uint CredentialBlobSize; public IntPtr CredentialBlob;',
    '    public uint Persist; public uint AttributeCount; public IntPtr Attributes;',
    '    public string TargetAlias; public string UserName;',
    '  }',
    '}',
    '"@',
    '$p = [IntPtr]::Zero',
    'if (-not [Cred]::CredRead(' + "'" + CRED_TARGET + "'" + ', 1, 0, [ref]$p)) { Write-Output ' + "'ERR'" + '; exit 1 }',
    '$c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][Cred+CREDENTIAL])',
    '$bytes = New-Object byte[] $c.CredentialBlobSize',
    '[System.Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $c.CredentialBlobSize)',
    '[Cred]::CredFree($p)',
    '[System.Text.Encoding]::Unicode.GetString($bytes)',
  ].join(LF);
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
    return out && out !== 'ERR' ? out : null;
  } catch {
    return null;
  }
}

let deviceKeyCache: { key: crypto.KeyObject; deviceId: string } | null = null;

export function loadDeviceKey(): { key: crypto.KeyObject; deviceId: string } | null {
  if (deviceKeyCache) return deviceKeyCache;
  const raw = readDeviceKeyRaw();
  if (!raw) return null;
  try {
    const key = crypto.createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
    const jwk = crypto.createPublicKey(key).export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(String(jwk.x), 'base64url'), Buffer.from(String(jwk.y), 'base64url')]);
    const deviceId = crypto.createHash('sha256').update(point).digest('hex');
    deviceKeyCache = { key, deviceId };
    return deviceKeyCache;
  } catch {
    return null;
  }
}

async function postForm(url: string, form: Record<string, string>): Promise<any> {
  const body = new URLSearchParams(form).toString();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* 保留原文 */ }
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + String(json?.error ?? text).slice(0, 200));
  return json;
}

export function toTokenSet(json: any): CroliTokens {
  const access = json?.access_token;
  if (typeof access !== 'string' || access.length < 20) throw new Error('令牌响应缺 access_token');
  const ttl = Number(json?.expires_in) > 0 ? Number(json.expires_in) : 3600;
  return {
    accessToken: access,
    refreshToken: typeof json?.refresh_token === 'string' ? json.refresh_token : null,
    expiresAt: Math.floor(Date.now() / 1000) + ttl,
  };
}

/** 快过期就先用 refresh_token 续一次，续不动报明确错误，不去猜。 */
async function freshAccount(dir: string, account: CroliAccount): Promise<CroliAccount> {
  const now = Math.floor(Date.now() / 1000);
  if (!account.expiresAt || account.expiresAt > now + 60) return account;
  if (!account.refreshToken) throw new Error('登录态已过期，请重新登录：' + account.alias);
  const json = await postForm(ISSUER + '/oauth/token', {
    grant_type: 'refresh_token',
    client_id: CLIENT_ID,
    refresh_token: account.refreshToken,
  });
  const next = toTokenSet(json);
  const patch: Partial<CroliAccount> = {
    accessToken: next.accessToken,
    refreshToken: next.refreshToken ?? account.refreshToken,
    expiresAt: next.expiresAt,
  };
  patchAccount(dir, account.id, patch);
  return { ...account, ...patch };
}

const cskCache = new Map<string, CroliCsk>();

export async function getAccountCsk(account: CroliAccount, force = false, dir = dataDir): Promise<CroliCsk> {
  const hit = cskCache.get(account.id);
  if (!force && hit && Date.now() - hit.at < CSK_TTL_MS) return hit;
  const fresh = await freshAccount(dir, account);
  const res = await fetch(RELAY_BASE + '/relay/api/deepseek/sk', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + fresh.accessToken, Accept: 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error('croli 登录态已失效（HTTP ' + res.status + '）：' + account.alias);
    throw new Error('换 csk 失败：HTTP ' + res.status + ' ' + text.slice(0, 160));
  }
  let json: any;
  try { json = JSON.parse(text); } catch { throw new Error('换 csk 返回不是 JSON'); }
  if (!json || typeof json.sk !== 'string' || typeof json.baseUrl !== 'string') throw new Error('换 csk 返回缺字段');
  const rawBase: string = json.baseUrl;
  const csk: CroliCsk = { sk: json.sk, baseUrl: rawBase.endsWith('/') ? rawBase.slice(0, -1) : rawBase, at: Date.now() };
  cskCache.set(account.id, csk);
  return csk;
}

export function invalidateCsk(id: string): void {
  cskCache.delete(id);
}

export function signHeaders(method: string, pathname: string, body: Buffer, csk: CroliCsk): Record<string, string> {
  const dev = loadDeviceKey();
  if (!dev) throw new Error('读不到 croli 设备密钥（凭据管理器里没有 secret:free-device-key.croli）');
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const skHash = crypto.createHash('sha256').update(csk.sk, 'utf8').digest('hex');
  const payload = [method.toUpperCase(), pathname, ts, nonce, bodyHash, skHash].join(LF);
  const signature = crypto.sign('sha256', Buffer.from(payload, 'utf8'), { key: dev.key, dsaEncoding: 'der' }).toString('base64url');
  return {
    'x-croli-device-id': dev.deviceId,
    'x-croli-timestamp': ts,
    'x-croli-nonce': nonce,
    'x-croli-signature': signature,
  };
}

export interface CroliAccountStatus {
  id: string;
  alias: string;
  email: string;
  expiresAt: number | null;
  cskReady: boolean;
  error: string | null;
}

export interface CroliStatus {
  deviceId: string | null;
  accounts: CroliAccountStatus[];
  error: string | null;
}

export async function croliStatus(): Promise<CroliStatus> {
  const dev = loadDeviceKey();
  const out: CroliStatus = { deviceId: dev ? dev.deviceId : null, accounts: [], error: null };
  if (!dev) out.error = '读不到 croli 设备密钥（凭据管理器里没有 secret:free-device-key.croli）';
  for (const account of listCroliAccounts()) {
    const row: CroliAccountStatus = {
      id: account.id,
      alias: account.alias,
      email: account.email,
      expiresAt: account.expiresAt,
      cskReady: false,
      error: null,
    };
    if (dev) {
      try {
        await getAccountCsk(account);
        row.cskReady = true;
      } catch (e: any) {
        row.error = String(e?.message ?? e);
      }
    }
    out.accounts.push(row);
  }
  return out;
}

/** [261202-k7m2qd] croli 积分概要：总积分 + 今日试用额度。
 *  上游 GET https://ds.croli.net/credits/v1/account/balance，认 Clerk access_token（不是 csk、不需要设备签名）。
 *  token 快过期时复用 freshAccount 先续期，续期结果会写回账号文件（与发消息路径一致）。
 */
export interface CroliCreditsTrial {
  active: boolean;
  dailyLimitCredits: number;
  usedCredits: number;
  remainingCredits: number;
  remainingResets: number;
  nextResetAt: string | null;
}

export interface CroliCredits {
  ok: boolean;
  error?: string;
  accountId?: string;
  alias?: string;
  balance?: number;
  trial?: CroliCreditsTrial | null;
}

export async function fetchCroliCredits(accountId?: string, dir = dataDir): Promise<CroliCredits> {
  const accounts = listCroliAccounts(dir);
  if (accounts.length === 0) return { ok: false, error: '还没有 croli 账号' };
  const account = (accountId && accounts.find((a) => a.id === accountId)) || accounts[0];
  try {
    const fresh = await freshAccount(dir, account);
    const res = await fetch(CREDITS_BASE + '/v1/account/balance', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + fresh.accessToken, Accept: 'application/json' },
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, accountId: account.id, alias: account.alias, error: 'HTTP ' + res.status + ' ' + text.slice(0, 160) };
    }
    let json: any = null;
    try { json = JSON.parse(text); } catch { return { ok: false, accountId: account.id, alias: account.alias, error: 'credits 返回不是 JSON' }; }
    if (!json || typeof json.balance !== 'number') {
      return { ok: false, accountId: account.id, alias: account.alias, error: 'credits 返回缺 balance' };
    }
    const t = json.trial;
    const trial: CroliCreditsTrial | null = t && typeof t === 'object' ? {
      active: t.active === true,
      dailyLimitCredits: Number(t.dailyLimitCredits) || 0,
      usedCredits: Number(t.usedCredits) || 0,
      remainingCredits: Number(t.remainingCredits) || 0,
      remainingResets: Number(t.remainingResets) || 0,
      nextResetAt: typeof t.nextResetAt === 'string' ? t.nextResetAt : null,
    } : null;
    return { ok: true, accountId: account.id, alias: account.alias, balance: json.balance, trial };
  } catch (e: any) {
    return { ok: false, accountId: account.id, alias: account.alias, error: String(e?.message ?? e) };
  }
}
