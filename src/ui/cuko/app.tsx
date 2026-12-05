/**
 * [261109-8ms69z-cuko-api] Cuko 独立窗口主应用（包含多轮循环与自定义 UI 组件）
 * 此文件属于 Cuko API 独立工作窗口需求，详细设计见：
 * docs/requirements/261109-8ms69z-cuko-api.md
 */

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  useAuiState,
  type ThreadMessageLike,
  type AppendMessage,
  type ExternalStoreThreadListAdapter,
  type ReasoningMessagePartComponent,
  type ToolCallMessagePartComponent,
  type AttachmentAdapter,
  type ExternalThreadQueueAdapter,
} from '@assistant-ui/react';
import {
  ReasoningRoot,
  ReasoningTrigger,
  ReasoningContent,
  ReasoningText,
} from '@/components/assistant-ui/elements/reasoning.aui';
import { MarkdownText } from '@/components/assistant-ui/elements/markdown-text';
import { AttachmentUI } from '@/components/assistant-ui/elements/attachment.aui';
import { useAttachmentState } from '@/components/assistant-ui/elements/attachment-state';
import { Thread } from '@/components/assistant-ui/elements/thread.aui';
import { SessionTree } from '@/ui/cuko/session-tree';
import { CapySettingsPanel } from '@/ui/cuko/capy-settings';
import { showRegionAlert } from '@/ui/cuko/region-alert';
import { CroliSettingsPanel } from '@/ui/cuko/croli-settings';
import { consumeCapyPanelRequest, onCapyPanelRequest, requestCapyPanel } from '@/ui/cuko/capy-panel';
import { SessionIdDialog } from '@/ui/cuko/session-id-dialog';
import { SystemPromptDialog } from '@/ui/cuko/system-prompt-dialog';
import { ModelSwitchDialog } from '@/ui/cuko/model-switch-dialog';
import { buildCompressHistory } from '@/ui/cuko/compress-history';
import { RequestLogDialog } from '@/ui/cuko/request-log-dialog';
// [261126-q7mxk2-cuko-message-queue] 输入框上方的排队区
import { CukoQueueDock, CukoQueueDockContext, type CukoQueueDockValue } from '@/ui/cuko/queue-dock';
// [261127-w3pd8n-cuko-default-workspace] 未选项目目录时的提示弹窗
import { WorkspacePromptDialog } from '@/ui/cuko/workspace-prompt-dialog';
// [261127-w3pd8n] 没有可用模型时的提示弹窗
import { ModelRequiredDialog } from '@/ui/cuko/model-required-dialog';
import { parseStoredContent, serializeUserMessage, toUserAttachment, type UserAttachment } from '@/ui/cuko/persisted-content';
import { sessionCacheTotals, formatHitPercent, lastPromptTokens, contextDisplay, reasoningLevelsOf, effectiveEffort, effortLabel, reasoningUnsupportedReason, sessionTokenTotals, formatTokenCount, formatExactCount, usageDetailRows, type ContextDisplay, type UsageDetailRow } from '@/ui/cuko/composer-stats';
import { SettingsModal } from '@/ui/shell/scripts/pages/settings-react';
import {
  ToolFallbackRoot,
  ToolFallbackContent,
  ToolFallbackArgs,
  ToolFallbackResult,
  ToolFallbackError,
  ToolFallback,
} from '@/components/assistant-ui/elements/tool-fallback.aui';
import { CollapsibleTrigger } from '@/components/assistant-ui/elements/collapsible-root';
import { ChevronDownIcon, CheckIcon, XCircleIcon, LoaderIcon, FileText, SettingsIcon, DatabaseIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

// ============ 类型定义 ============
interface Config {
  providerId: string;
  modelId: string;
}

interface CukoModel {
  id: string;
  name: string;
  // [261123-q4h7tn-cuko-openai] 生效的模型设置（含上下文窗口、推理档位），由 listProviders 返回
  meta?: any;
}

interface CukoProvider {
  id: string;
  name: string;
  baseUrl: string;
  // [261123-q4h7tn-cuko-openai] 密钥不再回显到渲染进程：只给「是否已设置」与掩码
  apiKeySet?: boolean;
  apiKeyMask?: string;
  apiKeyReadable?: boolean;
  models: CukoModel[];
  // [261123-q4h7tn-cuko-openai] 协议：openai 走 Chat Completions，其余按 Cuko
  protocol?: string;
}

interface Usage { input_tokens: number; output_tokens: number; total_tokens: number; }
type Msg = ThreadMessageLike & { think?: string; usage?: Usage; };

// [261126-q7mxk2-cuko-message-queue] 主进程推来的队列快照（只保留界面要用的字段）
interface CukoQueueItemView { id: string; text: string; }
interface CukoQueueView { items: CukoQueueItemView[]; steerItems: CukoQueueItemView[]; paused: boolean; }
const EMPTY_QUEUE: CukoQueueView = { items: [], steerItems: [], paused: false };

// [261127-w3pd8n] 主进程 startRun 的错误类型 → 弹窗里的原因（不在表里的错误照旧显示成 ⚠️ 消息）
const MODEL_ERROR_REASONS: Record<string, string> = {
  'no-model': '当前会话还没有选择模型。',
  'provider-missing': '当前会话绑定的模型提供商已被删除，或没有填写接口地址。',
  'api-key': 'API 密钥无法读取（可能换了电脑或系统账户），需要在设置里重新填写。',
};
function toQueueView(q: any): CukoQueueView {
  const list = (v: any): CukoQueueItemView[] => (Array.isArray(v) ? v : [])
    .filter((x: any) => x && typeof x.id === 'string' && typeof x.text === 'string')
    .map((x: any) => ({ id: x.id, text: x.text }));
  return { items: list(q && q.items), steerItems: list(q && q.steerItems), paused: !!(q && q.paused) };
}

declare global {
  interface Window {
    cukoAPI: {
      listProviders: () => Promise<CukoProvider[]>;
      // [261123-q4h7tn-cuko-openai] 密钥加密状态（设置页用）
      getEncryptionStatus?: () => Promise<{ success: boolean; available: boolean; backend: string; reason: string }>;
      migrateSecrets?: () => Promise<{ success: boolean; migrated?: number; failed?: number; skipped?: boolean }>;
      getActive: () => Promise<{ providerId?: string, modelId?: string }>;
      setActive: (providerId: string, modelId: string) => Promise<{ success: boolean }>;
      listSessions: () => Promise<Array<{ id: string; title: string; provider_id: string; model_id: string; project_dir?: string; provider_session_id?: string; archived?: number; updated_at: string }>>;
      createSession: (sessionId: string, providerId?: string, modelId?: string, projectDir?: string) => Promise<{ success: boolean }>;
      renameSession: (sessionId: string, title: string) => Promise<{ success: boolean }>;
      deleteSession: (sessionId: string) => Promise<{ success: boolean }>;
      updateProviderId: (sessionId: string, providerId: string) => Promise<{ success: boolean }>;
      updateSessionModel: (sessionId: string, providerId: string, modelId: string) => Promise<{ success: boolean }>;
      updateSessionEffort: (sessionId: string, effort: string | null) => Promise<{ success: boolean; error?: string }>;
      updateSessionProject: (sessionId: string, projectDir: string) => Promise<{ success: boolean; error?: string }>;
      archiveSession: (sessionId: string) => Promise<{ success: boolean; error?: string }>;
      unarchiveSession: (sessionId: string) => Promise<{ success: boolean; error?: string }>;
      archiveWorkspace: (path: string) => Promise<{ success: boolean; error?: string }>;
      unarchiveWorkspace: (path: string) => Promise<{ success: boolean; error?: string }>;
      listWorkspaces: () => Promise<Array<{ path: string; name: string; archived?: number }>>;
      addWorkspace: (path: string, name: string) => Promise<{ success: boolean; error?: string }>;
      renameWorkspace: (path: string, name: string) => Promise<{ success: boolean; error?: string }>;
      openWorkspaceFolder: (path: string) => Promise<{ success: boolean; error?: string }>;
      getActiveWorkspace: () => Promise<string | null>;
      setActiveWorkspace: (path: string) => Promise<{ success: boolean; error?: string }>;
      selectDirectory: () => Promise<{ success: boolean; dir?: string; canceled?: boolean }>;
      buildSystemPrompt: (projectDir: string) => Promise<{ success: boolean; segments?: string[]; error?: string }>;
      executeJs: (code: string, projectDir: string) => Promise<{ success: boolean; output?: string; error?: string }>;
      pickResultPhrase: (n: number) => Promise<{ success: boolean; phrase?: string; error?: string }>;
      getMessages: (sessionId: string) => Promise<Array<{ id: string; role: string; content: string; think: string; usage_json: string }>>;
      getSystemPrompt: (sessionId: string) => Promise<{ success: boolean; prompt?: string; error?: string }>;
      saveMessage: (msg: any) => Promise<{ success: boolean }>;
      saveAttachments: (sessionId: string, messageId: string, files: any[]) => Promise<{ success: boolean; attachments?: any[]; error?: string }>;
      readAttachment: (relPath: string) => Promise<{ success: boolean; data?: string; error?: string }>;
      // [261130-h4n8qw] 文档零拷贝：拿本地文件真实路径（拿不到返回空串）
      getFilePath?: (file: File) => string;
      // 后台运行（主进程执行，窗口关掉也继续）
      startRun: (params: { sessionId: string; input: any[] }) => Promise<{ success: boolean; runId?: string; error?: string; code?: string }>;
      switchModel: (params: { sessionId: string; providerId: string; modelId: string; history: Array<{ type: string; text: string }> }) => Promise<{
        success: boolean;
        error?: string;
        providerSessionId?: string;
        reply?: { id: string; content: string; think?: string; usage?: any };
        hasToolBlocks?: boolean;
      }>;
      continueAfterSwitch: (params: { sessionId: string; assistantId: string }) => Promise<{
        success: boolean;
        runId?: string;
        skipped?: boolean;
        error?: string;
      }>;
      cancelRun: (sessionId: string) => Promise<{ success: boolean; error?: string }>;
      getRuns: () => Promise<Array<any>>;
      getRequestLogs: () => Promise<Array<any>>;
      clearRequestLogs: () => Promise<{ success: boolean }>;
      subscribeRuns: () => Promise<{ success: boolean; runs?: any[] }>;
      onRunEvent: (cb: (event: any) => void) => void;
      // [261126-q7mxk2-cuko-message-queue] 消息队列（变化经 onRunEvent 的 queue-update 推送）
      queueGet: (sessionId: string) => Promise<any>;
      queueEnqueue: (sessionId: string, text: string, lane?: string) => Promise<{ success: boolean; error?: string }>;
      queueSteer: (sessionId: string, text: string) => Promise<{ success: boolean; error?: string }>;
      queueMove: (sessionId: string, itemId: string, placement: any) => Promise<{ success: boolean; error?: string }>;
      queueEdit: (sessionId: string, itemId: string, text: string) => Promise<{ success: boolean; error?: string }>;
      queueRemove: (sessionId: string, itemId: string) => Promise<{ success: boolean; error?: string }>;
      queueRunNow: (sessionId: string, itemId: string) => Promise<{ success: boolean; error?: string }>;
      // [261127-w3pd8n-cuko-default-workspace] 默认工作区完整路径
      getDefaultWorkspace: () => Promise<{ success: boolean; dir?: string; error?: string }>;
      // [261127-w3pd8n] 打开网页版窗口（已有就聚焦）
      openWebWindow: () => Promise<{ success: boolean; error?: string }>;
    };
  }
}

/** 图片上限：压缩后发送体积很小，但原图要落盘 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** 文档上限（OpenAI 协议）：只登记路径，不读字节 */
const MAX_DOC_BYTES = 200 * 1024 * 1024;
/** 文档上限（Cuko 协议）：要内联发给 Provider */
const MAX_DOC_INLINE_BYTES = 10 * 1024 * 1024;
const formatLimit = (bytes: number): string => (bytes >= 1024 * 1024 ? Math.round(bytes / (1024 * 1024)) + ' MB' : Math.round(bytes / 1024) + ' KB');

const readFileAsBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      // "data:<mime>;base64,xxxx" → 取逗号后的部分
      const idx = s.indexOf(',');
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });

/**
 * Cuko 附件适配器：本地文件直接读成 base64，随 input 一起发给 Stateful Provider。
 * 协议：{ type: "file", filename, mimeType, data }（见需求档案 261109-8ms69z）
 */
const createCukoAttachmentAdapter = (getProtocol: () => 'cuko' | 'openai'): AttachmentAdapter => ({
  // 注意：必须是 "*" 而不是 "*/*"。assistant-ui 的 fileMatchesAccept 只对 "*" 特判放行，
  // "*/*" 会被拆成 generalType="*"，导致任何文件都匹配失败（表现为选完文件毫无反应）。
  accept: '*',
  async add({ file }) {
    // [261130-h4n8qw] 真实路径在 add 阶段就取好：send 阶段 assistant-ui 不一定还带着 File
    const absPath = window.cukoAPI.getFilePath?.(file) || '';
    const extra = absPath ? { absPath } : {};
    const isImage = (file.type || '').toLowerCase().startsWith('image/');
    const limit = isImage ? MAX_IMAGE_BYTES : getProtocol() === 'cuko' ? MAX_DOC_INLINE_BYTES : MAX_DOC_BYTES;
    if (file.size > limit) {
      return {
        id: crypto.randomUUID(),
        type: 'file',
        name: file.name,
        contentType: file.type || 'application/octet-stream',
        file,
        ...extra,
        status: {
          type: 'incomplete',
          reason: 'error',
          message: '文件超过 ' + formatLimit(limit) + ' 上限',
        },
      };
    }
    return {
      id: crypto.randomUUID(),
      type: 'file',
      name: file.name,
      contentType: file.type || 'application/octet-stream',
      file,
      ...extra,
      status: { type: 'requires-action', reason: 'composer-send' },
    };
  },
  async remove() {
    // 本地文件，无需清理远端资源
  },
  async send(attachment) {
    const mimeType = attachment.contentType || 'application/octet-stream';
    const isImage = mimeType.toLowerCase().startsWith('image/');
    // [261130-h4n8qw] 文档把真实路径一路带进消息，主进程据此跳过复制
    const absPath = String((attachment as any).absPath || '');
    // OpenAI 协议下的文档只登记路径：字节没人用，跳过读取
    const data = !isImage && absPath && getProtocol() === 'openai' ? '' : await readFileAsBase64(attachment.file);
    return {
      id: attachment.id,
      type: 'file',
      name: attachment.name,
      contentType: attachment.contentType,
      file: attachment.file,
      status: { type: 'complete' },
      content: [
        {
          type: 'file',
          filename: attachment.name,
          mimeType,
          data,
          ...(absPath && !mimeType.toLowerCase().startsWith('image/') ? { absPath } : {}),
        } as any,
      ],
    };
  },
});

function extractText(content: AppendMessage['content']): string {
  const parts = Array.isArray(content) ? content : [];
  return parts.filter((p: any) => p && p.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n');
}

// ============ 模型选择器组件 ============
// [261123-q4h7tn-cuko-openai] 模型选择器：两级菜单（模型 / 推理等级），参考 deepseek-harness
// disabled 只禁止切模型（运行中）；推理等级运行中也能改，下一次请求生效
function ModelSelector({ providers, config, setConfig, disabled, onRefresh, effort, onEffortChange, onStartFreeChat }: { providers: CukoProvider[]; config: Config; setConfig: (c: Config) => void; disabled?: boolean; onRefresh?: () => Promise<void>; effort?: string | null; onEffortChange?: (id: string) => void; onStartFreeChat?: (providerId: string, modelId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState<'model' | 'effort' | null>(null);
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [freeOpen, setFreeOpen] = useState(false);
  const [freeStep, setFreeStep] = useState<'list' | 'capy'>('list');
  const [freeMsg, setFreeMsg] = useState('');
  const closeFree = () => { setFreeOpen(false); setFreeStep('list'); setFreeMsg(''); };
  const dropdownRef = useRef<HTMLDivElement>(null);

  // 点击外部关闭
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setOpen(false);
        setSub(null);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // 开始运行后收起模型面板（推理等级面板保留）
  useEffect(() => {
    if (disabled && sub === 'model') setSub(null);
  }, [disabled, sub]);

  const close = () => {
    setOpen(false);
    setSub(null);
  };

  const currentProvider = providers.find((p) => p.id === config.providerId);
  const currentModel = currentProvider ? currentProvider.models.find((m) => m.id === config.modelId) : undefined;
  const modelLabel = currentModel ? (currentModel.name || currentModel.id) : '';
  const meta = currentModel ? currentModel.meta : undefined;
  const unsupported = currentModel ? reasoningUnsupportedReason(currentProvider ? currentProvider.protocol : undefined, meta) : 'model';
  const levels = reasoningLevelsOf(unsupported ? null : meta);
  const activeEffort = unsupported ? undefined : effectiveEffort(meta, effort);
  const effortText = activeEffort ? effortLabel(activeEffort) : '';
  let unsupportedTip = '';
  if (!currentModel) unsupportedTip = '请先选择模型';
  else if (unsupported === 'protocol') unsupportedTip = 'Cuko API 协议不支持选择推理等级';
  else if (unsupported === 'model') unsupportedTip = '该模型未设置推理档位，可在设置页开启';
  const rowClass = (active: boolean, off: boolean) => cn(
    'flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-2 text-xs text-left transition-colors',
    off ? 'opacity-50 cursor-not-allowed' : 'hover:bg-accent',
    active && !off ? 'bg-accent' : '',
  );
  const chevronRight = (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0"><path d="m9 18 6-6-6-6"/></svg>
  );
  const checkIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-primary flex-shrink-0"><path d="M20 6 9 17l-5-5"/></svg>
  );
  // 二级面板贴在一级菜单右侧，底边对齐
  const subPanelStyle = (width: number): React.CSSProperties => ({ left: '100%', bottom: 0, marginLeft: 8, width });

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        onClick={() => { if (open) close(); else setOpen(true); }}
        className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <span className="truncate" style={{ maxWidth: 200 }}>{modelLabel || '选择模型'}</span>
        {effortText ? <span className="text-[10px] opacity-70">{effortText}</span> : null}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={cn('transition-transform', open ? 'rotate-180' : '')}><path d="m18 15-6-6-6 6"/></svg>
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-2 z-50 flex flex-col gap-0.5 rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg" style={{ width: 240 }}>
          <div title={disabled ? '运行中不能切换模型' : undefined}>
            <button
              type="button"
              aria-disabled={disabled ? true : undefined}
              onMouseEnter={() => { if (!disabled) setSub('model'); }}
              onClick={() => { if (!disabled) setSub(sub === 'model' ? null : 'model'); }}
              className={rowClass(sub === 'model', !!disabled)}
            >
              <span className="text-foreground">模型</span>
              <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
                <span className="truncate">{modelLabel || '未选择'}</span>
                {chevronRight}
              </span>
            </button>
          </div>
          <div title={unsupportedTip || undefined}>
            <button
              type="button"
              aria-disabled={unsupported ? true : undefined}
              onMouseEnter={() => { if (!unsupported) setSub('effort'); }}
              onClick={() => { if (!unsupported) setSub(sub === 'effort' ? null : 'effort'); }}
              className={rowClass(sub === 'effort', !!unsupported)}
            >
              <span className="text-foreground">推理等级</span>
              <span className="flex items-center gap-1 text-muted-foreground">
                <span>{unsupported ? '不支持' : effortText}</span>
                {unsupported ? null : chevronRight}
              </span>
            </button>
          </div>

          {sub === 'model' && !disabled && (
            <div className="absolute flex flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg" style={subPanelStyle(288)}>
              <button type="button" data-ck="free-models-btn" onClick={() => requestCapyPanel('list')} className="w-full border-b px-3 py-2 text-left text-xs font-medium text-primary transition-colors hover:bg-accent">
                获取免费模型
              </button>
              <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2 text-xs">
                <span className="font-medium text-foreground">Provider</span>
                <span className="text-muted-foreground">{currentProvider ? currentProvider.name : '未选择'}</span>
              </div>
              <div className="p-2 border-b flex items-center gap-2">
                <input
                  type="text"
                  placeholder="搜索模型..."
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  className="flex-1 min-w-0 rounded-md bg-accent/50 px-2.5 py-1.5 text-xs outline-none placeholder:text-muted-foreground/50 focus:bg-accent transition-colors"
                />
                {onRefresh && (
                  <button
                    type="button"
                    disabled={refreshing}
                    onClick={async () => {
                      setRefreshing(true);
                      try {
                        await onRefresh();
                      } finally {
                        setRefreshing(false);
                      }
                    }}
                    title="重新获取所有模型"
                    className="flex-shrink-0 flex items-center gap-1 rounded-md px-2 py-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:opacity-50"
                  >
                    {refreshing ? (
                      <span className="animate-spin size-3 border-2 border-current border-t-transparent rounded-full" />
                    ) : (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
                    )}
                    重新获取
                  </button>
                )}
              </div>
              <div className="max-h-60 overflow-y-auto p-2">
                {providers.map(provider => {
                  const filtered = provider.models.filter(m => (m.name || m.id).toLowerCase().includes(search.toLowerCase()));
                  if (filtered.length === 0) return null;
                  return (
                    <div key={provider.id} className="mb-2 last:mb-0">
                      <div className="px-2 py-1.5 text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
                        {provider.name}
                      </div>
                      <div className="flex flex-col gap-0.5">
                        {filtered.map(m => {
                          const isSelected = config.providerId === provider.id && config.modelId === m.id;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() => {
                                setConfig({ providerId: provider.id, modelId: m.id });
                                close();
                              }}
                              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent hover:text-accent-foreground transition-colors group"
                            >
                              <span className="truncate">{m.name || m.id}</span>
                              {isSelected ? checkIcon : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {sub === 'effort' && !unsupported && (
            <div className="absolute flex flex-col gap-0.5 rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg" style={subPanelStyle(176)}>
              {levels.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => {
                    if (onEffortChange) onEffortChange(l.id);
                    close();
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-xs text-left hover:bg-accent hover:text-accent-foreground transition-colors"
                >
                  <span>{effortLabel(l.id)}</span>
                  {l.id === activeEffort ? checkIcon : null}
                </button>
              ))}
              {(meta as any)?.reasoningUnstable ? (
                <div className="border-t mt-0.5 px-2.5 pt-1.5 pb-0.5 text-[10px] leading-relaxed text-muted-foreground">
                  思考由上游随机路由决定，选 High 也不保证本次返回；档位只决定出思考时用多少 token
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ============ 工作区选择器组件 ============
interface Workspace { path: string; name: string; }

function WorkspaceSelector({ workspaces, activeWorkspace, onSelect, onAdd }: {
  workspaces: Workspace[];
  activeWorkspace: Workspace | null;
  onSelect: (ws: Workspace) => void;
  onAdd: () => void;
}) {
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const label = activeWorkspace ? activeWorkspace.name : '选择工作区';

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>
        <span className="max-w-[120px] truncate">{label}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`transition-transform ${open ? 'rotate-180' : ''}`}><path d="m18 15-6-6-6 6"/></svg>
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-2 w-64 rounded-xl border bg-popover text-popover-foreground shadow-lg outline-none z-50 flex flex-col overflow-hidden">
          <div className="max-h-60 overflow-y-auto p-1.5">
            {workspaces.length === 0 && (
              <div className="px-2 py-3 text-xs text-muted-foreground text-center">暂无工作区</div>
            )}
            {workspaces.map(ws => {
              const isSelected = activeWorkspace?.path === ws.path;
              return (
                <button
                  key={ws.path}
                  type="button"
                  onClick={() => { onSelect(ws); setOpen(false); }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs text-left hover:bg-accent hover:text-accent-foreground transition-colors group"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-muted-foreground shrink-0"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>
                  <span className="flex-1 truncate" title={ws.path}>{ws.name}</span>
                  {isSelected && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-primary shrink-0"><path d="M20 6 9 17l-5-5"/></svg>}
                </button>
              );
            })}
          </div>
          <div className="border-t p-1.5">
            <button
              type="button"
              onClick={() => { onAdd(); setOpen(false); }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>
              <span>添加工作区...</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const CukoReasoning: ReasoningMessagePartComponent = () => {
  const isStreaming = useAuiState((s) => s.message.status?.type === 'running');
  
  return (
    <ReasoningRoot streaming={isStreaming} autoOpen={true} className="my-2">
      <ReasoningTrigger active={isStreaming} />
      <ReasoningContent aria-busy={isStreaming}>
        <ReasoningText>
          <MarkdownText />
        </ReasoningText>
      </ReasoningContent>
    </ReasoningRoot>
  );
};

// [261123-q4h7tn-cuko-openai] 输入框插槽的数据：组件本身定义在模块级保持稳定，数据从这里读；
// 这样流式输出时 ChatApp 重渲染，模型选择器也不会被重新挂载（下拉菜单不会被关掉）
interface ComposerUsageView {
  hitText: string | null;
  totalText: string | null;
  exactTotal: string;
  detailRows: UsageDetailRow[];
  context: ContextDisplay | null;
}
const ComposerSlotsContext = React.createContext<{ extra: React.ReactNode; usage: ComposerUsageView | null }>({ extra: null, usage: null });

const CukoComposerExtra: React.FC = () => {
  const slots = React.useContext(ComposerSlotsContext);
  return <>{slots.extra}</>;
};

// [261123-q4h7tn-cuko-openai] 用量胶囊统一样式：浅色底、圆角、细边框，图标与文字垂直居中
const usagePillClass = 'inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground';

// [261123-q4h7tn-cuko-openai] 点击用量胶囊弹出的浮动面板（照 harness UsagePill 对话框）：
// createPortal 挂到 body，避免被输入框的 overflow 裁剪；点外面 / Esc / 再点胶囊关闭
const CukoUsagePanel: React.FC<{
  anchor: React.RefObject<HTMLButtonElement | null>;
  view: ComposerUsageView;
  onClose: () => void;
}> = ({ anchor, view, onClose }) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // 显示在胶囊正上方，水平居中对齐
  React.useLayoutEffect(() => {
    const el = anchor.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos({ left: rect.left + rect.width / 2, top: rect.top });
  }, [anchor]);

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node;
      const el = anchor.current;
      const panelEl = panelRef.current;
      // 点在胶囊上交给胶囊自己的 onClick 切换，否则刚开就关
      if (el && el.contains(target)) return;
      if (panelEl && panelEl.contains(target)) return;
      onClose();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [anchor, onClose]);

  if (!pos) return null;
  const node = (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Token 用量"
      className="fixed z-50 w-56 -translate-x-1/2 -translate-y-full rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg"
      style={{ left: pos.left, top: pos.top - 6 }}
    >
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-foreground">Token 用量</span>
        <span className="text-xs tabular-nums text-muted-foreground">{view.exactTotal}</span>
      </div>
      <div className="flex flex-col gap-1">
        {view.detailRows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-3 text-xs">
            <span className="text-muted-foreground">{row.label}</span>
            <span className="tabular-nums text-foreground">{row.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
  return createPortal(node, document.body);
};

const CukoUsage: React.FC = () => {
  const slots = React.useContext(ComposerSlotsContext);
  const [open, setOpen] = useState(false);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const closePanel = useCallback(() => setOpen(false), []);
  // selector 只返回原始数字，避免每次生成新对象触发 getSnapshot 警告/无限重渲染
  const totalTokens = useAuiState((s) => {
    const msgs = s.thread.messages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i] as any;
      const u = msg && msg.metadata && msg.metadata.custom ? (msg.metadata.custom.usage as Usage | undefined) : undefined;
      if (u && typeof u.total_tokens === 'number') return u.total_tokens;
    }
    return 0;
  });

  // [261123-q4h7tn-cuko-openai] OpenAI 协议：两个胶囊（用量 + 缓存命中可点开面板 / 上下文）；用量 >= 60% 变提醒色
  const view = slots.usage;
  // 切到 Cuko 协议或换成没有用量的会话时收起面板
  useEffect(() => {
    if (!view) setOpen(false);
  }, [view]);
  if (view) {
    const hasTotal = !!view.totalText;
    if (!hasTotal && !view.context) return null;
    return (
      <div className="flex select-none items-center justify-center gap-2 text-xs text-muted-foreground/70">
        {hasTotal && (
          <button
            type="button"
            ref={pillRef}
            title="查看 Token 用量"
            onClick={() => setOpen((v) => !v)}
            className={cn(usagePillClass, 'cursor-pointer hover:bg-muted/70 hover:text-foreground')}
          >
            <DatabaseIcon className="size-3 shrink-0" />
            <span>
              {view.totalText}
              {view.hitText ? ' · 缓存命中 ' + view.hitText + '%' : ''}
            </span>
          </button>
        )}
        {view.context && (
          <span
            className={usagePillClass}
            style={view.context.warn ? { color: '#d97706', borderColor: '#fcd34d', fontWeight: 500 } : undefined}
          >
            {view.context.text}
          </span>
        )}
        {open && hasTotal && <CukoUsagePanel anchor={pillRef} view={view} onClose={closePanel} />}
      </div>
    );
  }

  // Cuko 协议：保持原样
  if (!totalTokens) return null;
  const k = (totalTokens / 1000).toFixed(2);
  return (
    <div className="text-center text-xs text-muted-foreground/70 select-none">
      上下文 {k} k
    </div>
  );
};

/**
 * 用户消息里的附件项（Cuko 专用，通过 Thread 的 UserAttachment 插槽注入）：
 * 图片显示缩略图（点开可看原图），其他文件显示文件名卡片。
 */
const CukoUserAttachment: React.FC = () => {
  const { isImage, src, name } = useAttachmentState();
  if (isImage || src) return <AttachmentUI />;
  return (
    <div
      className="bg-muted/70 border-border/60 flex max-w-[240px] items-center gap-2 rounded-lg border px-2.5 py-1.5"
      title={name}
    >
      <FileText className="text-muted-foreground size-4 shrink-0" />
      <span className="truncate text-xs">{name}</span>
    </div>
  );
};

const CukoToolFallback: ToolCallMessagePartComponent = ({
  toolName,
  argsText,
  result,
  isError,
  status,
}) => {
  const isRunning = status?.type === 'running';
  
  // 解析 argsText 提取多个工具调用
  const tools = React.useMemo(() => {
    const list: Array<{ name: string; arg: string }> = [];
    if (!argsText) return list;
    // 匹配 await xxx('...') 或 await xxx("...")
    const re = /await\s+([a-zA-Z_$][\w$]*)\s*\(\s*(['"\`])(.*?)\2/g;
    let match;
    while ((match = re.exec(argsText)) !== null) {
      list.push({ name: match[1], arg: match[3] });
    }
    // 兜底：如果没匹配到带字符串参数的，匹配所有 await xxx(
    if (list.length === 0) {
      const re2 = /await\s+([a-zA-Z_$][\w$]*)\s*\(/g;
      while ((match = re2.exec(argsText)) !== null) {
        list.push({ name: match[1], arg: '' });
      }
    }
    return list;
  }, [argsText]);

  return (
    <ToolFallbackRoot className="my-2 w-full max-w-[800px]">
      <CollapsibleTrigger className="group/trigger relative flex w-full flex-col items-start gap-1 rounded-lg border border-border/40 bg-muted/20 px-3 py-2 text-sm transition-colors hover:bg-muted/50 data-[state=open]:rounded-b-none data-[state=open]:border-b-transparent">
        {tools.length > 0 ? tools.map((t, i) => (
          <div key={i} className="flex w-full items-center gap-2 text-muted-foreground">
            {isRunning ? (
              <LoaderIcon className="size-3.5 shrink-0 animate-spin" />
            ) : isError ? (
              <XCircleIcon className="size-3.5 shrink-0" />
            ) : (
              <CheckIcon className="size-3.5 shrink-0" />
            )}
            <span className="flex-1 truncate text-left font-mono text-xs">
              <b className="text-foreground font-medium">{t.name}</b> <span className="opacity-80 ml-1">{t.arg}</span>
            </span>
          </div>
        )) : (
          <div className="flex items-center gap-2 text-muted-foreground">
            <span className="font-mono text-xs">Tool: {toolName}</span>
          </div>
        )}
        <div className="absolute right-3 top-2.5 opacity-50 transition-transform group-data-[state=open]/trigger:rotate-180">
          <ChevronDownIcon className="size-4" />
        </div>
      </CollapsibleTrigger>
      <ToolFallbackContent className="rounded-b-lg border border-t-0 border-border/40 bg-muted/10 p-3">
        <ToolFallbackError status={status} />
        <ToolFallbackArgs argsText={argsText} className="mb-3 max-h-[300px] overflow-y-auto custom-scrollbar" />
        <ToolFallbackResult result={result} className="max-h-[300px] overflow-y-auto custom-scrollbar" />
      </ToolFallbackContent>
    </ToolFallbackRoot>
  );
};

/** 把主程序的明暗主题投影到 Cuko 页面（Tailwind 变量 + 壳层 --ck-* 变量） */
const applyCukoTheme = (dark: boolean) => {
  const root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
  // 设置弹窗等壳层组件用的是 --ck-* 变量，由 body[data-ck-dark] 切换
  document.body.toggleAttribute('data-ck-dark', dark);
};

/**
 * 跟随主程序的 深色 / 浅色 / 跟随系统 设置。
 * Cuko 窗口不在主窗口上下文里，收不到主题广播，需要自己 theme-subscribe；
 * 首帧由 index.html 里的内联脚本按 prefers-color-scheme 处理。
 */
function useCukoTheme() {
  useEffect(() => {
    const shell = (window as any).shellAPI;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');

    const applySnapshot = (snap: any) => {
      if (!snap || !snap.active) return;
      applyCukoTheme(snap.active.colorScheme === 'dark');
    };
    const onMediaChange = (e: MediaQueryListEvent) => applyCukoTheme(e.matches);

    try { shell?.themeSubscribe?.(); } catch { /* ignore */ }
    try { shell?.onThemeChanged?.(applySnapshot); } catch { /* ignore */ }
    Promise.resolve(shell?.themeGet?.())
      .then((r: any) => { if (r && r.success && r.snapshot) applySnapshot(r.snapshot); })
      .catch(() => {});
    mq.addEventListener('change', onMediaChange);

    return () => {
      mq.removeEventListener('change', onMediaChange);
    };
  }, []);
}

// ============ 主应用 ============
function ChatApp() {
  useCukoTheme();
  const [providers, setProviders] = useState<CukoProvider[]>([]);
  const [config, setConfig] = useState<Config>({ providerId: '', modelId: '' });
  // [261202-cedcea] 获取免费模型面板挂在 App 顶层：侧栏按钮、自动弹窗、
  // 模型下拉里那个按钮都改同一份 state，不跨组件传信号。
  const [freePanel, setFreePanel] = useState<{ open: boolean; step: 'list' | 'capy' | 'croli'; msg: string }>({ open: false, step: 'list', msg: '' });
  const openFreePanel = (step: 'list' | 'capy' | 'croli') => setFreePanel({ open: true, step, msg: '' });
  const closeFreePanel = () => setFreePanel({ open: false, step: 'list', msg: '' });
  // [261123-q4h7tn-cuko-openai] 当前会话库里存的推理等级（null = 用模型默认档位）；还没建会话时先记在这里
  const [effort, setEffort] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  
  // 会话状态
  const [threads, setThreads] = useState<Array<{ id: string; title: string; provider_id: string; model_id: string; project_dir?: string; provider_session_id?: string; archived?: number; updated_at: string }>>([]);
  const [currentThreadId, setCurrentThreadId] = useState<string>('');
  const currentThreadIdRef = useRef<string>('');
  // 切换会话时暂存未发送的输入框草稿（会话ID -> 文本），仅在本次运行期间有效
  const draftCacheRef = useRef<Map<string, string>>(new Map());
  // 反查当前 runtime（useExternalStoreRuntime 在下面才创建，所以要用 ref 后置赋值）
  const runtimeRef = useRef<any>(null);
  const setThreadId = useCallback((id: string) => {
    currentThreadIdRef.current = id;
    setCurrentThreadId(id);
  }, []);

  /** 取出当前输入框里的文本（拿不到就返回空串） */
  const readComposerText = (): string => {
    try {
      return runtimeRef.current?.thread?.composer?.getState?.()?.text ?? '';
    } catch {
      return '';
    }
  };

  /** 切换会话前把当前输入框草稿存起来（切回来能还原） */
  const stashDraft = (prevId: string) => {
    if (!prevId) return;
    const text = readComposerText();
    if (text.trim()) draftCacheRef.current.set(prevId, text);
    else draftCacheRef.current.delete(prevId);
  };

  /** 切换会话后还原目标会话的草稿（没有就清空输入框） */
  const restoreDraft = (nextId: string) => {
    const next = draftCacheRef.current.get(nextId) || '';
    try {
      const composer = runtimeRef.current?.thread?.composer;
      if (composer && typeof composer.setText === 'function') composer.setText(next);
    } catch { /* 输入框还没挂载，忽略 */ }
  };
  // 修改会话 ID 弹窗（方案 A：只改库里的值，下次请求生效）
  const [sessionIdEditing, setSessionIdEditing] = useState<{ threadId: string; title: string; value: string } | null>(null);
  // 查看首轮注入的系统提示词
  const [systemPromptView, setSystemPromptView] = useState<{ threadId: string; title: string } | null>(null);
  // 切换模型确认（有历史消息时需要先把历史压缩发给新模型）
  const [pendingModelSwitch, setPendingModelSwitch] = useState<Config | null>(null);
  // 主进程请求日志（DevTools 里看不到）
  const [requestLogOpen, setRequestLogOpen] = useState(false);
  
  // 消息状态
  const [messages, setMessages] = useState<Msg[]>([]);
  // 正在后台运行的会话（可能同时多个）；当前会话是否在跑由它派生
  const [runningSessions, setRunningSessions] = useState<string[]>([]);
  const isRunning = runningSessions.includes(currentThreadId);
  // [261126-q7mxk2-cuko-message-queue] 当前会话的排队消息（主进程推送）；提示 5 秒后自动消失
  const [queueSnap, setQueueSnap] = useState<CukoQueueView>(EMPTY_QUEUE);
  const [queueNotice, setQueueNotice] = useState('');
  // [261127-w3pd8n-cuko-default-workspace] 没选项目目录时的弹窗；当前会话实际的项目目录（队列接口里同步判断用）
  const [wsPrompt, setWsPrompt] = useState<{ defaultDir: string; loadError?: string | undefined } | null>(null);
  const currentProjectDirRef = useRef('');
  // [261127-w3pd8n] 没有可用模型时的弹窗；当前模型的问题（空串 = 没问题，队列接口里同步判断用）
  const [modelPrompt, setModelPrompt] = useState<{ reason: string; detail?: string | undefined } | null>(null);
  const modelProblemRef = useRef('');
  const boundDirRef = useRef<{ sid: string; dir: string } | null>(null);
  const wsPromptRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!queueNotice) return;
    const t = setTimeout(() => setQueueNotice(''), 5000);
    return () => clearTimeout(t);
  }, [queueNotice]);

  // 工作区状态
  // 工作区状态（持久化）
  const [workspaces, setWorkspaces] = useState<Array<{ path: string; name: string; archived?: number }>>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<{ path: string; name: string } | null>(null);

  const loadWorkspaces = async () => {
    try {
      const list = await (window.cukoAPI as any).listWorkspaces();
      setWorkspaces(list);
      const activePath = await (window.cukoAPI as any).getActiveWorkspace();
      if (activePath) {
        const found = list.find((w: any) => w.path === activePath);
        if (found) { setActiveWorkspace(found); return; }
      }
      if (list.length > 0) setActiveWorkspace(list[0]);
    } catch (e) { console.error('加载工作区失败', e); }
  };

  const handleSelectWorkspace = async (ws: { path: string; name: string }) => {
    setActiveWorkspace(ws);
    try {
      await (window.cukoAPI as any).setActiveWorkspace(ws.path);
      // 同步把当前会话迁移到所选工作区（持久化），否则左侧树仍显示在旧项目下
      const tid = currentThreadIdRef.current;
      if (tid) {
        await (window.cukoAPI as any).updateSessionProject(tid, ws.path);
        await refreshThreads();
      }
    } catch (e) { console.error(e); }
  };

  const handleAddWorkspace = async () => {
    try {
      const res = await (window.cukoAPI as any).selectDirectory();
      if (!res.success || !res.dir) return;
      const parts = String(res.dir).replace(/[\\/]+$/, '').split(/[\\/]/);
      const name = parts[parts.length - 1] || res.dir;
      const added = await (window.cukoAPI as any).addWorkspace(res.dir, name);
      if (added && added.success === false) throw new Error(added.error || '写入工作区失败');
      // 与「选择已有工作区」走同一条路：设为当前 + 把当前会话迁到新工作区 + 刷新左侧
      const list = await (window.cukoAPI as any).listWorkspaces();
      setWorkspaces(list);
      const ws = list.find((w: any) => w.path === res.dir) || { path: res.dir, name };
      await handleSelectWorkspace(ws);
    } catch (e) { console.error('选择目录失败', e); }
  };

  const handleOpenWorkspaceFolder = async (path: string) => {
    try {
      await (window.cukoAPI as any).openWorkspaceFolder(path);
    } catch (e) { console.error('打开文件夹失败', e); }
  };

  const handleArchiveWorkspace = async (path: string, archived: boolean) => {
    try {
      if (archived) await (window.cukoAPI as any).unarchiveWorkspace(path);
      else await (window.cukoAPI as any).archiveWorkspace(path);
      await loadWorkspaces();
    } catch (e) { console.error('归档工作区失败', e); }
  };

  const handleRenameWorkspace = async (path: string, name: string) => {
    try {
      await (window.cukoAPI as any).renameWorkspace(path, name);
      await loadWorkspaces();
    } catch (e) { console.error('重命名工作区失败', e); }
  };

  // 应用模型配置（无历史 / 确认切换成功后）
  const applyModelConfig = async (newConfig: Config) => {
    setConfig(newConfig);
    if (window.cukoAPI) {
      try { await window.cukoAPI.setActive(newConfig.providerId, newConfig.modelId); } catch { /* ignore */ }
    }
  };

  // [261123-q4h7tn-cuko-openai] 某个模型的生效设置（含推理档位 / 上下文窗口）
  const modelMetaOf = (c: Config): any => {
    const p = providers.find((x) => x.id === c.providerId);
    const m = p ? p.models.find((x) => x.id === c.modelId) : undefined;
    return m ? m.meta : undefined;
  };

  // [261123-q4h7tn-cuko-openai] 改推理等级：按会话保存，下一次请求生效（运行中也可以改）
  const handleEffortChange = async (id: string) => {
    setEffort(id);
    const tid = currentThreadIdRef.current;
    if (!tid || !window.cukoAPI) return;
    setThreads((prev) => prev.map((t) => (t.id === tid ? ({ ...t, reasoning_effort: id } as typeof t) : t)));
    try {
      const res = await window.cukoAPI.updateSessionEffort(tid, id);
      if (!res || !res.success) console.error('保存推理等级失败', res ? res.error : '');
    } catch (e) {
      console.error('保存推理等级失败', e);
    }
  };

  // 更新模型选择：空会话直接切；有历史消息时，只有涉及 cuko 协议才弹窗确认
  const handleConfigUpdate = async (newConfig: Config) => {
    if (!newConfig || !newConfig.providerId || !newConfig.modelId) return;
    if (newConfig.providerId === config.providerId && newConfig.modelId === config.modelId) return;
    // [261202-k7m2qd] 只有 cuko 协议需要历史压缩确认：
    // - cuko 走 capy 设备隧道，会话状态在服务端，切模型时要「重建上下文」
    // - openai / anthropic 是无状态 API，每次请求天然带完整历史，直接切即可
    // 触发条件：当前或目标任一为 cuko（进出 cuko 都需要提示用户）
    const currentProtocol = providers.find((p) => p.id === config.providerId)?.protocol;
    const targetProtocol = providers.find((p) => p.id === newConfig.providerId)?.protocol;
    const involvesCuko = currentProtocol === 'cuko' || targetProtocol === 'cuko';
    // 系统提示词留档不算「对话」，只有真正的消息才触发压缩确认
    if (involvesCuko && messages.some((m) => m.role !== 'system')) {
      setPendingModelSwitch(newConfig);
      return;
    }
    await applyModelConfig(newConfig);
    // [261123-q4h7tn-cuko-openai] 推理等级：新模型有同名档位就沿用，否则用新模型默认档位（主进程同样处理）
    setEffort(effectiveEffort(modelMetaOf(newConfig), effort) || null);
    if (window.cukoAPI && currentThreadId) {
      const res = await (window.cukoAPI as any).updateSessionModel(currentThreadId, newConfig.providerId, newConfig.modelId);
      if (res && res.reasoningEffort !== undefined) setEffort(res.reasoningEffort || null);
      refreshThreads();
    }
  };

  // 确认切换：压缩历史 → 发给新模型（type: compress）→ 成功后才落新绑定
  const confirmModelSwitch = async () => {
    const next = pendingModelSwitch;
    if (!next) return;
    if (!currentThreadId) {
      await applyModelConfig(next);
      setPendingModelSwitch(null);
      return;
    }
    const history = buildCompressHistory(messages as any);
    const res = await window.cukoAPI.switchModel({
      sessionId: currentThreadId,
      providerId: next.providerId,
      modelId: next.modelId,
      history,
    });
    if (!res || !res.success) throw new Error(res?.error || '切换失败');
    // 压缩请求也是一次 /v1/responses：模型返回的正文要显示出来
    const reply = res.reply;
    if (reply && (reply.content || reply.think)) {
      setMessages((prev) => (prev.some((m) => m.id === reply.id)
        ? prev
        : [...prev, {
            id: reply.id,
            role: 'assistant',
            content: reply.content,
            think: reply.think || undefined,
            usage: reply.usage,
            status: { type: 'complete', reason: 'stop' },
          } as Msg]));
    }
    await applyModelConfig(next);
    // [261123-q4h7tn-cuko-openai] 切模型后的推理等级（同名沿用，否则默认）
    setEffort(effectiveEffort(modelMetaOf(next), effort) || null);
    setPendingModelSwitch(null);
    refreshThreads();
    // 压缩回复里可能带 cuckoo 工具块：继续执行工具，并把结果发给新模型
    if (reply && res.hasToolBlocks && currentThreadId) {
      const sid = currentThreadId;
      setRunningSessions((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
      try {
        const cont = await window.cukoAPI.continueAfterSwitch({ sessionId: sid, assistantId: reply.id });
        if (!cont || !cont.success || cont.skipped) {
          setRunningSessions((prev) => prev.filter((id) => id !== sid));
          if (!cont?.success) {
            setMessages((prev) => [...prev, {
              id: crypto.randomUUID(),
              role: 'assistant',
              content: '⚠️ 工具执行启动失败: ' + (cont?.error || '未知错误'),
            } as Msg]);
          }
        }
      } catch (e: any) {
        setRunningSessions((prev) => prev.filter((id) => id !== sid));
        setMessages((prev) => [...prev, {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '⚠️ 工具执行启动失败: ' + (e?.message || '未知错误'),
        } as Msg]);
      }
    }
  };

  const handleRefreshModels = async () => {
    if (!window.cukoAPI) return;
    try {
      const res = await (window.cukoAPI as any).refreshModels();
      if (res.success) {
        const list = await window.cukoAPI.listProviders();
        setProviders(list);
        if (res.errors && res.errors.length > 0) {
          console.warn('部分模型获取失败:', res.errors);
        }
      } else {
        console.error('刷新模型失败:', res.error);
      }
    } catch (err: any) {
      console.error('刷新模型异常:', err);
    }
  };

  // [261201-m7x2qd] cuko 命令行配好 Provider 后，主进程要求打开设置页
  useEffect(() => {
    const anyApi: any = window.cukoAPI;
    if (!anyApi || typeof anyApi.onOpenSettings !== 'function') return;
    anyApi.onOpenSettings(() => setSettingsOpen(true));
  }, []);

  // 设置面板关闭时重新加载 Provider 列表
  useEffect(() => {
    if (!settingsOpen && window.cukoAPI) {
      window.cukoAPI.listProviders().then((list: any[]) => setProviders(list)).catch(() => {});
    }
  }, [settingsOpen]);

  // 初始化
  useEffect(() => {
    async function init() {
      if (!window.cukoAPI) return;
      const list = await window.cukoAPI.listProviders();
      setProviders(list);

      const active = await window.cukoAPI.getActive();
      // 账号删掉后 active 里可能还指着已经不存在的模型，启动时校验一次，
      // 否则会被当成「已配置」，自动弹窗永远不触发。
      const activeOk = !!(active && active.providerId && active.modelId
        && list.some((p: any) => p.id === active.providerId && (p.models || []).some((m: any) => m.id === active.modelId)));
      if (activeOk && active) {
        setConfig({ providerId: String(active.providerId), modelId: String(active.modelId) });
      } else if (list.length > 0 && list[0].models.length > 0) {
        const defaultConfig = { providerId: list[0].id, modelId: list[0].models[0].id };
        setConfig(defaultConfig);
        await window.cukoAPI.setActive(defaultConfig.providerId, defaultConfig.modelId);
      }
      
      await loadWorkspaces();
      refreshThreads();
    }
    init();
  }, []);

  // [261202-cedcea] 首启动一个模型都没选中时，直接把「获取免费模型」推给用户。
  // 延迟 2.5 秒是因为内置 provider 的模型目录要等账号就绪后才异步刷新。
  // 模型下拉里的「获取免费模型」按钮走模块通道，落到同一份 state
  useEffect(() => {
    const off = onCapyPanelRequest((step) => openFreePanel(step === 'capy' ? 'capy' : 'list'));
    const queued = consumeCapyPanelRequest();
    if (queued) openFreePanel(queued === 'capy' ? 'capy' : 'list');
    return off;
  }, []);

  const autoFreePrompted = useRef(false);
  useEffect(() => {
    if (autoFreePrompted.current) return;
    if (config.providerId && config.modelId) return;
    const timer = setTimeout(() => {
      if (autoFreePrompted.current) return;
      autoFreePrompted.current = true;
      openFreePanel('list');
    }, 3000);
    return () => clearTimeout(timer);
  }, [config.providerId, config.modelId]);

  // 刷新会话列表
  const refreshThreads = async () => {
    const list = await window.cukoAPI.listSessions();
    setThreads(list);
    if (list.length > 0 && !currentThreadIdRef.current) {
      switchThread(list[0].id);
    } else if (list.length === 0) {
      switchNewThread();
    }
  };

  // 切换会话
  const switchThread = async (id: string) => {
    // 切换前先保存当前会话的输入框草稿
    const prevId = currentThreadIdRef.current;
    if (prevId && prevId !== id) stashDraft(prevId);
    setThreadId(id);
    setQueueSnap(EMPTY_QUEUE);
    const [dbMsgs, runs] = await Promise.all([
      window.cukoAPI.getMessages(id),
      Promise.resolve(window.cukoAPI.getRuns?.()).catch(() => [] as any[]),
    ]);
    const loadedMsgs: Msg[] = dbMsgs.map(m => {
      // role='system'：首轮注入的系统提示词留档，原样展示（聊天页有专门的折叠块）
      if (m.role === 'system') {
        return { id: m.id, role: 'system', content: m.content } as Msg;
      }
      // content 可能是纯文本、tool-call 数组，或带附件的 `{ v:1, ... }`
      const stored = parseStoredContent(m.content, m.id);
      return {
        id: m.id,
        role: m.role as any,
        content: stored.content,
        ...(stored.attachments ? { attachments: stored.attachments } : {}),
        think: m.think || undefined,
        usage: m.usage_json ? JSON.parse(m.usage_json) : undefined,
        ...(m.role === 'assistant' ? { status: { type: 'complete' as const, reason: 'stop' } } : {}),
      };
    });
    // 该会话正在后台跑：把尚未落库的进行中消息补进列表（窗口重开 / 切回来）
    const run = (Array.isArray(runs) ? runs : []).find((r: any) => r && r.sessionId === id);
    if (run) {
      const has = (mid: string) => loadedMsgs.some((m) => m.id === mid);
      if (run.phase === 'streaming' && run.assistantId && !has(run.assistantId)) {
        loadedMsgs.push({
          id: run.assistantId,
          role: 'assistant',
          content: run.content || '',
          think: run.think || undefined,
          usage: run.usage,
          status: { type: 'running' },
        } as Msg);
      }
      if (run.toolMessageId && Array.isArray(run.toolParts) && !has(run.toolMessageId)) {
        loadedMsgs.push({
          id: run.toolMessageId,
          role: 'assistant',
          content: run.toolParts,
          status: { type: 'running' },
        } as Msg);
      }
    }
    setMessages(loadedMsgs);
    setRunningSessions((Array.isArray(runs) ? runs : []).map((r: any) => r.sessionId));
    restoreDraft(id);
    // [261126-q7mxk2-cuko-message-queue] 读取该会话的排队消息
    try {
      const q = await window.cukoAPI.queueGet(id);
      if (currentThreadIdRef.current === id) setQueueSnap(toQueueView(q));
    } catch (e) { console.error('读取队列失败', e); }
    
    // 读取该会话绑定的模型与所属工作区
    const session = threads.find(t => t.id === id) || (await window.cukoAPI.listSessions()).find(x => x.id === id);
    if (session) {
      // [261123-q4h7tn-cuko-openai] 该会话存的推理等级
      setEffort((session as any).reasoning_effort || null);
      if (session.provider_id && session.model_id) {
        setConfig({ providerId: session.provider_id, modelId: session.model_id });
      }
      // 同步输入框下方的工作区展示，避免显示上一个会话的工作区
      const dir = (session as any).project_dir || '';
      if (dir) {
        const ws = workspaces.find((w) => w.path === dir);
        setActiveWorkspace(ws || { path: dir, name: dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir });
        try { await (window.cukoAPI as any).setActiveWorkspace(dir); } catch (e) { console.error(e); }
      } else {
        setActiveWorkspace(null);
      }
    }
  };

  // 新建会话（可指定项目目录；不传则用当前 activeWorkspace）
  const switchNewThread = async (projectDir?: string, overrideProviderId?: string, overrideModelId?: string) => {
    // 新建前先保存当前会话的输入框草稿
    stashDraft(currentThreadIdRef.current);
    const newId = crypto.randomUUID();
    const targetDir = projectDir || activeWorkspace?.path || undefined;
    await (window.cukoAPI as any).createSession(newId, overrideProviderId || config.providerId || undefined, overrideModelId || config.modelId || undefined, targetDir);
    if (projectDir && projectDir !== activeWorkspace?.path) {
      const ws = workspaces.find((w) => w.path === projectDir);
      if (ws) setActiveWorkspace(ws);
      try { await (window.cukoAPI as any).setActiveWorkspace(projectDir); } catch (e) { console.error(e); }
    }
    setThreadId(newId);
    setMessages([]);
    setQueueSnap(EMPTY_QUEUE);
    // [261123-q4h7tn-cuko-openai] 新会话用模型默认档位
    setEffort(null);
    restoreDraft(newId);
    // [261202-cedcea] 带模型新建时直接落到该模型，不走「切换模型」那条会弹压缩确认的路径
    if (overrideProviderId && overrideModelId) setConfig({ providerId: overrideProviderId, modelId: overrideModelId });
    await refreshThreads();
  };

  // 删除会话
  const deleteThread = async (id: string) => {
    await window.cukoAPI.deleteSession(id);
    if (currentThreadIdRef.current === id) {
      setThreadId('');
      setMessages([]);
      setQueueSnap(EMPTY_QUEUE);
    }
    await refreshThreads();
  };

  // 重命名会话
  const renameThread = async (id: string, title: string) => {
    await window.cukoAPI.renameSession(id, title);
    await refreshThreads();
  };

  // 打开「系统提示词」弹窗
  const openSystemPrompt = (id: string) => {
    const t = threads.find((x) => x.id === id);
    setSystemPromptView({ threadId: id, title: t?.title || '未命名会话' });
  };

  // 打开「修改会话 ID」弹窗
  const openSessionIdDialog = (id: string) => {
    const t = threads.find((x) => x.id === id);
    setSessionIdEditing({
      threadId: id,
      title: t?.title || '未命名会话',
      value: t?.provider_session_id || '',
    });
  };

  // 保存 providerSessionId：只改库值，当前会话同步内存态，下一次请求生效
  const saveSessionId = async (value: string) => {
    const editing = sessionIdEditing;
    if (!editing) return;
    const res = await window.cukoAPI.updateProviderId(editing.threadId, value);
    if (res && res.success === false) throw new Error('写入数据库失败');
    setSessionIdEditing(null);
    await refreshThreads();
  };

  // 发送消息：落库用户消息 + 启动主进程后台运行；循环本身不在渲染进程
  // [261127-w3pd8n-cuko-default-workspace] 当前会话实际的项目目录：已有会话看库里的 project_dir，新会话看当前工作区
  {
    const t = currentThreadId ? threads.find((x) => x.id === currentThreadId) : undefined;
    const bound = boundDirRef.current && boundDirRef.current.sid === currentThreadId ? boundDirRef.current.dir : '';
    currentProjectDirRef.current = currentThreadId && t ? (t.project_dir || bound) : (activeWorkspace?.path || bound);
  }

  // [261127-w3pd8n] 当前选中的模型是否可用
  {
    const p = providers.find((x) => x.id === config.providerId);
    const m = p ? p.models.find((x) => x.id === config.modelId) : undefined;
    modelProblemRef.current = !providers.some((x) => Array.isArray(x.models) && x.models.length > 0)
      ? '还没有配置任何模型。'
      : (!config.providerId || !config.modelId)
        ? '当前会话还没有选择模型。'
        : !m
          ? '当前选中的模型已不存在（可能已在设置里删除）。'
          : '';
  }

  const sendNow = useCallback(async (append: AppendMessage) => {
    const text = extractText(append.content);
    const hasAttachments = Array.isArray((append as any).attachments) && (append as any).attachments.length > 0;
    if (!text && !hasAttachments) return;

    let activeThreadId = currentThreadId;
    if (!activeThreadId) {
      activeThreadId = crypto.randomUUID();
      try {
        await (window.cukoAPI as any).createSession(activeThreadId, config.providerId, config.modelId, currentProjectDirRef.current || activeWorkspace?.path || undefined);
        setThreadId(activeThreadId);
        // [261123-q4h7tn-cuko-openai] 建会话前选过的推理等级，建好后保存
        if (effort) await window.cukoAPI.updateSessionEffort(activeThreadId, effort);
        refreshThreads();
      } catch (e: any) {
        setMessages((prev) => [...prev, { role: 'assistant', content: '⚠️ 创建会话失败: ' + e.message, id: crypto.randomUUID() }]);
        return;
      }
    }

    // [261127-w3pd8n] 会话建立时还没配模型（库里模型为空）：用当前选中的模型补上，避免主进程报「尚未选择模型」
    {
      const t = threads.find((x) => x.id === activeThreadId);
      if (t && (!t.provider_id || !t.model_id) && config.providerId && config.modelId) {
        try { await window.cukoAPI.updateSessionModel(activeThreadId, config.providerId, config.modelId); } catch (e) { console.error('补绑定模型失败', e); }
      }
    }

    const userId = crypto.randomUUID();
    // 附件先落盘（消息展示用）；同一份 base64 也作为 Provider 请求内容
    // [261130-h4n8qw] 文档不复制：登记真实路径即可（模型拿到的是句柄文本）；图片仍落盘
    const fileParts: Array<{ filename: string; mimeType: string; data: string; absPath?: string }> = [];
    const appendAtts = (append as any).attachments;
    if (Array.isArray(appendAtts)) {
      for (const att of appendAtts) {
        if (!att || !Array.isArray(att.content)) continue;
        // 拿不到真实路径（粘贴的截图、拖拽的虚拟文件）就退回复制，行为与改造前一致
        const absPath = att.file ? (window.cukoAPI.getFilePath?.(att.file) || '') : '';
        for (const p of att.content) {
          if (!p) continue;
          if (p.type === 'file' && typeof p.data === 'string') {
            const mimeType = p.mimeType || att.contentType || 'application/octet-stream';
            // 优先用 send 阶段带下来的路径，其次回退到 att.file 现取
            const partAbs = String((p as any).absPath || '') || absPath;
            fileParts.push({
              filename: p.filename || att.name || 'attachment',
              mimeType,
              data: p.data,
              ...(partAbs && !mimeType.toLowerCase().startsWith('image/') ? { absPath: partAbs } : {}),
            });
          } else if (p.type === 'image' && typeof p.image === 'string') {
            const m = /^data:([^;]+);base64,(.*)$/.exec(p.image);
            if (m) fileParts.push({ filename: p.filename || 'image', mimeType: m[1], data: m[2] });
          }
        }
      }
    }

    const savedAttachments: UserAttachment[] = [];
    if (fileParts.length > 0) {
      try {
        const res = await window.cukoAPI.saveAttachments(activeThreadId, userId, fileParts);
        if (res?.success && Array.isArray(res.attachments)) {
          res.attachments.forEach((a: any, i: number) => {
            savedAttachments.push(toUserAttachment(userId, i, { filename: a.filename, mimeType: a.mimeType, data: a.path }));
          });
        } else {
          console.error('保存附件失败', res?.error || '未知错误');
        }
      } catch (e) { console.error('保存附件失败', e); }
    }

    // 有附件时 content 存 JSON（text + 附件相对路径），无附件保持纯文本以兼容历史消息
    const persistedContent = serializeUserMessage(text, savedAttachments);
    const userMsg: Msg = {
      role: 'user',
      content: text.trim() ? text : [],
      id: userId,
      ...(savedAttachments.length > 0 ? { attachments: savedAttachments } : {}),
    };
    setMessages((prev) => [...prev, userMsg]);
    setRunningSessions((prev) => (prev.includes(activeThreadId) ? prev : [...prev, activeThreadId]));
    // [261123-q4h7tn-cuko-openai] 用户消息由主进程随 startRun 落库（OpenAI 协议还要固定原文），界面不再自己保存

    // 如果当前标题是 New Chat，顺便改个名
    const currentThread = threads.find(t => t.id === activeThreadId);
    if (currentThread && currentThread.title === 'New Chat') {
      const titleSource = text.trim() || (hasAttachments ? '附件对话' : '');
      const newTitle = titleSource.slice(0, 15) + (titleSource.length > 15 ? '...' : '');
      // [261123-q4h7tn-cuko-openai] 改标题失败不影响发送：不等待，只记日志
      Promise.resolve(window.cukoAPI.renameSession(activeThreadId, newTitle))
        .then(() => refreshThreads())
        .catch((e: any) => console.error('改标题失败', e));
    }

    // Provider 请求内容：系统提示词由主进程按需注入，这里只给文本 + 附件
    // input 元素保持 text/file；用户输入 / 工具结果由主进程在请求外层标 type
    const inputParts: any[] = [];
    if (text.trim()) inputParts.push({ type: 'text', text });
    for (const p of fileParts) {
      inputParts.push({ type: 'file', filename: p.filename, mimeType: p.mimeType, data: p.data });
    }

    try {
      const runParams = { sessionId: activeThreadId, input: inputParts, userMessage: { id: userId, content: persistedContent } };
      const res = await window.cukoAPI.startRun(runParams);
      if (!res?.success) {
        setRunningSessions((prev) => prev.filter((id) => id !== activeThreadId));
        const reason = MODEL_ERROR_REASONS[String(res?.code || '')];
        if (reason) {
          // [261127-w3pd8n] 模型相关错误：撤回刚显示的用户消息、文字放回输入框，弹窗引导去设置
          setMessages((prev) => prev.filter((m) => m.id !== userId));
          try {
            const c = runtimeRef.current?.thread?.composer;
            if (c && !c.getState?.()?.text) c.setText(text);
          } catch { /* 输入框还没挂载，忽略 */ }
          setModelPrompt({ reason, detail: res?.error });
        } else {
          setMessages((prev) => [...prev, { role: 'assistant', content: '⚠️ ' + (res?.error || '启动失败'), id: crypto.randomUUID() }]);
        }
      }
    } catch (e: any) {
      setRunningSessions((prev) => prev.filter((id) => id !== activeThreadId));
      setMessages((prev) => [...prev, { role: 'assistant', content: '⚠️ ' + (e?.message || '启动失败'), id: crypto.randomUUID() }]);
    }
  }, [config, currentThreadId, threads, activeWorkspace, effort]);
  // [261126-q7mxk2-cuko-message-queue] 有队列时 assistant-ui 不直接调 onNew：空闲发送经队列接口转到 sendNow
  const onNew = sendNow;

  // 订阅主进程的运行事件：窗口重开 / 切回会话时继续追增量
  useEffect(() => {
    const api = window.cukoAPI as any;
    if (!api?.onRunEvent) return;

    const isCurrent = (sid: string) => currentThreadIdRef.current === sid;
    // [261123-q4h7tn-cuko-openai] 正处于「正在重试」提示状态的回复 id
    const retrying = new Set<string>();
    const statusOf = (status: string) =>
      status === 'cancelled'
        ? ({ type: 'incomplete', reason: 'cancelled' } as const)
        : status === 'error'
          ? ({ type: 'incomplete', reason: 'error' } as const)
          : ({ type: 'complete', reason: 'stop' } as const);

    api.onRunEvent((ev: any) => {
      if (!ev || !ev.sessionId) return;
      const sid: string = ev.sessionId;

      switch (ev.type) {
        case 'run-start': {
          setRunningSessions((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
          if (!isCurrent(sid)) break;
          setMessages((prev) => (prev.some((m) => m.id === ev.assistantId)
            ? prev
            : [...prev, { role: 'assistant', content: '', id: ev.assistantId, status: { type: 'running' } } as Msg]));
          break;
        }
        case 'delta': {
          if (!isCurrent(sid)) break;
          // [261123-q4h7tn-cuko-openai] 重试后的第一段增量：先清掉「正在重试」提示和上一次尝试的内容
          const reset = retrying.delete(ev.assistantId);
          setMessages((prev) => {
            if (!prev.some((m) => m.id === ev.assistantId)) {
              return [...prev, { role: 'assistant', content: ev.delta || '', id: ev.assistantId, status: { type: 'running' } } as Msg];
            }
            return prev.map((m) => {
              if (m.id !== ev.assistantId) return m;
              return {
                ...m,
                content: (reset ? '' : (m.content as string)) + (ev.delta || ''),
                think: ev.thinkDelta ? ((reset ? '' : (m.think || '')) + ev.thinkDelta) : (reset ? undefined : m.think),
              };
            });
          });
          break;
        }
        case 'round-complete': {
          if (!isCurrent(sid)) break;
          setMessages((prev) => prev.map((m) => (m.id === ev.assistantId
            ? {
                ...m,
                content: typeof ev.content === 'string' ? ev.content : m.content,
                think: ev.think || undefined,
                usage: ev.usage || m.usage,
                status: statusOf(ev.status),
              }
            : m)));
          break;
        }
        case 'round-retry': {
          // [261123-q4h7tn-cuko-openai] OpenAI 协议临时错误自动重试：本轮先显示重试提示
          if (!isCurrent(sid)) break;
          retrying.add(ev.assistantId);
          const notice = '⏳ 请求失败，正在重试（' + ev.attempt + '/' + ev.maxRetries + '）' + (ev.error ? '：' + String(ev.error).slice(0, 200) : '');
          setMessages((prev) => prev.map((m) => (m.id === ev.assistantId ? { ...m, content: notice, think: undefined } : m)));
          break;
        }
        case 'tool-start': {
          if (!isCurrent(sid)) break;
          setMessages((prev) => (prev.some((m) => m.id === ev.toolMessageId)
            ? prev
            : [...prev, { role: 'assistant', id: ev.toolMessageId, content: ev.parts || [], status: { type: 'running' } } as Msg]));
          break;
        }
        case 'tool-update':
        case 'tool-complete': {
          if (!isCurrent(sid)) break;
          setMessages((prev) => prev.map((m) => (m.id === ev.toolMessageId
            ? {
                ...m,
                content: ev.parts || [],
                ...(ev.type === 'tool-complete' ? { status: statusOf('complete') } : {}),
              }
            : m)));
          break;
        }
        case 'run-complete': {
          setRunningSessions((prev) => prev.filter((id) => id !== sid));
          if (ev.status === 'error' && ev.error && isCurrent(sid)) {
            if (/region_unsupported|available only in these countries/i.test(String(ev.error))) showRegionAlert(String(ev.error));
            setMessages((prev) => {
              const last = prev[prev.length - 1];
              if (last && last.role === 'assistant' && typeof last.content === 'string' && last.content.includes(ev.error)) return prev;
              return [...prev, { role: 'assistant', content: '⚠️ ' + ev.error, id: crypto.randomUUID() } as Msg];
            });
          }
          refreshThreads();
          break;
        }
        // [261126-q7mxk2-cuko-message-queue] 队列变化 / 插话与排队发出的用户消息 / 续发失败
        case 'queue-update': {
          if (!isCurrent(sid)) break;
          setQueueSnap(toQueueView(ev));
          break;
        }
        case 'user-message': {
          if (!isCurrent(sid) || !ev.messageId) break;
          const stored = parseStoredContent(ev.content, ev.messageId);
          setMessages((prev) => (prev.some((m) => m.id === ev.messageId)
            ? prev
            : [...prev, { role: 'user', id: ev.messageId, content: stored.content, ...(stored.attachments ? { attachments: stored.attachments } : {}) } as Msg]));
          break;
        }
        // [261127-w3pd8n-cuko-default-workspace] 主进程给会话绑定了默认目录：刷新工作区列表与左侧
        case 'session-project': {
          const dir = String(ev.projectDir || '');
          Promise.resolve(api.listWorkspaces())
            .then((list: any) => {
              const arr = Array.isArray(list) ? list : [];
              setWorkspaces(arr);
              if (dir && isCurrent(sid)) setActiveWorkspace(arr.find((w: any) => w.path === dir) || { path: dir, name: '默认工作区' });
            })
            .catch(() => {});
          refreshThreads();
          break;
        }
        case 'queue-error': {
          if (!isCurrent(sid)) break;
          setQueueNotice('排队消息发送失败，队列已暂停：' + (ev.error || '未知错误'));
          break;
        }
        default:
          break;
      }
    });

    // 首次挂载：订阅并把在跑的快照同步到 runningSessions（窗口刚打开时）
    Promise.resolve(api.subscribeRuns?.())
      .then((r: any) => {
        if (r && Array.isArray(r.runs)) setRunningSessions(r.runs.map((x: any) => x.sessionId));
      })
      .catch(() => {});
  }, []);

  const onCancel = useCallback(async () => {
    await window.cukoAPI.cancelRun(currentThreadIdRef.current);
  }, []);

  // [261126-q7mxk2-cuko-message-queue] 队列接口：数据来自主进程推送；空闲时的发送走原流程 sendNow，回复中交给主进程
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;
  const sendNowRef = useRef(sendNow);
  sendNowRef.current = sendNow;
  const queueAdapter = useMemo<ExternalThreadQueueAdapter>(() => {
    const toState = (x: CukoQueueItemView) => ({ id: x.id, prompt: x.text, parts: [{ type: 'text' as const, text: x.text }] });
    const report = (label: string, p: Promise<any>) => {
      Promise.resolve(p)
        .then((r: any) => { if (r && r.success === false) setQueueNotice(label + '：' + (r.error || '未知错误')); })
        .catch((e: any) => setQueueNotice(label + '：' + (e?.message || String(e))));
    };
    const add = (message: AppendMessage, lane: 'queue' | 'steer') => {
      if (!isRunningRef.current) {
        // [261127-w3pd8n] 没有可用模型：弹窗；抛错让 assistant-ui 把消息（含附件）退回输入框
        if (modelProblemRef.current) {
          setModelPrompt({ reason: modelProblemRef.current });
          throw new Error('尚未选择模型');
        }
        // [261127-w3pd8n-cuko-default-workspace] 没选项目目录：弹窗；抛错让 assistant-ui 把消息退回输入框（取消时内容保留）
        if (!currentProjectDirRef.current) {
          wsPromptRef.current();
          throw new Error('尚未选择项目目录');
        }
        void sendNowRef.current(message);
        return;
      }
      const atts = (message as any).attachments;
      if (Array.isArray(atts) && atts.length > 0) {
        // 抛错让 assistant-ui 把这条消息退回输入框
        setQueueNotice('回复中暂不支持附件排队，请等这一轮结束后再发送');
        throw new Error('回复中暂不支持附件排队');
      }
      const text = extractText(message.content);
      if (!text.trim()) return;
      const sid = currentThreadIdRef.current;
      report('加入队列失败', lane === 'steer' ? window.cukoAPI.queueSteer(sid, text) : window.cukoAPI.queueEnqueue(sid, text, 'queue'));
    };
    return {
      items: queueSnap.items.map(toState),
      steerItems: queueSnap.steerItems.map(toState),
      enqueue: (message) => add(message, 'queue'),
      // 默认不插话：回复中发送（Enter / Ctrl+Shift+Enter / 发送按钮）一律进普通排队，点排队区的 ↑ 才插话
      steer: (message) => add(message, 'queue'),
      move: (itemId, placement) => {
        const sid = currentThreadIdRef.current;
        if (!sid) return;
        // 空闲时移到插话通道 = 立即发送（停止后剩下的消息靠它手动发出）
        if (placement && placement.lane === 'steer' && !isRunningRef.current) {
          report('立即发送失败', window.cukoAPI.queueRunNow(sid, itemId));
          return;
        }
        report('移动失败', window.cukoAPI.queueMove(sid, itemId, placement));
      },
      edit: (itemId, message) => {
        const text = extractText(message.content);
        if (!text.trim()) { setQueueNotice('排队消息不能为空'); return; }
        report('修改失败', window.cukoAPI.queueEdit(currentThreadIdRef.current, itemId, text));
      },
      remove: (itemId) => {
        report('删除失败', window.cukoAPI.queueRemove(currentThreadIdRef.current, itemId));
      },
      // 停止时主进程已自己暂停队列（cancelCukoRun），这里不用再做
      __internal_notifyCancelled: () => {},
    };
  }, [queueSnap]);

  // [261126-q7mxk2-cuko-message-queue] 排队区按钮：直接调主进程接口，失败给提示
  const queueReport = (label: string, p: Promise<any>) => {
    Promise.resolve(p)
      .then((r: any) => { if (r && r.success === false) setQueueNotice(label + '：' + (r.error || '未知错误')); })
      .catch((e: any) => setQueueNotice(label + '：' + (e?.message || String(e))));
  };
  const queueDockValue: CukoQueueDockValue = {
    items: queueSnap.items,
    steerItems: queueSnap.steerItems,
    paused: queueSnap.paused,
    isRunning,
    notice: queueNotice,
    onEdit: (id, text) => {
      if (!text.trim()) { setQueueNotice('排队消息不能为空'); return; }
      queueReport('修改失败', window.cukoAPI.queueEdit(currentThreadIdRef.current, id, text));
    },
    onRemove: (id) => queueReport('删除失败', window.cukoAPI.queueRemove(currentThreadIdRef.current, id)),
    onSteer: (id) => {
      const sid = currentThreadIdRef.current;
      if (isRunningRef.current) queueReport('插话失败', window.cukoAPI.queueMove(sid, id, { lane: 'steer', insertAfter: null }));
      else queueReport('立即发送失败', window.cukoAPI.queueRunNow(sid, id));
    },
    // 取消插话：放回普通排队最前（已被发出的会失败并提示）
    onUnsteer: (id) => queueReport('取消插话失败', window.cukoAPI.queueMove(currentThreadIdRef.current, id, { lane: 'queue', insertAfter: null })),
    onDismissNotice: () => setQueueNotice(''),
  };

  // [261127-w3pd8n-cuko-default-workspace] 没选项目目录：弹窗；绑定目录后把退回输入框的消息重新发出
  const openWorkspacePrompt = () => {
    setWsPrompt({ defaultDir: '' });
    Promise.resolve(window.cukoAPI.getDefaultWorkspace())
      .then((r) => setWsPrompt((p) => (p ? (r && r.success && r.dir ? { defaultDir: r.dir } : { defaultDir: '', loadError: (r && r.error) || '找不到可写的默认目录' }) : p)))
      .catch((e: any) => setWsPrompt((p) => (p ? { defaultDir: '', loadError: e?.message || String(e) } : p)));
  };
  wsPromptRef.current = openWorkspacePrompt;
  const bindWorkspaceAndSend = async (ws: { path: string; name: string }) => {
    await handleSelectWorkspace(ws);
    boundDirRef.current = { sid: currentThreadIdRef.current, dir: ws.path };
    currentProjectDirRef.current = ws.path;
    setWsPrompt(null);
    try { runtimeRef.current?.thread?.composer?.send(); } catch (e) { console.error('重新发送失败', e); }
  };
  const addWorkspaceAndSend = async (dir: string, name: string) => {
    const added = await window.cukoAPI.addWorkspace(dir, name);
    if (added && added.success === false) throw new Error(added.error || '写入工作区失败');
    const list = await window.cukoAPI.listWorkspaces();
    setWorkspaces(list);
    await bindWorkspaceAndSend(list.find((w) => w.path === dir) || { path: dir, name });
  };
  const chooseDirAndSend = async () => {
    const res = await window.cukoAPI.selectDirectory();
    if (!res || !res.success || !res.dir) return; // 选文件夹时取消：弹窗保留
    const parts = String(res.dir).replace(/[\\/]+$/, '').split(/[\\/]/);
    await addWorkspaceAndSend(res.dir, parts[parts.length - 1] || res.dir);
  };
  const sendWithDefaultDir = async () => {
    const dir = wsPrompt?.defaultDir;
    if (!dir) throw new Error('默认目录不可用');
    await addWorkspaceAndSend(dir, '默认工作区');
  };

  // 组装 ThreadList Adapter
  const threadListAdapter: ExternalStoreThreadListAdapter = {
    threadId: currentThreadId,
    threads: threads
      .filter((t) => !t.archived)
      .map((t) => ({ id: t.id, status: 'regular' as const, threadId: t.id, title: t.title, custom: { projectDir: t.project_dir || '', providerSessionId: t.provider_session_id || '' } })),
    archivedThreads: threads
      .filter((t) => !!t.archived)
      .map((t) => ({ id: t.id, status: 'archived' as const, threadId: t.id, title: t.title, custom: { projectDir: t.project_dir || '', providerSessionId: t.provider_session_id || '' } })),
    onSwitchToThread: (id) => switchThread(id),
    onSwitchToNewThread: () => switchNewThread(),
    onRename: (id, title) => renameThread(id, title),
    onDelete: (id) => deleteThread(id),
    onArchive: async (id) => { await (window.cukoAPI as any).archiveSession(id); await refreshThreads(); },
    onUnarchive: async (id) => { await (window.cukoAPI as any).unarchiveSession(id); await refreshThreads(); },
  };

  const attachmentAdapter = useMemo(
    // [261205-r3qb6b-cuko-anthropic] Anthropic 的图片也内联发送，附件适配按 openai 处理
    () => createCukoAttachmentAdapter(() => {
      const protocol = providers.find((p) => p.id === config.providerId)?.protocol;
      return protocol === 'openai' || protocol === 'anthropic' ? 'openai' : 'cuko';
    }),
    [providers, config.providerId],
  );
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning,
    onNew,
    onCancel,
    queue: queueAdapter,
    adapters: { threadList: threadListAdapter, attachments: attachmentAdapter },
    convertMessage: (m: Msg) => {
      let content = Array.isArray(m.content) ? [...m.content] : [{ type: 'text', text: (m.content || '') as string }];
      if (m.think) content = [{ type: 'reasoning', text: m.think } as any, ...content];
      return { ...m, content, metadata: { ...(m.metadata || {}), custom: { usage: m.usage } } } as any;
    },
  });

  // 上面的 switchThread / switchNewThread 需要读输入框，runtime 在这里才创建，用 ref 桥接
  runtimeRef.current = runtime;

  // 只在进行中禁止切模型（有历史时会弹窗确认并压缩发送）
  const modelSwitchLocked = isRunning;
  // 没有配置任何模型时，模型选择器位置改成「设置模型」入口
  const hasAnyModel = providers.some((p) => Array.isArray(p.models) && p.models.length > 0);
  // 弹窗里展示的目标模型名
  const pendingSwitchTarget = pendingModelSwitch
    ? (() => {
        const provider = providers.find((p) => p.id === pendingModelSwitch.providerId);
        const model = provider?.models.find((m) => m.id === pendingModelSwitch.modelId);
        return [provider?.name, model ? (model.name || model.id) : pendingModelSwitch.modelId].filter(Boolean).join(' / ');
      })()
    : '';

  // [261123-q4h7tn-cuko-openai] 输入框插槽：模型选择器（两级菜单）与用量显示的数据
  const composerProvider = providers.find((p) => p.id === config.providerId);
  const composerModel = composerProvider ? composerProvider.models.find((m) => m.id === config.modelId) : undefined;
  let usageView: ComposerUsageView | null = null;
  if (composerProvider && (composerProvider.protocol === 'openai' || composerProvider.protocol === 'anthropic')) {
    const usages = messages.map((m) => m.usage as unknown);
    const totals = sessionCacheTotals(usages);
    const composerMeta = composerModel ? composerModel.meta : undefined;
    const tokenTotals = sessionTokenTotals(usages);
    const hitText = totals ? formatHitPercent(totals.read, totals.prompt) : null;
    usageView = {
      hitText,
      totalText: tokenTotals ? formatTokenCount(tokenTotals.total) + ' tok' : null,
      exactTotal: tokenTotals ? formatExactCount(tokenTotals.total) : '',
      detailRows: tokenTotals ? usageDetailRows(tokenTotals, hitText) : [],
      context: contextDisplay(lastPromptTokens(usages), composerMeta ? composerMeta.contextWindow : undefined),
    };
  }
  const composerExtra = (
    <div className="flex items-center gap-1">
      <WorkspaceSelector
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        onSelect={handleSelectWorkspace}
        onAdd={handleAddWorkspace}
      />
      {hasAnyModel ? (
        <ModelSelector
          providers={providers}
          config={config}
          setConfig={handleConfigUpdate}
          disabled={modelSwitchLocked}
          onRefresh={handleRefreshModels}
          effort={effort}
          onEffortChange={handleEffortChange}
          onStartFreeChat={(pid: string, mid: string) => {
            void switchNewThread(undefined, pid, mid);
          }}
        />
      ) : (
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title="先去设置里添加模型提供商"
          className="text-muted-foreground hover:bg-accent hover:text-foreground flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs transition-colors"
        >
          <SettingsIcon className="size-3.5" />
          设置模型
        </button>
      )}
    </div>
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {freePanel.open ? (
        <div
          className="text-foreground fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4"
          onClick={(e) => { if (e.target === e.currentTarget) closeFreePanel(); }}
        >
          <div role="dialog" aria-modal="true" aria-label="获取免费模型" data-ck="free-dialog" className="bg-background max-h-[85vh] w-full max-w-3xl overflow-y-auto rounded-xl border p-5 shadow-xl">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-sm font-medium">{freePanel.step === 'capy' ? 'capy' : freePanel.step === 'croli' ? 'croli' : '获取免费模型'}</h2>
              <button type="button" onClick={closeFreePanel} aria-label="关闭" className="text-muted-foreground hover:text-foreground -mt-1 -mr-1 rounded-md px-1.5 text-base leading-none">×</button>
            </div>
            {freePanel.step === 'list' ? (
              <div className="mt-4 flex flex-col gap-2">
                <button type="button" data-ck="free-capy" onClick={() => setFreePanel({ open: true, step: 'capy', msg: '' })} className="hover:bg-accent flex w-full items-center justify-between gap-3 rounded-lg border p-3 text-left transition-colors">
                  <span className="flex shrink-0 flex-col gap-0.5">
                    <span className="text-xs font-medium">capy</span>
                    <span className="text-muted-foreground text-[11px]">需要科学上网</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="text-muted-foreground truncate text-right text-[11px]">deepseek-v4.1-flash · glm-5.3-flash · particle-1</span>
                    <span className="text-muted-foreground shrink-0">›</span>
                  </span>
                </button>
                <button type="button" data-ck="free-croli" onClick={() => openFreePanel('croli')} className="hover:bg-accent flex w-full items-center justify-between gap-3 rounded-lg border p-3 text-left transition-colors">
                  <span className="flex shrink-0 flex-col gap-0.5">
                    <span className="text-xs font-medium">croli</span>
                    <span className="text-muted-foreground text-[11px]">每日可领积分</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="text-muted-foreground truncate text-right text-[11px]">gpt-5.6-luna · gpt-6.1-sol · claude-opus-5.5 · DeepSeek-V4.1-Flash · seedream-5-5</span>
                    <span className="text-muted-foreground shrink-0">›</span>
                  </span>
                </button>
                {freePanel.msg ? <div className="text-muted-foreground text-[11px]">{freePanel.msg}</div> : null}
              </div>
            ) : freePanel.step === 'capy' ? (
              <div className="mt-4 flex flex-col gap-3">
                <CapySettingsPanel
                  onStartFreeChat={(pid: string, mid: string) => { closeFreePanel(); void switchNewThread(undefined, pid, mid); }}
                  onDone={closeFreePanel}
                />
                <div className="flex justify-end">
                  <button type="button" onClick={() => setFreePanel({ open: true, step: 'list', msg: '' })} className="border-border text-foreground hover:bg-muted h-8 rounded-md border bg-transparent px-3 text-xs transition-colors">返回</button>
                </div>
              </div>
            ) : (
              <div className="mt-4 flex flex-col gap-3">
                <CroliSettingsPanel onDone={closeFreePanel} />
                <div className="flex justify-end">
                  <button type="button" onClick={() => setFreePanel({ open: true, step: 'list', msg: '' })} className="border-border text-foreground hover:bg-muted h-8 rounded-md border bg-transparent px-3 text-xs transition-colors">返回</button>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : null}
      <div className="grid h-dvh max-h-dvh grid-cols-[260px_1fr] bg-background text-foreground overflow-hidden">
        <div className="flex flex-col min-h-0 border-r bg-sidebar overflow-hidden">
          <div className="p-2 pb-0 flex flex-col gap-2">
            <button
              onClick={() => switchNewThread()}
              className="flex w-full items-center justify-center gap-1.5 rounded-md border border-border/50 bg-muted/30 px-3 py-1.5 text-sm transition-colors hover:bg-muted/60"
            >
              <span className="text-base leading-none">+</span> 新对话
            </button>
            <button
              type="button"
              data-ck="free-models-side"
              onClick={() => openFreePanel('list')}
              className="flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border/60 px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
            >
              获取免费模型
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-2">
            <SessionTree
              threads={threads}
              workspaces={workspaces}
              activeWorkspacePath={activeWorkspace?.path}
              onRenameWorkspace={handleRenameWorkspace}
              onOpenWorkspaceFolder={handleOpenWorkspaceFolder}
              onNewThreadInWorkspace={switchNewThread}
              onArchiveWorkspace={handleArchiveWorkspace}
              onEditSessionId={openSessionIdDialog}
              onViewSystemPrompt={openSystemPrompt}
              runningSessionIds={runningSessions}
            />
          </div>
          <div className="border-t p-2">
            <button
              onClick={() => setRequestLogOpen(true)}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <span className="text-muted-foreground">🧾</span> 请求日志
            </button>
            {/* [261127-w3pd8n] 打开网页版窗口（已有就聚焦） */}
            <button
              onClick={async () => {
                try {
                  const r = await window.cukoAPI.openWebWindow();
                  if (r && r.success === false) setQueueNotice('打开网页版窗口失败：' + (r.error || '未知错误'));
                } catch (e: any) {
                  setQueueNotice('打开网页版窗口失败：' + (e?.message || String(e)));
                }
              }}
              title="打开网页版 AI 窗口（DeepSeek / Claude / ChatGPT 等）"
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <span className="text-muted-foreground">🌐</span> 打开网页版窗口
            </button>
            <button onClick={() => setSettingsOpen(true)} className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-sidebar-accent hover:text-sidebar-accent-foreground">
              <span className="text-muted-foreground">⚙️</span> 设置
            </button>
          </div>
        </div>
        <div className="relative min-h-0 min-w-0 overflow-hidden">
          <ComposerSlotsContext.Provider value={{ extra: composerExtra, usage: usageView }}>
            <CukoQueueDockContext.Provider value={queueDockValue}>
              <Thread components={{
                Reasoning: CukoReasoning,
                ComposerFooter: CukoUsage,
                ComposerTop: CukoQueueDock,
                UserAttachment: CukoUserAttachment,
                virtualize: true,
                ToolFallback: CukoToolFallback,
                ComposerExtra: CukoComposerExtra,
              }} />
            </CukoQueueDockContext.Provider>
          </ComposerSlotsContext.Provider>
        </div>
      </div>
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {sessionIdEditing && (
        <SessionIdDialog
          sessionTitle={sessionIdEditing.title}
          initialValue={sessionIdEditing.value}
          onCancel={() => setSessionIdEditing(null)}
          onSave={saveSessionId}
        />
      )}
      {systemPromptView && (
        <SystemPromptDialog
          sessionId={systemPromptView.threadId}
          sessionTitle={systemPromptView.title}
          onClose={() => setSystemPromptView(null)}
        />
      )}
      {pendingModelSwitch && (
        <ModelSwitchDialog
          targetLabel={pendingSwitchTarget}
          messageCount={messages.filter((m) => m.role !== 'system').length}
          onCancel={() => setPendingModelSwitch(null)}
          onConfirm={confirmModelSwitch}
        />
      )}
      {requestLogOpen && <RequestLogDialog onClose={() => setRequestLogOpen(false)} />}
      {modelPrompt && (
        <ModelRequiredDialog
          reason={modelPrompt.reason}
          detail={modelPrompt.detail}
          onCancel={() => setModelPrompt(null)}
          onOpenSettings={() => { setModelPrompt(null); setSettingsOpen(true); }}
        />
      )}
      {wsPrompt && (
        <WorkspacePromptDialog
          defaultDir={wsPrompt.defaultDir}
          loadError={wsPrompt.loadError}
          onCancel={() => setWsPrompt(null)}
          onChooseDir={chooseDirAndSend}
          onUseDefault={sendWithDefaultDir}
        />
      )}
    </AssistantRuntimeProvider>
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<ChatApp />);
}
