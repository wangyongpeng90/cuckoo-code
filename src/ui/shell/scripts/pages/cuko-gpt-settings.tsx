/**
 * [261226-cuko-gpt-embedded] 设置 → ChatGPT 本地服务
 *
 * 内置 ChatGPT Cuko API Provider 的管理页（替代 cuko-api-gpt 原来的网页管理台）：
 *  - 服务状态 / 开关 / 启停 / 端口
 *  - 账号（= 模型）：添加并启动独立 Chrome、登录 chatgpt.com、健康检查、改名、删除
 *  - 配置方案（Chrome 路径 / 等待区间 / 超时等）：新建、编辑 JSON、保存、删除
 *  - 账号会自动同步成 Cuko 的 Provider「ChatGPT 网页版（内置）」，无需手动填地址
 *
 * 入口：settings-react.tsx 的 NAV（Cuko 窗口与主窗口的设置页都有）
 */
import { createElement, useEffect, useRef, useState } from 'react';
import { ckConfirm, ckPrompt } from '../shared.js';

/** 统一拿 API：Cuko 窗口用 window.cukoGptAPI；主窗口走 shellAPI 的 cukoGpt* 方法 */
function gptApi(): any {
  const w = window as any;
  if (w.cukoGptAPI) return w.cukoGptAPI;
  const s = w.shellAPI || {};
  if (typeof s.cukoGptGetStatus !== 'function') return null;
  return {
    getStatus: s.cukoGptGetStatus,
    setEnabled: s.cukoGptSetEnabled,
    start: s.cukoGptStart,
    stop: s.cukoGptStop,
    restart: s.cukoGptRestart,
    setPort: s.cukoGptSetPort,
    setHeadless: s.cukoGptSetHeadless,
    listAccounts: s.cukoGptListAccounts,
    addAccount: s.cukoGptAddAccount,
    updateAccount: s.cukoGptUpdateAccount,
    deleteAccount: s.cukoGptDeleteAccount,
    openAccount: s.cukoGptOpenAccount,
    checkAccount: s.cukoGptCheckAccount,
    listProfiles: s.cukoGptListProfiles,
    createProfile: s.cukoGptCreateProfile,
    updateProfile: s.cukoGptUpdateProfile,
    deleteProfile: s.cukoGptDeleteProfile,
    syncProvider: s.cukoGptSyncProvider,
    openAdmin: s.cukoGptOpenAdmin,
    openDataDir: s.cukoGptOpenDataDir,
  };
}

const linkBtn = {
  background: 'none', border: 'none', color: 'var(--ck-text-2)', fontSize: '12px', cursor: 'pointer', padding: 0,
};
const cardStyle = {
  display: 'flex', flexDirection: 'column' as const, gap: 12,
  padding: '16px 20px', background: 'var(--ck-bg-2)', border: '1px solid var(--ck-border)',
  borderRadius: '12px', marginBottom: '16px',
};
const titleStyle = { fontSize: '14px', fontWeight: 600, color: 'var(--ck-text)' };
const muted = { fontSize: '12px', color: 'var(--ck-text-2)', lineHeight: 1.7 };
const thStyle = { textAlign: 'left' as const, padding: '6px 8px', fontSize: '12px', color: 'var(--ck-text-2)', fontWeight: 400, borderBottom: '1px solid var(--ck-border)' };
const tdStyle = { padding: '6px 8px', fontSize: '12.5px', color: 'var(--ck-text)', borderBottom: '1px solid var(--ck-border)', verticalAlign: 'middle' as const };

function allProfiles(pf: any): any[] {
  return [pf && pf.default, ...((pf && pf.profiles) || [])].filter(Boolean);
}

export function CukoGptSettings() {
  const api = gptApi();
  const [status, setStatus] = useState<any>(null);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [profiles, setProfiles] = useState<any>({ default: null, profiles: [], labels: {} });
  const [health, setHealth] = useState<Record<string, any>>({});
  const [tip, setTip] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newProfile, setNewProfile] = useState('default');
  const [portText, setPortText] = useState('');
  const [pfSel, setPfSel] = useState('default');
  const [pfText, setPfText] = useState('');
  const mounted = useRef(true);

  const showTip = (msg: string) => { setTip(msg); setTimeout(() => { if (mounted.current) setTip(''); }, 2500); };

  const loadStatus = async () => {
    if (!api) return;
    try {
      const s = await api.getStatus();
      if (!mounted.current) return;
      if (s && s.ok !== false) {
        setStatus(s);
        setPortText((prev) => prev || String(s.port || ''));
      }
    } catch (e: any) { if (mounted.current) setErr('读取服务状态失败: ' + (e?.message || e)); }
  };
  const loadAccounts = async () => {
    if (!api) return;
    try {
      const r = await api.listAccounts();
      if (mounted.current && r && r.ok) setAccounts(r.accounts || []);
    } catch (_) { /* ignore */ }
  };
  const loadProfiles = async () => {
    if (!api) return;
    try {
      const r = await api.listProfiles();
      if (!mounted.current || !r || !r.ok) return;
      setProfiles({ default: r.default, profiles: r.profiles || [], labels: r.labels || {} });
    } catch (_) { /* ignore */ }
  };
  const refreshAll = async () => {
    await loadStatus();
    await Promise.all([loadAccounts(), loadProfiles()]);
  };

  useEffect(() => {
    mounted.current = true;
    refreshAll();
    // 轮询只在页面可见时进行，且上一次没跑完就跳过，避免隐藏窗口时白白探测端口
    let polling = false;
    const timer = setInterval(() => {
      if (polling || document.visibilityState === 'hidden') return;
      polling = true;
      Promise.all([loadStatus(), loadAccounts()]).finally(() => { polling = false; });
    }, 5000);
    const onVisibility = () => { if (document.visibilityState === 'visible') refreshAll(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // 当前选中的配置方案 → 回填 JSON 编辑框
  useEffect(() => {
    const p = allProfiles(profiles).find((x: any) => x.id === pfSel) || profiles.default;
    if (p) setPfText(JSON.stringify(p.values, null, 2));
  }, [pfSel, profiles]);

  if (!api) {
    return createElement('div', { style: { maxWidth: '720px' } },
      createElement('div', { style: muted }, '当前环境不支持内置 ChatGPT 服务（preload 未暴露 cukoGptAPI）。'));
  }

  const run = async (name: string, fn: () => Promise<any>, okTip?: string) => {
    setBusy(name); setErr('');
    try {
      const r = await fn();
      if (r && r.ok === false) { setErr(r.error || '操作失败'); return r; }
      if (okTip) showTip(okTip);
      await refreshAll();
      return r;
    } catch (e: any) {
      setErr((e && e.message) || String(e));
      return null;
    } finally {
      if (mounted.current) setBusy('');
    }
  };

  const running = !!(status && status.running);
  const enabled = !!(status && status.enabled);
  const baseUrl = (status && status.baseUrl) || '';
  const headless = status ? status.headless !== false : true;

  // ===== 服务状态卡 =====
  const statusCard = createElement('div', { style: cardStyle },
    createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' as const } },
      createElement('div', { style: titleStyle }, '内置 ChatGPT 服务'),
      createElement('span', {
        style: {
          fontSize: '12px', padding: '2px 8px', borderRadius: '999px',
          background: running ? 'rgba(16,163,127,.14)' : 'var(--ck-bg-3)',
          color: running ? '#10a37f' : 'var(--ck-text-2)',
        },
      }, running ? '运行中' : (enabled ? '已停止' : '已关闭')),
      running ? createElement('code', { style: { fontSize: '12px', color: 'var(--ck-text)' } }, baseUrl) : null,
      createElement('div', { style: { flex: 1 } }),
      createElement('button', {
        className: 'ck-btn ck-btn-ghost',
        style: { flex: '0 0 auto', width: 'auto', height: '28px', padding: '0 12px', fontSize: '12px' },
        disabled: busy !== '',
        onClick: () => run('toggle', () => api.setEnabled(!enabled), enabled ? '已关闭内置服务' : '已启用并启动内置服务'),
      }, enabled ? '关闭内置服务' : '启用内置服务'),
    ),
    createElement('div', { style: muted },
      '把 ChatGPT 网页版接成 Cuko API（Stateful Provider）：每个账号是一个模型，用独立 Chrome 登录 chatgpt.com，',
      '上下文由 ChatGPT 会话自己维护，不消耗 API Token。应用启动时自动运行，关闭后内置模型不可用（配置保留）。'),
    status && status.error ? createElement('div', { style: { color: 'var(--ck-danger)', fontSize: '12px', whiteSpace: 'pre-line' as const } }, status.error) : null,
    createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' as const } },
      createElement('button', {
        className: 'ck-btn ck-btn-ghost',
        style: { flex: '0 0 auto', width: 'auto', height: '28px', padding: '0 12px', fontSize: '12px' },
        disabled: busy !== '' || !enabled,
        onClick: () => run('restart', () => api.restart(), '服务已重启'),
      }, busy === 'restart' ? '重启中…' : '重启服务'),
      createElement('span', { style: { ...muted, marginLeft: '8px' } }, '端口'),
      createElement('input', {
        className: 'ck-set-input',
        style: { width: '90px', height: '28px', fontSize: '12px' },
        value: portText,
        onChange: (e: any) => setPortText(e.target.value.replace(/[^0-9]/g, '')),
      }),
      createElement('button', {
        className: 'ck-btn ck-btn-ghost',
        style: { flex: '0 0 auto', width: 'auto', height: '28px', padding: '0 12px', fontSize: '12px' },
        disabled: busy !== '' || !portText,
        onClick: () => run('port', () => api.setPort(Number(portText)), '端口已保存（服务运行中会自动重启）'),
      }, busy === 'port' ? '保存中…' : '保存端口'),
      createElement('button', { style: { ...linkBtn, marginLeft: 'auto' }, onClick: () => api.openAdmin() }, '浏览器打开管理台'),
      createElement('button', { style: linkBtn, onClick: () => api.openDataDir() }, '打开数据目录'),
    ),
    createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' as const } },
      createElement('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', color: 'var(--ck-text)', cursor: 'pointer' } },
        createElement('input', {
          type: 'checkbox',
          checked: headless,
          disabled: busy !== '',
          onChange: (e: any) => run('headless', () => api.setHeadless(!!e.target.checked),
            e.target.checked ? '已切换为后台运行（不显示窗口）' : '已切换为显示浏览器窗口'),
        }),
        '后台运行 Chrome（不显示窗口）',
      ),
      createElement('span', { style: muted }, '默认开启：自动拉起的 Chrome 以无头模式在后台运行，不会弹窗；需要登录时点账号行的「显示窗口登录」。'),
    ),
    createElement('div', { style: muted },
      '数据目录：', createElement('code', null, status?.dataDir || '-'),
      status?.logFile ? createElement('span', null, ' · 日志：', createElement('code', null, status.logFile)) : null,
    ),
  );

  // ===== 账号卡 =====
  const accountRows = accounts.length === 0
    ? createElement('tr', null, createElement('td', { colSpan: 7, style: { ...tdStyle, color: 'var(--ck-text-2)', textAlign: 'center' as const } }, '还没有账号：在下面添加一个模型 ID（浏览器会在后台启动），首次使用点「显示窗口登录」登录 chatgpt.com'))
    : accounts.map((a: any) => {
        const h = health[a.modelId];
        return createElement('tr', { key: a.modelId },
          createElement('td', { style: { ...tdStyle, fontFamily: 'monospace' } }, a.modelId),
          createElement('td', { style: tdStyle }, a.displayName || '-'),
          createElement('td', { style: { ...tdStyle, color: 'var(--ck-text-2)' } }, String(a.debugPort || '')),
          createElement('td', { style: tdStyle },
            createElement('span', { style: { color: a.status === 'online' ? '#10a37f' : 'var(--ck-text-2)' } }, a.status === 'online' ? '在线' : '离线'),
            a.busy ? createElement('span', { style: { color: '#d58512', marginLeft: '6px' } }, '处理中') : null,
          ),
          createElement('td', { style: tdStyle },
            createElement('select', {
              className: 'ck-set-input',
              style: { height: '26px', fontSize: '12px', minWidth: '96px' },
              value: a.profileId || 'default',
              onChange: (e: any) => run('profile-' + a.modelId, () => api.updateAccount(a.modelId, { profileId: e.target.value }), '已切换配置方案'),
            }, allProfiles(profiles).map((p: any) => createElement('option', { key: p.id, value: p.id }, p.name))),
          ),
          createElement('td', { style: { ...tdStyle, whiteSpace: 'nowrap' as const } },
            createElement('button', { style: { ...linkBtn, color: 'var(--ck-text)' }, title: '关闭后台实例，在前台打开 Chrome 窗口登录 chatgpt.com', onClick: () => run('open-' + a.modelId, () => api.openAccount(a.modelId), '已打开前台 Chrome 窗口，请登录 chatgpt.com') }, '显示窗口登录'),
            createElement('button', {
              style: { ...linkBtn, color: 'var(--ck-text)', marginLeft: '8px' },
              onClick: async () => {
                setHealth((prev) => ({ ...prev, [a.modelId]: { state: 'checking', message: '检查中…' } }));
                try {
                  const r = await api.checkAccount(a.modelId);
                  if (mounted.current) setHealth((prev) => ({ ...prev, [a.modelId]: r }));
                } catch (e: any) {
                  if (mounted.current) setHealth((prev) => ({ ...prev, [a.modelId]: { state: 'error', message: (e && e.message) || String(e) } }));
                }
              },
            }, '检查'),
            createElement('button', {
              style: { ...linkBtn, color: 'var(--ck-text)', marginLeft: '8px' },
              onClick: async () => {
                const name = await ckPrompt({ title: '修改显示名称', value: a.displayName || a.modelId });
                if (name === null) return;
                run('rename-' + a.modelId, () => api.updateAccount(a.modelId, { displayName: name }), '已修改显示名称');
              },
            }, '改名'),
            createElement('button', {
              style: { ...linkBtn, color: 'var(--ck-danger)', marginLeft: '8px' },
              onClick: async () => {
                const ok = await ckConfirm('确定删除账号 ' + a.modelId + '？\n删除后它在 Cuko 里的模型也会一并移除。', '删除账号');
                if (!ok) return;
                const purge = await ckConfirm('是否同时删除它的 Chrome 登录数据？\n· 确定 = 删除登录数据（不可恢复，需要重新登录）\n· 取消 = 保留登录数据', '删除登录数据');
                run('del-' + a.modelId, () => api.deleteAccount(a.modelId, purge), '已删除账号');
              },
            }, '删除'),
          ),
          h ? createElement('td', { style: { ...tdStyle, minWidth: '140px' } },
            createElement('span', { style: { color: h.state === 'ok' ? '#10a37f' : (h.state === 'checking' ? 'var(--ck-text-2)' : 'var(--ck-danger)') } }, h.state === 'ok' ? '正常' : (h.state === 'login_required' ? '需要登录' : (h.state === 'checking' ? '检查中…' : '异常'))),
            createElement('div', { style: { ...muted, marginTop: '2px' } }, h.message || ''),
          ) : createElement('td', { style: { ...tdStyle, color: 'var(--ck-text-2)' } }, '未检查'),
        );
      });

  const accountCard = createElement('div', { style: cardStyle },
    createElement('div', { style: titleStyle }, '账号（模型）'),
    createElement('div', { style: muted },
      '每个账号对应 Cuko 里的一个模型。添加后会在后台启动一个独立 Chrome（无窗口，独立用户数据目录，调试端口从 9333 自动递增）；',
      '首次使用点账号行的「显示窗口登录」，在弹出的窗口里登录 chatgpt.com 即可；登录态保存在数据目录的 profiles/<模型 ID> 下，下次启动仍在。',
    ),
    createElement('div', { style: { overflowX: 'auto' as const } },
      createElement('table', { style: { width: '100%', borderCollapse: 'collapse' as const } },
        createElement('thead', null, createElement('tr', null,
          ['模型 ID', '显示名称', '调试端口', 'Chrome 状态', '配置方案', '操作', '健康检查'].map((t) => createElement('th', { key: t, style: thStyle }, t)),
        )),
        createElement('tbody', null, accountRows),
      ),
    ),
    createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' as const, marginTop: '4px' } },
      createElement('input', {
        className: 'ck-set-input', style: { width: '160px', height: '30px', fontSize: '12px' },
        placeholder: '模型 ID（如 gpt-main）', value: newId, onChange: (e: any) => setNewId(e.target.value),
      }),
      createElement('input', {
        className: 'ck-set-input', style: { width: '150px', height: '30px', fontSize: '12px' },
        placeholder: '显示名称', value: newName, onChange: (e: any) => setNewName(e.target.value),
      }),
      createElement('select', {
        className: 'ck-set-input', style: { width: '130px', height: '30px', fontSize: '12px' },
        value: newProfile, onChange: (e: any) => setNewProfile(e.target.value),
      }, allProfiles(profiles).map((p: any) => createElement('option', { key: p.id, value: p.id }, p.name))),
      createElement('button', {
        className: 'ck-btn ck-btn-primary',
        style: { flex: '0 0 auto', width: 'auto', height: '30px', padding: '0 14px', fontSize: '12px', letterSpacing: 0 },
        disabled: busy !== '' || !newId.trim(),
        onClick: async () => {
          const r = await run('add', () => api.addAccount({ modelId: newId.trim(), displayName: newName.trim(), profileId: newProfile }),
            '已添加账号（浏览器在后台启动）；首次使用请点账号行的「显示窗口登录」');
          if (r && r.ok) { setNewId(''); setNewName(''); }
        },
      }, busy === 'add' ? '添加中…' : '添加账号'),
    ),
    createElement('div', { style: muted },
      '模型 ID 只能用英文、数字、下划线、中划线；添加后 Cuko 里会自动出现同名模型（Provider：' + (status?.providerName || 'ChatGPT 网页版（内置）') + '）。',
      '需要登录或看不到浏览器：点账号行的「显示窗口登录」；找不到 Chrome 时到下面的配置方案里填 Chrome 路径。',
    ),
  );

  // ===== 配置方案卡 =====
  const curProfile = allProfiles(profiles).find((x: any) => x.id === pfSel) || profiles.default;
  const profileCard = createElement('div', { style: cardStyle },
    createElement('div', { style: titleStyle }, '配置方案'),
    createElement('div', { style: muted }, '控制 Chrome 路径、目标页面、等待区间与超时。默认方案只读；要改先「复制新建」。'),
    createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' as const } },
      createElement('select', {
        className: 'ck-set-input', style: { width: '160px', height: '30px', fontSize: '12px' },
        value: pfSel, onChange: (e: any) => setPfSel(e.target.value),
      }, allProfiles(profiles).map((p: any) => createElement('option', { key: p.id, value: p.id }, p.name + (p.isDefault ? '（只读）' : '')))),
      createElement('button', {
        className: 'ck-btn ck-btn-ghost',
        style: { flex: '0 0 auto', width: 'auto', height: '30px', padding: '0 12px', fontSize: '12px' },
        disabled: busy !== '',
        onClick: async () => {
          const name = await ckPrompt({ title: '新方案名称', placeholder: '例如：慢速网络' });
          if (!name || !name.trim()) return;
          const r = await run('pf-new', () => api.createProfile({ name: name.trim() }), '已创建方案');
          if (r && r.ok && r.profile) setPfSel(r.profile.id);
        },
      }, '复制新建'),
      createElement('button', {
        className: 'ck-btn ck-btn-primary',
        style: { flex: '0 0 auto', width: 'auto', height: '30px', padding: '0 14px', fontSize: '12px', letterSpacing: 0 },
        disabled: busy !== '' || !curProfile || !!curProfile.isDefault,
        onClick: () => {
          let values: any;
          try { values = JSON.parse(pfText); } catch (e: any) { setErr('方案 JSON 格式错误: ' + (e?.message || e)); return; }
          run('pf-save', () => api.updateProfile(pfSel, { values }), '方案已保存');
        },
      }, busy === 'pf-save' ? '保存中…' : '保存方案'),
      createElement('button', {
        className: 'ck-btn ck-btn-ghost',
        style: { flex: '0 0 auto', width: 'auto', height: '30px', padding: '0 12px', fontSize: '12px', color: 'var(--ck-danger)' },
        disabled: busy !== '' || !curProfile || !!curProfile.isDefault,
        onClick: async () => {
          const ok = await ckConfirm('确定删除该方案？使用它的账号会回退到默认方案。', '删除配置方案');
          if (!ok) return;
          const r = await run('pf-del', () => api.deleteProfile(pfSel), '方案已删除');
          if (r && r.ok) setPfSel('default');
        },
      }, '删除方案'),
    ),
    createElement('textarea', {
      className: 'ck-set-textarea',
      style: { width: '100%', minHeight: '150px', fontFamily: 'monospace', fontSize: '12px', boxSizing: 'border-box' as const },
      readOnly: !!(curProfile && curProfile.isDefault),
      value: pfText,
      onChange: (e: any) => setPfText(e.target.value),
    }),
    curProfile && curProfile.isDefault ? createElement('div', { style: muted }, '默认方案只读。要修改请先「复制新建」。时间单位是秒。') : null,
  );

  // ===== 使用步骤卡 =====
  const guideCard = createElement('div', { style: cardStyle },
    createElement('div', { style: titleStyle }, '怎么用'),
    createElement('ol', { style: { ...muted, margin: 0, paddingLeft: '18px' } },
      createElement('li', null, '上面添加账号（模型 ID）→ 点账号行的「显示窗口登录」，在弹出的独立 Chrome 里登录 chatgpt.com（平时浏览器在后台无窗口运行）；'),
      createElement('li', null, '点账号行的「检查」，显示「正常」就说明登录态可用；'),
      createElement('li', null, '账号会自动同步成 Cuko 的模型提供商「ChatGPT 网页版（内置）」，在 Cuko 窗口的模型选择器里选它即可；'),
      createElement('li', null, '也可以在 Cuko 的「Cuko API」设置页里看到这个 Provider，并手动点「获取可用模型」刷新。'),
    ),
    createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '4px' } },
      createElement('button', {
        className: 'ck-btn ck-btn-ghost',
        style: { flex: '0 0 auto', width: 'auto', height: '28px', padding: '0 12px', fontSize: '12px' },
        disabled: busy !== '' || !running,
        onClick: () => run('sync', () => api.syncProvider(), '已同步到 Cuko 的模型提供商'),
      }, busy === 'sync' ? '同步中…' : '立即同步到 Cuko'),
      createElement('span', { style: muted }, 'Provider ID：', createElement('code', null, status?.providerId || 'cuko-gpt'), ' · 地址：', createElement('code', null, baseUrl || '-')),
    ),
  );

  return createElement('div', { style: { maxWidth: '720px' } },
    tip ? createElement('div', { style: { color: 'var(--ck-primary)', fontSize: 12, marginBottom: 8 } }, tip) : null,
    err ? createElement('div', { style: { color: 'var(--ck-danger)', fontSize: 12, marginBottom: 8, whiteSpace: 'pre-line' as const } }, err) : null,
    statusCard,
    accountCard,
    profileCard,
    guideCard,
  );
}
