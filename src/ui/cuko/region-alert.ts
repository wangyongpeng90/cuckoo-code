/**
 * [261202-cedcea] 免费模型锁区时的提示窗。
 *
 * 用命令式 DOM 而不是 React 组件：它要能从聊天流里的错误回调直接唤起，
 * 不需要把状态一路透传到消息列表。
 */
import { requestCapyPanel } from './capy-panel';

const COUNTRIES = '美国、加拿大、英国、澳大利亚、新西兰、爱尔兰';

export function showRegionAlert(detail: string): void {
  if (document.querySelector('[data-ck="region-alert"]')) return;
  const overlay = document.createElement('div');
  overlay.setAttribute('data-ck', 'region-alert');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);padding:16px';

  const box = document.createElement('div');
  box.style.cssText = 'max-width:440px;width:100%;border-radius:12px;border:1px solid var(--border);background:var(--background);color:var(--foreground);padding:18px;box-shadow:0 12px 40px rgba(0,0,0,.28);font-size:13px;line-height:1.6';

  const title = document.createElement('div');
  title.textContent = 'capy 免费模型限制国家 IP';
  title.style.cssText = 'font-weight:600;margin-bottom:8px';

  const body = document.createElement('div');
  body.style.cssText = 'color:var(--muted-foreground);font-size:12px;white-space:pre-wrap';
  body.textContent = '免费模型只在这些国家可用：' + COUNTRIES + '。\n你当前的出口 IP 不在其中，需要配置一个上述国家的代理。';

  const raw = document.createElement('pre');
  raw.style.cssText = 'margin-top:10px;max-height:110px;overflow:auto;white-space:pre-wrap;word-break:break-all;color:var(--muted-foreground);font-size:11px';
  raw.textContent = detail;

  const actions = document.createElement('div');
  actions.style.cssText = 'margin-top:14px;display:flex;justify-content:flex-end;gap:8px';

  const close = () => overlay.remove();

  const later = document.createElement('button');
  later.type = 'button';
  later.textContent = '知道了';
  later.style.cssText = 'height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--border);background:transparent;color:var(--foreground);font-size:12px;cursor:pointer';
  later.onclick = close;

  const go = document.createElement('button');
  go.type = 'button';
  go.setAttribute('data-ck', 'region-alert-go');
  go.textContent = '去设置网络代理';
  go.style.cssText = 'height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--primary,#2563eb);background:var(--primary,#2563eb);color:var(--primary-foreground,#fff);font-size:12px;cursor:pointer';
  go.onclick = () => { close(); requestCapyPanel('capy'); };

  actions.append(later, go);
  box.append(title, body, raw, actions);
  overlay.append(box);
  document.body.append(overlay);
}
