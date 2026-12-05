/**
 * [261202-cedcea] croli 登录：OAuth 授权码 + PKCE + loopback 回调。
 *
 * 客户端自己的实现就是这么做的（原生侧监听 127.0.0.1:<port>/callback），
 * 好处是不需要抓 cookie、也不依赖客户端进程，refresh_token 还能自己续期。
 * 每登录一次就往 croli-accounts.json 里加一个账号，同一个 id 视为更新。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { shell } from 'electron';
import { decodeJwt, listCroliAccounts, toTokenSet, upsertCroliAccount } from './croli-account.js';

const ISSUER = 'https://clerk.croli.net';
const CLIENT_ID = 'znV4SkcUsY1AektQ';
const SCOPE = 'profile email offline_access';
const TIMEOUT_MS = 5 * 60 * 1000;

export interface CroliLoginState {
  step: 'idle' | 'waiting' | 'ready' | 'error';
  message: string;
  detail?: string;
}

let state: CroliLoginState = { step: 'idle', message: '未登录' };
let server: http.Server | null = null;
let timer: any = null;

export function getLoginState(): CroliLoginState {
  return state;
}

function stopServer(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  if (server) { try { server.close(); } catch {} server = null; }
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

function page(title: string, body: string): string {
  return '<!doctype html><meta charset="utf-8"><title>' + title + '</title>' +
    '<body style="font-family:system-ui;padding:40px;max-width:520px;margin:0 auto">' +
    '<h2 style="font-size:16px">' + title + '</h2><p style="color:#666;font-size:13px">' + body + '</p></body>';
}

/** 从 JWT 载荷取 sub/email，取不到再问 userinfo；都取不到就给个兜底 id。 */
async function resolveProfile(accessToken: string): Promise<{ id: string; email: string }> {
  const claims = decodeJwt(accessToken) ?? {};
  let id = String(claims.sub ?? '');
  let email = String(claims.email ?? '');
  if (!id || !email) {
    try {
      const r = await fetch(ISSUER + '/oauth/userinfo', { headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' } });
      if (r.ok) {
        const j: any = await r.json();
        id = id || String(j?.sub ?? '');
        email = email || String(j?.email ?? '');
      }
    } catch { /* 拿不到就用兜底 */ }
  }
  if (!id) id = 'acc-' + crypto.randomBytes(4).toString('hex');
  return { id, email };
}

export async function startCroliLogin(dir: string): Promise<{ ok: boolean; url?: string; error?: string }> {
  stopServer();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (r: { ok: boolean; url?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      if (error || !code) {
        state = { step: 'error', message: '登录被取消或失败', detail: String(error ?? '没有 code') };
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page('登录失败', '可以关闭这个页面，回到 Cuko 重试。'));
        stopServer();
        return;
      }
      try {
        const redirect = 'http://127.0.0.1:' + String((server?.address() as any)?.port ?? 0) + '/callback';
        const json = await postForm(ISSUER + '/oauth/token', {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirect,
          client_id: CLIENT_ID,
          code_verifier: verifier,
        });
        const tokens = toTokenSet(json);
        const profile = await resolveProfile(tokens.accessToken);
        const account = upsertCroliAccount(dir, tokens, profile);
        state = { step: 'ready', message: '已登录：' + account.alias };
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page('登录成功', '可以关闭这个页面，回到 Cuko 继续。'));
        stopServer();
      } catch (e: any) {
        state = { step: 'error', message: '换取令牌失败', detail: String(e?.message ?? e) };
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page('换取令牌失败', '把 Cuko 里的错误详情截图发我。'));
        stopServer();
      }
    });

    server.on('error', (e: any) => {
      state = { step: 'error', message: '本地回调监听失败', detail: String(e?.message ?? e) };
      finish({ ok: false, error: String(e?.message ?? e) });
      stopServer();
    });

    server.listen(0, '127.0.0.1', async () => {
      const port = (server?.address() as any)?.port;
      if (!port) {
        state = { step: 'error', message: '本地回调端口分配失败' };
        finish({ ok: false, error: '端口分配失败' });
        stopServer();
        return;
      }
      const redirect = 'http://127.0.0.1:' + String(port) + '/callback';
      const authUrl = new URL(ISSUER + '/oauth/authorize');
      authUrl.searchParams.set('client_id', CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', redirect);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', SCOPE);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      // [261202-k7m2qd] 已有账号时强制重新认证：系统浏览器若残留旧账号的 Clerk 登录态，
      // 授权页会跳过登录表单直接复用旧账号，永远加不了第二个。首次登录（0 账号）不加。
      if (listCroliAccounts(dir).length > 0) authUrl.searchParams.set('prompt', 'login');
      state = { step: 'waiting', message: '等待你在浏览器里登录' };
      try {
        await shell.openExternal(authUrl.toString());
      } catch (e: any) {
        state = { step: 'error', message: '打不开浏览器', detail: String(e?.message ?? e) };
        finish({ ok: false, error: String(e?.message ?? e) });
        stopServer();
        return;
      }
      finish({ ok: true, url: authUrl.toString() });
      timer = setTimeout(() => {
        if (state.step === 'waiting') state = { step: 'error', message: '登录超时（5 分钟）' };
        stopServer();
      }, TIMEOUT_MS);
    });
  });
}
