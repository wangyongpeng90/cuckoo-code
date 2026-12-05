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

// [261202-k7m2qd] 官网邀请注册链接：奖励规则见官网，这里只负责把用户送过去
const SIGNUP_URL = 'https://www.croli.net/?code=DLKSJGP9Z8';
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
  const [copied, setCopied] = useState(false);
  // [261202-k7m2qd] 每账号一份积分概要；loading 单独一份避免整个面板闪
  const [credits, setCredits] = useState<Record<string, any>>({});
  const [creditsLoading, setCreditsLoading] = useState<Record<string, boolean>>({});
  // [261202-k7m2qd] 每个账号一份签到状态（ops/home 里 daily-checkin 那一条）
  const [checkin, setCheckin] = useState<Record<string, any>>({});
  const [checkinBusy, setCheckinBusy] = useState<Record<string, boolean>>({});
  // [261202-k7m2qd] 补领客户端登录奖励：点一下 POST /bootstrap，已领过的返回 already
  const [claimBusy, setClaimBusy] = useState<Record<string, boolean>>({});
  const poll = useRef<any>(null);
  // 已拉过积分的账号（避免 status 每次刷新都重拉所有账号）
  const creditsLoaded = useRef<Set<string>>(new Set());
  const checkinLoaded = useRef<Set<string>>(new Set());

  const load = async () => {
    try {
      const s = await (window as any).cukoAPI.croliStatus();
      setStatus(s || null);
    } catch { /* 主进程还没准备好 */ }
  };

  const refreshModels = async () => {
    try { await (window as any).cukoAPI.croliRefresh(); } catch { /* ignore */ }
  };

  // [261202-k7m2qd] 拉单个账号的积分概要；force=false 时拉过就跳过
  const loadCredits = async (id: string, force = false) => {
    if (!force && creditsLoaded.current.has(id)) return;
    setCreditsLoading((prev) => ({ ...prev, [id]: true }));
    try {
      const c = await (window as any).cukoAPI.croliCredits(id);
      setCredits((prev) => ({ ...prev, [id]: c }));
      creditsLoaded.current.add(id);
    } catch (e: any) {
      setCredits((prev) => ({ ...prev, [id]: { ok: false, error: String(e?.message ?? e) } }));
    } finally {
      setCreditsLoading((prev) => ({ ...prev, [id]: false }));
    }
  };

  // [261202-k7m2qd] 拉单个账号的签到状态；force=false 时拉过就跳过
  const loadCheckin = async (id: string, force = false) => {
    if (!force && checkinLoaded.current.has(id)) return;
    try {
      const r = await (window as any).cukoAPI.croliOpsHome(id);
      setCheckin((prev) => ({ ...prev, [id]: r }));
      checkinLoaded.current.add(id);
    } catch (e: any) {
      setCheckin((prev) => ({ ...prev, [id]: { ok: false, error: String(e?.message ?? e) } }));
    }
  };

  // [261202-k7m2qd] 手动签到；成功后刷新积分和签到状态
  const handleCheckin = async (id: string) => {
    setCheckinBusy((prev) => ({ ...prev, [id]: true }));
    try {
      const r = await (window as any).cukoAPI.croliCheckin(id);
      if (!r || !r.ok) setErr(String(r?.error ?? '签到失败'));
      await loadCheckin(id, true);
      await loadCredits(id, true);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setCheckinBusy((prev) => ({ ...prev, [id]: false }));
    }
  };

  // [261202-k7m2qd] 补领客户端登录奖励：POST /bootstrap，成功后刷新积分
  const handleClaimClientLogin = async (id: string) => {
    setClaimBusy((prev) => ({ ...prev, [id]: true }));
    try {
      const r = await (window as any).cukoAPI.croliClaimClientLogin(id);
      if (!r || !r.ok) {
        setErr(String(r?.error ?? '补领失败'));
      } else if (r.already) {
        setMsg('该账号已领取过客户端登录奖励');
      } else {
        setMsg('已补领客户端登录奖励 +' + (r.credits || 500));
      }
      await loadCredits(id, true);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setClaimBusy((prev) => ({ ...prev, [id]: false }));
    }
  };

  // [261202-k7m2qd] 复制邀请注册链接：和 system-prompt-dialog 同一套做法
  const copySignupUrl = async () => {
    try {
      await navigator.clipboard.writeText(SIGNUP_URL);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setErr('复制失败，请手动选中链接复制');
    }
  };

  useEffect(() => { void load(); }, []);
  // [261202-k7m2qd] 账号头像变更时补拉积分：靠 idsKey 稳定依赖，避免 status 每次新建对象触发
  const idsKey = (status?.accounts || []).map((a) => a.id).join(',');
  useEffect(() => {
    if (!idsKey) return;
    for (const id of idsKey.split(',')) {
      void loadCredits(id);
      void loadCheckin(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);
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
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void copySignupUrl()}
              className="text-muted-foreground hover:text-foreground text-[11px] transition-colors"
            >{copied ? '已复制' : '复制链接'}</button>
            <a
              href={SIGNUP_URL}
              onClick={(e) => {
                // 主窗口 setWindowOpenHandler 一律 deny，必须显式走系统浏览器
                e.preventDefault();
                void (window as any).shellAPI?.openExternal?.(SIGNUP_URL);
              }}
              className="text-primary text-[11px] hover:underline"
            >注册新账号（额外获得 1000 积分）</a>
            <button type="button" onClick={() => void startLogin()} disabled={busy} className={smallBtn}>{busy ? '等待授权…' : '登录 croli'}</button>
          </div>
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
                  {(() => {
                    const c = credits[row.id];
                    const loading = creditsLoading[row.id];
                    if (!c && !loading) return null;
                    if (loading && !c) {
                      return <div className="text-muted-foreground mt-0.5 text-[11px]">正在读取积分…</div>;
                    }
                    if (!c.ok) {
                      return (
                        <div className="text-muted-foreground mt-0.5 flex items-center gap-2 text-[11px]">
                          <span>积分读取失败：{String(c.error || '未知')}</span>
                          <button type="button" onClick={() => void loadCredits(row.id, true)} className="text-primary hover:underline">重试</button>
                        </div>
                      );
                    }
                    const trial = c.trial;
                    const trialText = trial && trial.active
                      ? '今日 ' + trial.remainingCredits.toLocaleString() + ' / ' + trial.dailyLimitCredits.toLocaleString() +
                        (trial.remainingResets > 0 ? ' · 剩余 ' + trial.remainingResets + ' 次重置' : '')
                      : '';
                    const resetText = trial && trial.active && trial.nextResetAt
                      ? (() => { try { return new Date(trial.nextResetAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 重置'; } catch { return ''; } })()
                      : '';
                    const clb = c.clientLoginBonus;
                    const clbDate = clb && clb.createdAt
                      ? (() => { try { return new Date(clb.createdAt).toLocaleDateString('zh-CN'); } catch { return ''; } })()
                      : '';
                    return (
                      <>
                        <div className="text-foreground mt-0.5 flex items-center gap-2 text-[11px]">
                          <span>
                            总积分 {Number(c.balance).toLocaleString()}
                            {trialText ? ' · ' + trialText : ''}
                            {resetText ? ' · ' + resetText : ''}
                          </span>
                          <button
                            type="button"
                            onClick={() => void loadCredits(row.id, true)}
                            disabled={!!loading}
                            className="text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
                          >{loading ? '刷新中…' : '刷新'}</button>
                        </div>
                        {clb ? (
                          <div className="text-muted-foreground mt-0.5 text-[11px]">
                            已领取客户端登录奖励 +{Number(clb.credits).toLocaleString()}{clbDate ? '（' + clbDate + '）' : ''}
                          </div>
                        ) : (
                          <div className="text-foreground mt-0.5 flex items-center gap-2 text-[11px]">
                            <span>客户端登录奖励（+500）尚未领取</span>
                            <button
                              type="button"
                              onClick={() => void handleClaimClientLogin(row.id)}
                              disabled={!!claimBusy[row.id]}
                              className="text-primary hover:underline disabled:opacity-50"
                            >{claimBusy[row.id] ? '补领中…' : '补领 +500'}</button>
                          </div>
                        )}
                      </>
                    );
                  })()}
                  {(() => {
                    const r = checkin[row.id];
                    if (!r || !r.ok || !r.checkin) return null;
                    const t = r.checkin;
                    const streakText = t.streak && t.streak.current > 0 ? ' · 连续 ' + t.streak.current + ' 天' : '';
                    const nextBonusText = t.streak && !t.claimed && t.streak.nextBonusAt
                      ? ' · 第 ' + t.streak.nextBonusAt + ' 天额外 +' + t.streak.nextBonusCredits
                      : '';
                    if (t.claimed) {
                      return (
                        <div className="text-muted-foreground mt-0.5 text-[11px]">
                          今日已签到{streakText}（+{t.credits} 积分）
                        </div>
                      );
                    }
                    const busy = !!checkinBusy[row.id];
                    return (
                      <div className="text-foreground mt-0.5 flex items-center gap-2 text-[11px]">
                        <span>今日未签到{streakText}{nextBonusText}</span>
                        <button
                          type="button"
                          onClick={() => void handleCheckin(row.id)}
                          disabled={busy}
                          className="text-primary hover:underline disabled:opacity-50"
                        >{busy ? '签到中…' : '签到 +' + t.credits}</button>
                      </div>
                    );
                  })()}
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
