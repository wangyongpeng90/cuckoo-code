/**
 * [261202-cedcea] capy 免费模型的设置页：网络出口检测、代理、多账号列表、接入流程。
 */
import React, { useEffect, useRef, useState } from 'react';

interface CapyAccount {
  userId: string;
  alias?: string;
  email: string | null;
  firstName: string | null;
  tunnel: 'offline' | 'connecting' | 'ready' | 'error';
  tunnelDetail: string;
  device: { deviceId: string; name?: string | null; enrolledAt?: string } | null;
}

interface LoginFlow {
  step: string;
  message: string;
  detail?: string;
  userId?: string;
  alias?: string;
}

export interface CapySettingsPanelProps {
  onStartFreeChat?: (providerId: string, modelId: string) => void;
  /** 确认开新对话后，让上层把「获取免费模型」框和模型下拉一起关掉 */
  onDone?: () => void;
}

const FREE_PROVIDER_ID = 'cuckoo-free-api-model-cuko-api';
const STEP_LABELS = ['已打开浏览器', '等待你登录', '登录成功，正在注册虚拟设备', '虚拟设备状态'];
const stepIndex = (step: string) => (step === 'browser' ? 0 : step === 'waiting' ? 1 : step === 'registering' ? 2 : step === 'device' ? 3 : step === 'ready' ? 4 : -1);

const accountLabel = (a: CapyAccount) => a.email || a.firstName || a.userId;
const deviceLabel = (a: CapyAccount) => (a.device && a.device.deviceId ? a.device.deviceId : '未注册设备');
const tunnelColor = (t: string) => (t === 'ready' ? 'text-emerald-500' : t === 'connecting' ? 'text-amber-500' : t === 'error' ? 'text-destructive' : 'text-muted-foreground');
const tunnelLabel = (t: string) => (t === 'ready' ? '设备在线' : t === 'connecting' ? '连接中...' : t === 'error' ? '连接失败' : '设备离线');

const Section = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <section className="border-border/60 rounded-lg border">
    <div className="border-b px-3 py-2 text-xs font-medium text-foreground">{title}</div>
    <div className="p-3">{children}</div>
  </section>
);

const smallBtn = 'border-border text-foreground hover:bg-muted h-8 rounded-md border bg-transparent px-3 text-xs transition-colors';

export const CapySettingsPanel: React.FC<CapySettingsPanelProps> = ({ onStartFreeChat, onDone }) => {
  const [accounts, setAccounts] = useState<CapyAccount[]>([]);
  const [proxy, setProxy] = useState('');
  const [egressText, setEgressText] = useState('尚未检测');
  const [egressBusy, setEgressBusy] = useState(false);
  const [proxyBusy, setProxyBusy] = useState(false);
  const [proxyMsg, setProxyMsg] = useState('');
  const [flowOpen, setFlowOpen] = useState(false);
  const [flow, setFlow] = useState<LoginFlow | null>(null);
  const [defaultModel, setDefaultModel] = useState<{ providerId: string; modelId: string; label: string } | null>(null);
  const [modelError, setModelError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [refreshPending, setRefreshPending] = useState<string | null>(null);
  const polling = useRef<any>(null);

  const loadAccounts = async () => {
    try {
      const list = await (window as any).cukoAPI.capyAccounts();
      setAccounts(Array.isArray(list) ? list : []);
    } catch {
      setAccounts([]);
    }
  };

  const removeAccount = async (userId: string) => {
    try { await (window as any).cukoAPI.capyAccountDelete(userId); } catch { /* 主进程已删或不存在 */ }
    setPendingDelete(null);
    void loadAccounts();
  };

  /** 让主进程强制重连这个账号的隧道；真正连上要几百毫秒，靠 2 秒轮询把状态刷出来。 */
  const refreshDevice = async () => {
    setRefreshPending('busy');
    try { await (window as any).cukoAPI.capyAccountRefresh(); } catch { /* 主进程没响应 */ }
    await loadAccounts();
    setRefreshPending(null);
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const v = await (window as any).cukoAPI.capyProxyGet();
        if (alive && v && typeof v.proxy === 'string') setProxy(v.proxy);
      } catch { /* 主进程还没准备好 */ }
    })();
    return () => { alive = false; };
  }, []);

  /** 出口检测：走的是同一套代理 session，所以结果就是建 jam 时用的真实出口。 */
  const runEgressCheck = async () => {
    setEgressBusy(true);
    setEgressText('检测中...');
    try {
      const r = await (window as any).cukoAPI.capyEgressCheck();
      if (!r || !r.ok) setEgressText('检测失败：' + ((r && r.error) || '连不上 cloudflare.com'));
      else setEgressText(String(r.ip || '?') + ' · ' + String(r.countryName || r.country || '未知国家') + (r.supported ? '（支持免费模型）' : '（不支持免费模型）'));
    } catch (e: any) {
      setEgressText('检测失败：' + String(e?.message ?? e));
    } finally {
      setEgressBusy(false);
    }
  };

  const saveProxy = async () => {
    setProxyBusy(true);
    setProxyMsg('');
    try {
      const r = await (window as any).cukoAPI.capyProxySet(proxy.trim());
      if (!r || !r.ok) setProxyMsg('保存失败：' + ((r && r.error) || '未知错误'));
      else { setProxyMsg('已生效'); void runEgressCheck(); }
    } catch (e: any) {
      setProxyMsg('保存失败：' + String(e?.message ?? e));
    } finally {
      setProxyBusy(false);
    }
  };

  const useSystemProxy = async () => {
    try {
      const v = await (window as any).cukoAPI.capyProxyGet();
      if (v && v.system) { setProxy(String(v.system)); setProxyMsg('已填入系统代理，点保存生效'); }
      else setProxyMsg('没读到系统代理（可能没开，或不是 Windows）');
    } catch { /* 主进程没响应 */ }
  };

  useEffect(() => {
    void loadAccounts();
    const timer = setInterval(() => { void loadAccounts(); }, 2000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => () => { if (polling.current) clearInterval(polling.current); }, []);

  /** 默认模型：优先 deepseek，取不到退到第一条。模型目录是账号就绪后异步刷新的，所以重试几次。 */
  const resolveDefaultModel = async () => {
    for (let i = 0; i < 6; i += 1) {
      try {
        const list = await (window as any).cukoAPI.listProviders();
        const provider = (list || []).find((p: any) => p.id === FREE_PROVIDER_ID);
        const models = (provider && provider.models) || [];
        const picked = models.find((m: any) => String(m.id).toLowerCase().indexOf('deepseek') >= 0) || models[0];
        if (picked) return { providerId: provider.id, modelId: picked.id, label: picked.name || picked.id };
      } catch { /* 主进程还没准备好 */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  };

  const startLogin = async () => {
    setFlowOpen(true);
    setFlow({ step: 'browser', message: '已打开浏览器' });
    setDefaultModel(null);
    setModelError('');
    try {
      const res = await (window as any).cukoAPI.capyLoginStart();
      if (!res || !res.ok) {
        setFlow({ step: 'error', message: '打开浏览器失败', detail: (res && res.error) || '未知错误' });
        return;
      }
    } catch (e: any) {
      setFlow({ step: 'error', message: '打开浏览器失败', detail: String(e?.message ?? e) });
      return;
    }
    if (polling.current) clearInterval(polling.current);
    polling.current = setInterval(async () => {
      try {
        const s = await (window as any).cukoAPI.capyLoginStatus();
        const f = s && s.flow;
        if (!f) return;
        setFlow(f);
        if (f.step === 'ready') {
          if (polling.current) { clearInterval(polling.current); polling.current = null; }
          const m = await resolveDefaultModel();
          if (m) setDefaultModel(m);
          else setModelError('没有拿到可用模型：先去设置里用「获取免费模型」拉一次列表');
        } else if (f.step === 'error') {
          if (polling.current) { clearInterval(polling.current); polling.current = null; }
        }
      } catch { /* 主进程还没回 */ }
    }, 1000);
  };

  const closeFlow = () => {
    if (polling.current) { clearInterval(polling.current); polling.current = null; }
    setFlowOpen(false);
  };

  const confirmStart = () => {
    if (!defaultModel || !onStartFreeChat) return;
    onStartFreeChat(defaultModel.providerId, defaultModel.modelId);
    closeFlow();
    if (onDone) onDone();
  };

  const idx = stepIndex(flow ? flow.step : 'idle');

  return (
    <div data-ck="capy-settings" className="mt-4 flex flex-col gap-3">
      <Section title="网络出口检测">
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void runEgressCheck()} disabled={egressBusy} className={smallBtn}>{egressBusy ? '检测中...' : '开始检测'}</button>
          <span className="text-muted-foreground text-xs">{egressText}</span>
        </div>
        <div className="text-muted-foreground mt-2 text-[11px]">capy 免费模型只在美国、加拿大、英国、澳大利亚、新西兰、爱尔兰可用。</div>
      </Section>

      <Section title="网络代理">
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={proxy}
            onChange={(e) => setProxy(e.target.value)}
            placeholder="http://127.0.0.1:7890，留空表示直连"
            className="border-border bg-background h-8 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none"
          />
          <button type="button" onClick={() => void saveProxy()} disabled={proxyBusy} className={smallBtn}>{proxyBusy ? '保存中...' : '保存'}</button>
          <button type="button" onClick={() => void useSystemProxy()} className={smallBtn}>用系统代理</button>
        </div>
        {proxyMsg ? <div className="text-muted-foreground mt-2 text-[11px]">{proxyMsg}</div> : null}
        <div className="text-muted-foreground mt-2 text-[11px]">支持 http:// 与 socks5://，只作用于 capy 的接口。改完点「开始检测」确认出口国家。</div>
      </Section>

      <Section title="账号">
        {accounts.length === 0 ? (
          <div className="text-muted-foreground py-6 text-center text-xs">还没有账号，点下面的按钮登录</div>
        ) : (
          <div className="flex flex-col gap-2">
            {accounts.map((a) => (
              <div key={a.userId} data-ck="capy-account-row" className="border-border/60 rounded-lg border p-3">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="text-foreground min-w-0 truncate font-medium">
                    {accountLabel(a)}
                    {a.alias ? <span className="text-muted-foreground ml-2 font-normal">{a.alias}</span> : null}
                  </span>
                  <span className="text-muted-foreground min-w-0 truncate">{deviceLabel(a)}</span>
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <span className="text-emerald-500 text-[11px]">已登录</span>
                  <span className={tunnelColor(a.tunnel) + ' text-[11px]'} title={a.tunnelDetail || undefined}>{tunnelLabel(a.tunnel)}</span>
                  <span className="flex-1" />

                  <button type="button" onClick={() => void refreshDevice()} disabled={refreshPending === 'busy'} className="border-border text-foreground hover:bg-muted h-7 rounded-md border bg-transparent px-2 text-[11px] transition-colors disabled:opacity-50">{refreshPending === 'busy' ? '连接中...' : '刷新设备状态'}</button>
                  <button
                    type="button"
                    onClick={() => { if (pendingDelete === a.userId) void removeAccount(a.userId); else setPendingDelete(a.userId); }}
                    className={'h-7 rounded-md border bg-transparent px-2 text-[11px] transition-colors ' + (pendingDelete === a.userId ? 'border-destructive text-destructive hover:bg-destructive/10' : 'border-border text-muted-foreground hover:bg-muted')}
                  >
                    {pendingDelete === a.userId ? '确认删除' : '删除'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        <button
          type="button"
          onClick={startLogin}
          className="border-border text-foreground hover:bg-muted mt-3 h-8 w-full rounded-md border border-dashed bg-transparent px-3 text-xs transition-colors"
        >
          登录/注册Capy账号吧
        </button>
      </Section>

      {flowOpen ? (
        <div className="text-foreground fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4">
          <div role="dialog" aria-modal="true" data-ck="capy-login-flow" className="bg-background max-h-[80vh] w-full max-w-md overflow-y-auto rounded-xl border p-5 shadow-xl">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-sm font-medium">接入 Capy</h2>
              <button type="button" onClick={closeFlow} aria-label="关闭" className="text-muted-foreground hover:text-foreground -mt-1 -mr-1 rounded-md px-1.5 text-base leading-none">×</button>
            </div>

            <ol className="mt-4 flex flex-col gap-2">
              {STEP_LABELS.map((label, i) => {
                const done = idx === 4 || idx > i;
                const active = idx === i;
                const text = i === 3 && flow && flow.step === 'device' ? flow.message : label;
                return (
                  <li key={label} className="flex items-center gap-2 text-xs">
                    <span className={done ? 'text-emerald-500' : active ? 'text-amber-500' : 'text-muted-foreground'}>{done ? '✓' : active ? '●' : '○'}</span>
                    <span className={done || active ? 'text-foreground' : 'text-muted-foreground'}>{text}</span>
                  </li>
                );
              })}
            </ol>

            {flow && flow.step === 'error' ? (
              <div className="border-destructive/40 bg-destructive/5 mt-4 rounded-lg border p-3">
                <div className="text-destructive text-xs font-medium">{flow.message}</div>
                {flow.detail ? <pre className="text-muted-foreground mt-2 max-h-40 overflow-auto text-[11px] whitespace-pre-wrap break-all">{flow.detail}</pre> : null}
                <div className="text-muted-foreground mt-2 text-[11px]">把这段截图发我就能定位。</div>
              </div>
            ) : null}

            {flow && flow.step === 'ready' ? (
              <div className="mt-4">
                <div className="text-foreground text-xs">已成功接入 capy，是否使用默认模型进行对话？</div>
                {defaultModel ? <div className="text-muted-foreground mt-1 text-[11px]">{defaultModel.label}{flow.alias ? ' · ' + flow.alias : ''}</div> : null}
                {modelError ? <div className="text-destructive mt-1 text-[11px]">{modelError}</div> : null}
                <div className="mt-3 flex justify-end gap-2">
                  <button type="button" onClick={closeFlow} className="border-border text-foreground hover:bg-muted h-8 rounded-md border bg-transparent px-3 text-xs transition-colors">取消</button>
                  <button type="button" disabled={!defaultModel} onClick={confirmStart} className="bg-primary text-primary-foreground hover:bg-primary/90 h-8 rounded-md px-3 text-xs transition-colors disabled:opacity-50">确定</button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
};
