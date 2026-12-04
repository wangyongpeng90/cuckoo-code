/**
 * [261202-cedcea] Capy 的出站代理与出口检测。
 *
 * 免费模型锁区（美国、加拿大、英国、澳大利亚、新西兰、爱尔兰），建 jam 的请求
 * 必须从这些国家发出。用独立的 Electron session 承载，只影响 Capy 的 API 调用，
 * 不动界面自身的网络；检测出口也走同一个 session，看到的就是真实出口。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { net, session } from 'electron';

const PARTITION = 'capy-egress';
const PROXY_FILE = 'proxy.json';

export const SUPPORTED_COUNTRIES = ['US', 'CA', 'GB', 'AU', 'NZ', 'IE'];
export const COUNTRY_NAMES: Record<string, string> = {
  US: '美国', CA: '加拿大', GB: '英国', AU: '澳大利亚', NZ: '新西兰', IE: '爱尔兰',
};

export function capyEgressSession(): Electron.Session {
  return session.fromPartition(PARTITION);
}

function proxyFile(dir: string): string {
  return path.join(dir, PROXY_FILE);
}

export function loadProxy(dir: string): string {
  try {
    const raw = JSON.parse(fs.readFileSync(proxyFile(dir), 'utf8'));
    return raw && typeof raw.proxy === 'string' ? raw.proxy : '';
  } catch {
    return '';
  }
}

/** 空串表示直连。回环地址要绕过，否则网关自己查 jam 状态会绕进代理。 */
export async function applyProxy(dir: string, value: string): Promise<void> {
  const proxy = String(value ?? '').trim();
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(proxyFile(dir), JSON.stringify({ proxy }, null, 2), 'utf8');
  } catch { /* 写盘失败也要让本进程的代理生效 */ }
  const ses = capyEgressSession();
  if (!proxy) {
    await ses.setProxy({ mode: 'direct' });
    return;
  }
  await ses.setProxy({ proxyRules: proxy, proxyBypassRules: '<local>' });
}

export async function egressFetch(url: string, init: any = {}): Promise<any> {
  return net.fetch(url, { ...init, session: capyEgressSession() });
}

/** 读 Windows 系统代理：可能是 127.0.0.1:7897，也可能是 http=h:p;https=h:p。 */
export function readSystemProxy(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = /REG_SZ\s+(\S+)/.exec(out);
    if (!m) return null;
    const raw = m[1].trim();
    const part = /https?=([^;]+)/.exec(raw)?.[1] ?? raw.split(';')[0];
    const hostPort = part.replace(/^[a-z]+=/, '').trim();
    if (hostPort.length === 0) return null;
    return hostPort.includes('://') ? hostPort : 'http://' + hostPort;
  } catch {
    return null;
  }
}

export interface EgressInfo {
  ok: boolean;
  ip: string | null;
  country: string | null;
  countryName: string | null;
  supported: boolean;
  proxy: string;
  error: string | null;
}

export async function checkEgress(proxy: string): Promise<EgressInfo> {
  const out: EgressInfo = { ok: false, ip: null, country: null, countryName: null, supported: false, proxy, error: null };
  try {
    const res = await egressFetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    out.ip = /ip=([0-9a-f.:]+)/i.exec(text)?.[1] ?? null;
    const code = /loc=(\w+)/i.exec(text)?.[1] ?? null;
    out.country = code ? code.toUpperCase() : null;
    out.ok = true;
  } catch (e: any) {
    out.error = String(e?.message ?? e).slice(0, 200);
  }
  if (out.country) {
    out.countryName = COUNTRY_NAMES[out.country] ?? out.country;
    out.supported = SUPPORTED_COUNTRIES.indexOf(out.country) >= 0;
  }
  return out;
}
