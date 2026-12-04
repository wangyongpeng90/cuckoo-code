/**
 * [261202-cedcea] croli 免费模型设置面板（多账号）：设备状态、账号列表、加号登录、删账号。
 *
 * 登录走 OAuth 授权码 + loopback 回调：点一下在浏览器里打开 croli 授权页，
 * 授权完成后本地回调直接把令牌存下来，每登录一次就多一个账号。
 */
import React, { useEffect, useRef, useState } from 'react';

interface CroliAccountRow {
  id: string;
  alias: string;
  email: string;
  expiresAt: number | null;
  cskReady: boolean;
  error: string | null;
}

interface CroliStatus {
  deviceId: string | null;
  accounts: CroliAccountRow[];
  error: string | null;
}

export interface CroliSettingsPanelProps {
  onDone?: () => void;
}

const box = 'border-border/60 rounded-lg border';
const smallBtn = 'border-border text-foreground hover:bg-muted h-8 rounded-md border bg-transparent px-3 text-xs transition-colors disabled:opacity-50';

function fmtTime(sec: number | null): string {
  if (!sec) return '—';
  try { return new Date(sec * 1000).toLocaleString(); } catch { return '—'; }
}

export const CroliSettingsPanel: React.FC<CroliSettingsPanelProps> = ({ onDone }) => {
  const [status, setStatus] = useState<CroliStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const poll = useRef<any>(null);

  const load = async () => {
    try {
      const s = await (window as any).cukoAPI.croliStatus();
      setStatus(s || null);
    } catch { /* 主进程还没准备好 */ }
  };

  const refreshModels = async () => {
    try { await (window as any).cukoAPI.croliRefresh(); } catch { /* ignore */ }
  };

  useEffect(() => { void load(); }, []);
  useEffect(() => () => { if (poll.current) clearInterval(poll.current); }, []);

  const startLogin = async () => {
    setErr('');
    setBusy(true);
    setMsg('正在打开浏览器…');
    try {
      const r = await (window as any).cukoAPI.croliLoginStart();
      if (!r || !r.ok) {
        setErr((r && r.error) || '打不开浏览器');
        setBusy(false);
        return;
      }
      if (poll.current) clearInterval(poll.current);
      poll.current = setInterval(async () => {
        try {
          const s = await (window as any).cukoAPI.croliLoginStatus();
          if (!s) return;
          setMsg(s.message || '');
          if (s.step === 'ready') {
            clearInterval(poll.current);
            poll.current = null;
            setBusy(false);
            await load();
            await refreshModels();
          } else if (s.step === 'error') {
            clearInterval(poll.current);
            poll.current = null;
            setBusy(false);
            setErr(s.detail || s.message || '登录失败');
          }
        } catch { /* 继续轮询 */ }
      }, 1500);
    } catch (e: any) {
      setErr(String(e && e.message ? e.message : e));
      setBusy(false);
    }
  };

  const removeAccount = async (row: CroliAccountRow) => {
    try {
      await (window as any).cukoAPI.croliAccountDelete(row.id);
      await load();
      await refreshModels();
    } catch (e: any) {
      setErr(String(e && e.message ? e.message : e));
    }
  };

  const accounts = status ? status.accounts : [];

  return (
    <div data-ck="croli-settings" className="flex flex-col gap-3">
      <section className={box}>
        <div className="border-b px-3 py-2 text-xs font-medium text-foreground">设备签名</div>
        <div className="p-3 text-xs">
          {status && status.deviceId ? (
            <span className="text-emerald-500">可用</span>
          ) : (
            <span className="text-muted-foreground">缺失（需要本机装过并登录过 croli 客户端）</span>
          )}
          {status && status.error ? <div className="text-destructive mt-1 text-[11px]">{status.error}</div> : null}
        </div>
      </section>

      <section className={box}>
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-xs font-medium text-foreground">账号（{accounts.length}）</span>
          <button type="button" onClick={() => void startLogin()} disabled={busy} className={smallBtn}>{busy ? '等待授权…' : '登录 croli'}</button>
        </div>
        {accounts.length === 0 ? (
          <div className="text-muted-foreground p-3 text-[11px]">还没有账号。点右上的「登录 croli」，在浏览器里授权一次就会加进来。</div>
        ) : (
          <div className="divide-border/60 flex flex-col divide-y">
            {accounts.map((row) => (
              <div key={row.id} className="flex items-start justify-between gap-2 p-3">
                <div className="min-w-0">
                  <div className="truncate text-xs text-foreground">{row.alias}</div>
                  <div className="text-muted-foreground truncate text-[11px]">{row.email || '—'}</div>
                  <div className="text-muted-foreground text-[11px]">
                    {row.cskReady ? '密钥就绪' : '密钥未就绪'} · 到期 {fmtTime(row.expiresAt)}
                  </div>
                  {row.error ? <div className="text-destructive mt-0.5 text-[11px]">{row.error}</div> : null}
                </div>
                <button type="button" onClick={() => void removeAccount(row)} className={smallBtn}>删除</button>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="flex items-center gap-2">
        <button type="button" onClick={() => { void load(); }} className={smallBtn}>刷新状态</button>
        <button type="button" onClick={() => { void refreshModels(); }} className={smallBtn}>刷新模型</button>
        {onDone ? <button type="button" onClick={onDone} className={smallBtn}>完成</button> : null}
      </div>

      {msg ? <div className="text-muted-foreground text-[11px]">{msg}</div> : null}
      {err ? <div className="text-destructive text-[11px]">{err}</div> : null}
    </div>
  );
};
