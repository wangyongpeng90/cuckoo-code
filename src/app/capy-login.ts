/**
 * [261202-cedcea] capy 账号的浏览器登录：起一个独立 Chrome，通过 CDP 取 Clerk 的 __client cookie。
 *
 * 为什么取 cookie 而不是页面里的 token：Clerk 的 session token 只有 60 秒寿命，
 * 而 __client 是长期 client token，随时能换出新的 session token。
 * 为什么每次登录都换一个临时 user-data-dir：既不和用户日常 Chrome 抢锁，也不碰他的登录态；
 * 更重要的是配置目录里留着上一轮的登录态，复用同一个 profile 就只能一直拿到同一个账号，加不了第二个。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { upsertAccount, connectAccount, readAccounts, ensureOrgId, isOnboarded } from './capy-account.js';

export const SIGN_IN_URL = 'https://capy.ai/sign-in';
export const DEBUG_PORT = 9333;
const WAIT_MS = 5 * 60 * 1000;
/** 新号在网页里还要建组织，建完才谈得上注册设备：这段时间浏览器不能关。 */
const ORG_WAIT_MS = 3 * 60 * 1000;
const POLL_MS = 2000;

export interface LoginResult {
  ok: boolean;
  userId?: string;
  email?: string | null;
  firstName?: string | null;
  error?: string;
}

/** 接入流程的分步状态，界面照这个逐步显示。 */
export interface LoginFlow {
  step: 'idle' | 'browser' | 'waiting' | 'registering' | 'device' | 'ready' | 'error';
  message: string;
  detail?: string;
  userId?: string;
  alias?: string;
}

let watcher: Promise<void> | null = null;
/** 每次点登录 +1：旧的轮询看到代号变了就自己退出，不会把上一轮的结果写回来。 */
let generation = 0;
/** 我们自己拉起来的那个 Chrome 的主进程，登录结束后负责关掉它。 */
let lastPid: number | null = null;
let lastResult: LoginResult | null = null;
let flow: LoginFlow = { step: 'idle', message: '' };

export function getLoginFlow(): LoginFlow {
  return flow;
}

export function findChrome(): string | null {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export function launchChrome(profileDir: string, port: number): { exe: string; port: number } {
  const exe = findChrome();
  if (exe === null) throw new Error('没有找到 chrome.exe，可用 CHROME_PATH 指定');
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    SIGN_IN_URL,
  ];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', (e: any) => console.warn('[capy-login] 浏览器启动失败：' + String(e?.message ?? e)));
  lastPid = child.pid ?? null;
  child.unref();
  return { exe, port };
}

async function cdpTarget(port: number): Promise<any> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list');
      const list: any = await res.json();
      const page = (list as any[]).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch { /* 调试端口还没起来 */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Chrome 调试端口没就绪（' + port + '）');
}

function openSocket(url: string): any {
  const Ctor = (globalThis as any).WebSocket;
  if (typeof Ctor === 'function') return new Ctor(url);
  throw new Error('当前运行时不支持 WebSocket，无法读取浏览器 cookie');
}

export async function readCookies(port: number): Promise<any[]> {
  const target = await cdpTarget(port);
  const ws = openSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP 连接失败')), { once: true });
  });
  let id = 0;
  const send = (method: string, params: any = {}) => new Promise<any>((resolve) => {
    const myId = ++id;
    const onMessage = (event: any) => {
      let msg: any;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id !== myId) return;
      ws.removeEventListener('message', onMessage);
      resolve(msg.result);
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  await send('Network.enable');
  const result = await send('Storage.getCookies');
  try { ws.close(); } catch { /* 已关闭 */ }
  return result?.cookies ?? [];
}

export function pickClerkCookies(cookies: any[]): { clientToken: string | null; sessionCookie: string | null } {
  const get = (name: string) => cookies.find((c) => c.name === name)?.value ?? null;
  return { clientToken: get('__client'), sessionCookie: get('__session') };
}

/** 目录被还开着的 Chrome 占着时删不动，交给下次登录前的清扫。 */
function dropProfile(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 被占用，忽略 */ }
}

/** 按 pid 关：旧一轮退出时 lastPid 可能已经指向新一轮那只 Chrome 了，不能跟着它关。 */
function closePid(pid: number | null): void {
  if (pid === null) return;
  try { process.kill(pid); } catch { /* 已经退出了 */ }
  if (lastPid === pid) lastPid = null;
}

/** 关掉我们自己拉起来的浏览器；用户自己开的 Chrome 不碰。 */
function closeLaunched(): void {
  closePid(lastPid);
}

/** 关掉浏览器后立刻删常常还是被句柄占着，等几秒再删，不阻塞进程退出。 */
function dropProfileLater(dir: string): void {
  const t = setTimeout(() => dropProfile(dir), 5000);
  if (typeof (t as any).unref === 'function') (t as any).unref();
}

/** 上一次登录残留（进程崩了、删失败）在这里收掉：只动 30 分钟前的。 */
function sweepOldProfiles(): void {
  try {
    const root = os.tmpdir();
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('cuko-capy-login-')) continue;
      const p = path.join(root, name);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > 30 * 60 * 1000) dropProfile(p);
      } catch { /* 正在被别人用，忽略 */ }
    }
  } catch { /* 读不到临时目录就算了 */ }
}

async function watch(accountsDir: string, port: number, profileDir: string, gen: number, pid: number | null): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  flow = { step: 'waiting', message: '等待你在浏览器里完成登录' };
  while (Date.now() < deadline && gen === generation) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let cookies: any[] = [];
    try { cookies = await readCookies(port); } catch (e: any) {
      flow = { step: 'waiting', message: '等待你在浏览器里完成登录', detail: '读取浏览器状态失败：' + String(e?.message ?? e) };
      continue;
    }
    const { clientToken } = pickClerkCookies(cookies);
    if (!clientToken) continue;
    let session: any = null;
    let user: any = null;
    try {
      const res = await fetch('https://clerk.capy.ai/v1/client', {
        headers: { Authorization: 'Bearer ' + clientToken, Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const body: any = await res.json();
      session = body?.response?.sessions?.[0] ?? null;
      user = session?.user ?? body?.response?.user ?? null;
    } catch { continue; }
    if (!session?.id) continue;
    const userId = String(user?.id ?? session.id);
    const email = user?.email_addresses?.[0]?.email_address ?? null;
    const account = {
      userId,
      email,
      firstName: user?.first_name ?? null,
      clientToken,
      sessionId: String(session.id),
      source: 'browser' as const,
      savedAt: new Date().toISOString(),
      device: null,
    };
    upsertAccount(accountsDir, account);
    lastResult = { ok: true, userId, email, firstName: user?.first_name ?? null };
    console.log('[capy-login] 已获取登录态 userId=' + userId);

    // 登录成功不等于能用：capy 前端看 /app/me 的 onboardedAt，为空就把人踢去 /onboarding。
    // 所以这里等的是这个字段出现，而不是等页面跳转——URL 只是它的结果。这期间浏览器必须开着。
    flow = { step: 'registering', message: '登录成功，等待网页完成 onboarding', userId };
    const orgDeadline = Date.now() + ORG_WAIT_MS;
    while (Date.now() < orgDeadline && gen === generation) {
      let done = false;
      try { done = await isOnboarded(account); } catch { done = false; }
      if (done) break;
      flow = { step: 'registering', message: '等待你在网页里完成 onboarding（完了会自己跳到 /new）', userId };
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    if (gen !== generation) return;
    const stored = readAccounts(accountsDir).find((a) => a.userId === userId);
    let orgId: string | null = stored?.orgId ?? null;
    // onboarding 刚完成时组织可能还差一两秒落库，追几次
    for (let i = 0; i < 6 && !orgId; i += 1) {
      try { orgId = await ensureOrgId(accountsDir, account); } catch { orgId = null; }
      if (!orgId) await new Promise((r) => setTimeout(r, 1000));
    }
    if (gen !== generation) return;
    if (!orgId) {
      flow = { step: 'error', message: '账号还没有组织，初始化没完成', detail: '在网页里创建组织后再点一次登录', userId };
      closePid(pid);
      dropProfileLater(profileDir);
      return;
    }
    flow = { step: 'registering', message: '已拿到组织，正在注册虚拟设备', userId };
    const res = await connectAccount(accountsDir, userId, (s) => {
      flow = { ...flow, step: s.step, message: s.message };
    });
    const alias = readAccounts(accountsDir).find((a) => a.userId === userId)?.alias;
    if (res.ok) {
      flow = { step: 'ready', message: '已成功接入 capy', userId, alias };
    } else {
      flow = { step: 'error', message: '接入失败', detail: res.error, userId, alias };
    }
    closePid(pid);
    dropProfileLater(profileDir);
    return;
  }
  closePid(pid);
  dropProfileLater(profileDir);
  if (gen !== generation) return;
  flow = { step: 'error', message: '登录超时', detail: '5 分钟内没有在浏览器里完成登录' };
  lastResult = { ok: false, error: '等待超时，没有在浏览器里完成登录' };
  console.warn('[capy-login] 浏览器登录等待超时');
}

export function startBrowserLogin(accountsDir: string): { ok: boolean; port?: number; error?: string } {
  sweepOldProfiles();
  closeLaunched();
  generation += 1;
  const gen = generation;
  // 端口跟着换：上一轮那个 Chrome 可能还开着并占着调试端口
  const port = DEBUG_PORT + (gen % 40);
  const profileDir = path.join(os.tmpdir(), 'cuko-capy-login-' + Date.now());
  let pid: number | null = null;
  try {
    launchChrome(profileDir, port);
    pid = lastPid;
  } catch (e: any) {
    flow = { step: 'error', message: '打开浏览器失败', detail: String(e?.message ?? e) };
    return { ok: false, error: String(e?.message ?? e) };
  }
  lastResult = null;
  flow = { step: 'browser', message: '已打开浏览器' };
  watcher = watch(accountsDir, port, profileDir, gen, pid).finally(() => {
    if (gen === generation) watcher = null;
  });
  return { ok: true, port };
}

export function getBrowserLoginStatus(): { watching: boolean; result: LoginResult | null; flow: LoginFlow } {
  return { watching: watcher !== null, result: lastResult, flow };
}
