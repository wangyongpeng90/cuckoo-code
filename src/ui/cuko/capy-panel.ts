/**
 * [261202-cedcea] 「获取免费模型」面板的打开请求。
 *
 * 触发点在侧栏和地区限制弹窗，接收点是被引用组件里的那个遮罩。
 * 用模块级通道而不是 window 事件：不依赖 DOM、不受渲染树影响，
 * 并且保留最后一次请求，接收方挂载晚了也能补上。
 */
export type CapyPanelStep = 'list' | 'capy';

const listeners = new Set<(step: CapyPanelStep) => void>();
let pending: CapyPanelStep | null = null;

export function requestCapyPanel(step: CapyPanelStep = 'list'): void {
  pending = step;
  for (const fn of Array.from(listeners)) {
    try { fn(step); } catch { /* 单个订阅者异常不影响其它 */ }
  }
}

export function onCapyPanelRequest(fn: (step: CapyPanelStep) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** 取走挂载前积压的请求（只生效一次）。 */
export function consumeCapyPanelRequest(): CapyPanelStep | null {
  const value = pending;
  pending = null;
  return value;
}
