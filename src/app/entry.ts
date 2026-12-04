/**
 * Cuckoo Code 主进程入口（多窗口多 profile 版）
 * 由项目根目录 main.js 薄壳加载。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import * as windowState from './window.js';
import * as profileManager from './profile.js';
import { createSessionStore } from '../session/store.js';
import { createLogicIdMap } from '../session/logic-id-map.js';
import { initDatabase, migrateLegacyData } from '../session/db.js';
import { initSettingsStore, getSetting } from './settings-store.js';
import { getProvider } from '../providers/registry.js';
import * as updater from '../updater/index.js';
import * as mcpConfig from '../mcp/config.js';
import * as mcpClient from '../mcp/client.js';
import { resolveAsset, resolveSrc } from '../infra/paths.js';

const require = createRequire(import.meta.url);
const { app, BrowserWindow, WebContentsView, Menu, dialog, screen, session, nativeTheme, ipcMain: ipcMainForProfile } = require('electron');

// ========== 控制台管道兜底（EPIPE） ==========
// 用 npm start 启动时，主进程 stdout/stderr 是 start.js 接的管道。启动器窗口被关掉后管道读端消失，
// 之后写控制台就会 EPIPE: broken pipe，被 Electron 当成未捕获异常弹窗打断使用。
// 两种失败形态都要兜：异步写失败是 emit 'error'，而 Windows 上 stdout 指向管道时是同步写、
// 写失败会**同步抛错**（堆栈落在 console.log 上），所以还要把 console 方法包一层。
for (const stream of [process.stdout, process.stderr]) {
  if (stream) stream.on('error', () => { /* 异步写失败：吞掉，日志不是关键路径 */ });
}
{
  const isBrokenPipe = (err: any): boolean => {
    const code = err && err.code;
    return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
  };
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
  const target: any = console;
  for (const method of methods) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = function (...args: any[]) {
      try {
        original.apply(console, args);
      } catch (err: any) {
        // 管道已断：日志写不出去只能放弃，绝不能让整个应用崩掉
        if (isBrokenPipe(err)) return;
        // 其它错误也不该打断业务；尽量留一条可诊断信息（写不出去就算了）
        try { process.stderr.write('[console] 输出失败: ' + String((err && err.message) || err) + String.fromCharCode(10)); } catch (_) { /* ignore */ }
      }
    };
  }
}

// ========== 持久化会话配置 ==========
const SESSION_DIR = process.env.CUCKOO_SESSION_DIR || 'cuckoo-ai-pro-session';
const USER_DATA_DIR = path.join(app.getPath('appData'), SESSION_DIR);
// app.setPath('userData', ...) 要求目标目录必须已存在，否则会抛错导致启动闪退。
// 用户首次运行或手动删除该目录时，此处负责兜底创建。
try {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
} catch (err: any) {
  console.error('[Cuckoo Code] 创建 userData 目录失败:', err.message);
}
app.setPath('userData', USER_DATA_DIR);
// 尽早初始化日志（读 log-settings.json 决定是否落盘；后续所有 console.log 都会写入）
try {
  const { initLogging } = require('./ipc/logs.js');
  initLogging();
} catch (_) { /* ignore */ }
console.log('[Cuckoo Code] Session 数据目录:', app.getPath('userData'));

// 初始化 SQLite 数据库
const globalDb = initDatabase(app.getPath('userData'));
// [261101-ym9l98] 跨窗口通用设置（主进程内存 + meta 表持久化）
initSettingsStore(globalDb);
// 注入给 tools 层（read 首行模板等需要读通用设置）
injectSettingReader((key: string) => getSetting(key));
// [261105-uw877b] 注入给 session 层（系统提示词自定义模板，按平台存 SQLite）
injectPromptSettingReader((key: string) => getSetting(key));
// 迁移老 JSON 数据
migrateLegacyData(globalDb, app.getPath('userData'));

/** 全局唯一的 logicId ↔ webId 翻译层 */
const globalLogicIdMap = createLogicIdMap(globalDb);
(global as any).__globalLogicIdMap = globalLogicIdMap;
(global as any).__globalDb = globalDb;

// 渲染进程日志输出目录（仅开发环境持久化；打包版不写日志文件）
const RENDERER_LOG_DIR = app.isPackaged
  ? null
  : path.join(app.getPath('userData'), 'wyp', 'log');
if (RENDERER_LOG_DIR) {
  fs.mkdirSync(RENDERER_LOG_DIR, { recursive: true });
  // 开发环境每次启动清空平台日志，避免无限累积（与 start.js 清空 electron.log 一致）
  try {
    for (const f of fs.readdirSync(RENDERER_LOG_DIR)) {
      if (f.endsWith('.log')) fs.writeFileSync(path.join(RENDERER_LOG_DIR, f), '', 'utf-8');
    }
  } catch (err: any) {
    console.warn('[Cuckoo Code] 清空平台日志失败:', err.message);
  }
}

import { registerIpcHandlers } from './ipc/index.js';
import { injectSessionDeps } from './ipc/session.js';
import { buildChromeUserAgent, buildUserAgentMetadata } from '../infra/user-agent.js';
import { initFeishu } from './ipc/feishu.js';
import { injectSubagentDeps, runAgent as runAgentImpl } from './subagent.js';
import { injectAgentRunner, injectSubagentChecker } from '../tools/impl/run-agent.js';
import { injectSettingReader } from '../tools/impl/read.js';
import { injectUaApplier } from '../tools/impl/browser-window-manager.js';
import { injectGoalDonePusher } from '../tools/impl/goal-done.js';
import { isSubagentWindow, pushGoalDone } from './goal.js';
import { injectSessionTitleSetter } from '../tools/impl/name-conversation.js';
import { pushUrlState } from './ipc/shell.js';
import { pushHarnessState, stopGeneration } from './ipc/harness.js';
import { injectWindowGroupDeps, requestSwitchShare } from './ipc/window-groups.js';
import { initProject } from '../session/project-context.js';
// [261105-uw877b] 系统提示词自定义模板：把通用设置读取能力注入 session 层
import { injectPromptSettingReader } from '../session/prompt-builder.js';
import * as windowGroups from './window-groups.js';

// 全局默认 UA：Electron 默认的 app.userAgentFallback 含 "Electron/x.y.z Chrome/<内核完整版>"
// 标识，与下面 view.webContents.setUserAgent() 设置的干净 Chrome UA（Chrome/<主版本>.0.0.0）
// 不一致。壳页面 / Service Worker / 部分子资源会走 fallback，暴露 Electron 标识与源内核完整版本，
// 造成"一处 Chrome 版本、一处源内核版本"的矛盾（DeepSeek / Google OAuth 判定环境异常）。
// 在 app.whenReady() 之前统一设置为干净 UA，保证所有 WebContents 一致。
app.userAgentFallback = buildChromeUserAgent();

// [261105-ua0001] UA / 客户端提示统一（CDP）
// 背景：只改 UA 字符串不够 —— 请求头 sec-ch-ua 由 Chromium 生成，Electron 的品牌列表
// 只有 Chromium（没有 "Google Chrome"）。曾经用 webRequest.onBeforeSendHeaders 改写，
// 实测**无效**（线上仍发 "Not?A_Brand";v="24", "Chromium";v="152"）。
// 唯一生效的途径是 CDP 的 Emulation.setUserAgentOverride：它会同时改 UA 字符串、
// navigator.userAgentData 与真实的 sec-ch-ua 请求头。
// 品牌列表/平台版本一律取运行时真实值（Electron 自己的 GREASE 品牌、Win11 的 19.0.0 等），
// 只补一个 "Google Chrome"，保证看起来是"装了 Chrome 的同一台机器"，而非伪造。

/** 运行时真实客户端提示（进程内只读一次，所有窗口共用） */
let cachedRuntimeHints: any = null;
/** 后台读取运行时提示只做一次 */
let hintsLoading: Promise<any> | null = null;

/** Promise 超时包装：executeJavaScript 在页面未加载完时可能永远不 settle，必须兜住 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    p,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]).catch(() => null) as Promise<T | null>;
}

/** 从任意页面读回真实 userAgentData（壳页面是 file://，属于安全上下文，可读） */
async function readRuntimeClientHints(wc: any): Promise<any> {
  if (!wc || wc.isDestroyed()) return null;
  try {
    const raw = await withTimeout(wc.executeJavaScript(
      '(async () => {' +
      '  const u = navigator.userAgentData;' +
      '  if (!u || !u.getHighEntropyValues) return null;' +
      '  const h = await u.getHighEntropyValues(["platformVersion","architecture","bitness","uaFullVersion"]);' +
      '  return { brands: u.brands, platformVersion: h.platformVersion, architecture: h.architecture, bitness: h.bitness, fullVersion: h.uaFullVersion };' +
      '})()',
      true
    ), 800);
    return raw || null;
  } catch (_) {
    return null;
  }
}

/** 读运行时客户端提示；壳页面可能还没加载完，重试几次（拿到后进程内缓存） */
async function ensureRuntimeHints(win: any): Promise<any> {
  if (cachedRuntimeHints) return cachedRuntimeHints;
  for (let i = 0; i < 8; i++) {
    const h = await readRuntimeClientHints(win && win.webContents);
    if (h && h.brands && h.brands.length) { cachedRuntimeHints = h; return h; }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** 已成功下发 override 的 webContents（避免重复下发 / 重复日志） */
const uaApplied = new WeakSet<any>();
/** 用兜底元数据下发过、等真实运行时值到位后需要重刷的 webContents */
const uaPendingRefresh = new Set<any>();

/** 用当前缓存（可能为空 → 兜底值）给某个 WebContents 下发 UA override */
async function pushUaOverride(wc: any): Promise<boolean> {
  if (!wc || wc.isDestroyed()) return false;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  } catch (err: any) {
    console.warn('[Cuckoo Code] debugger.attach 失败:', err && err.message);
    return false;
  }
  const metadata = buildUserAgentMetadata(cachedRuntimeHints || undefined);
  try {
    // 页面还没加载时 sendCommand 可能永远不返回，必须超时兜住（否则会卡住导航）
    const sent = await withTimeout(wc.debugger.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: buildChromeUserAgent(),
      userAgentMetadata: metadata,
    }), 3000);
    if (sent === null) {
      console.warn('[Cuckoo Code] UA override 超时（页面未就绪），待 dom-ready 后重试');
      return false;
    }
    uaApplied.add(wc);
    console.log('[Cuckoo Code] UA/客户端提示已统一: ' +
      metadata.brands.map((b: any) => b.brand + '/' + b.version).join(', ') +
      ' | platformVersion=' + metadata.platformVersion);
    return true;
  } catch (err: any) {
    console.warn('[Cuckoo Code] UA override 失败（退回 setUserAgent）:', err && err.message);
    return false;
  }
}

/**
 * 给某个 WebContents 打上"普通 Chrome"的 UA + 客户端提示。
 * 先用缓存/兜底值下发（不阻塞导航）；页面就绪后若还没成功会自动补一次。
 */
async function applyChromeUserAgent(wc: any, win: any): Promise<void> {
  try { wc.setUserAgent(buildChromeUserAgent()); } catch (_) { /* ignore */ }
  // 兜底开关：调试期若要占用 DevTools（debugger 只能被一方 attach），
  // 设 CUCKOO_UA_OVERRIDE=off 可跳过 CDP override（此时只剩干净的 UA 串）。
  if (process.env.CUCKOO_UA_OVERRIDE === 'off') {
    console.warn('[Cuckoo Code] CUCKOO_UA_OVERRIDE=off：跳过 UA/客户端提示 override（仅设置 UA 串）');
    return;
  }
  void pushUaOverride(wc);
  try {
    wc.on('dom-ready', () => { if (!uaApplied.has(wc)) void pushUaOverride(wc); });
  } catch (_) { /* ignore */ }
  // window.open 打开的新窗口（如 OAuth 弹窗）默认是 Electron 的指纹，
  // 这里让子窗口继承同一套 UA/客户端提示。
  try {
    wc.on('did-create-window', (child: any) => {
      try {
        if (child && child.webContents) void applyChromeUserAgent(child.webContents, win);
      } catch (_) { /* ignore */ }
    });
  } catch (_) { /* ignore */ }

  if (!cachedRuntimeHints) {
    uaPendingRefresh.add(wc);
    if (!hintsLoading) {
      hintsLoading = ensureRuntimeHints(win).then(async (h) => {
        if (!h) { console.warn('[Cuckoo Code] 未读到运行时客户端提示，使用兜底元数据'); uaPendingRefresh.clear(); return; }
        console.log('[Cuckoo Code] 已读到运行时客户端提示，按真实值重刷 UA override');
        const targets = Array.from(uaPendingRefresh);
        uaPendingRefresh.clear();
        for (const target of targets) {
          try { await pushUaOverride(target); } catch (_) { /* ignore */ }
        }
      });
    }
  }
}

// 工具创建的浏览器窗口（openBrowserWindow）也要用同一套 UA + 客户端提示：
// tools 层不能依赖 app 层，所以把上面的下发函数注入过去。
injectUaApplier((wc: any) => applyChromeUserAgent(wc, windowState.getMainWindow()));

// 退出前需要 flush 的 sessions
const sessionsToFlush = new Set<any>();

async function flushAllSessions() {
  const promises = [];
  for (const ses of sessionsToFlush) {
    promises.push(ses.flushStorageData().catch((err: any) => {
      console.error('[Cuckoo Code] 刷新 session 失败:', err.message);
    }));
  }
  await Promise.all(promises);
  console.log('[Cuckoo Code] 全部 session 数据已刷新到磁盘');
}

/**
 * 把窗口尺寸/位置夹取到"当前显示器工作区"内。
 * 防止恢复的旧尺寸超出屏幕（换小屏/改分辨率）→ 底部被裁切（状态栏看不见）。
 * @param {{x:number,y:number,width:number,height:number}} b 期望的 bounds
 * @returns 夹取后的 bounds（失败时原样返回）
 */
function clampBounds(b: any) {
  try {
    const display = screen.getDisplayMatching({ x: b.x, y: b.y, width: b.width, height: b.height });
    const wa = display.workArea; // { x, y, width, height }
    const width = Math.min(b.width, wa.width);
    const height = Math.min(b.height, wa.height);
    const x = Math.max(wa.x, Math.min(b.x, wa.x + wa.width - width));
    const y = Math.max(wa.y, Math.min(b.y, wa.y + wa.height - height));
    return { x, y, width, height };
  } catch (_) {
    return b;
  }
}

/**
 * 创建窗口（绑定指定 profile）
 * @param {object|null} profile profile 对象，null 则使用默认 profile
 */
function createWindow(profile: any) {
  const profileData = profile || profileManager.getDefaultProfile();
  const provider = getProvider(profileData.providerId) || null;
  const sessionStore = createSessionStore(profileData.id, globalDb, windowState, { logicIdMap: globalLogicIdMap });

  // [022] 彻底废除 local-xxx 临时 ID。新窗口在发第一条消息之前，没有任何会话。
  if (!sessionStore.state) sessionStore.state = {};
  sessionStore.state.currentSessionId = null;

  const hasExplicitProfile = !!profile;
  // providerId 已确定 → 直接打开；未确定 → 显示平台选择页
  const providerChosen = !!profileData.providerId;

  // 窗口大小/位置：优先用该 profile 上次记录；无记录则用默认 + 级联偏移（避免多窗口完全重叠）
  // 记录值可能超出"当前屏幕工作区"（换屏幕/分辨率变小时），导致底部（状态栏）被裁切。
  // 故恢复前夹取到当前显示器工作区内，保证整个窗口（含底部状态栏）可见。
  const savedBounds = profileData.bounds;
  const winCount = windowState.getAllWindows().length;
  const defaultBounds = savedBounds
    ? clampBounds({ x: savedBounds.x, y: savedBounds.y, width: savedBounds.width, height: savedBounds.height })
    : { x: undefined, y: undefined, width: 1280, height: 900 };
  const cascadeOffset = savedBounds ? 0 : winCount * 30;

  // 壳窗口：webContents 承载地址栏（src/ui/shell.html），AI 页面放入下方 WebContentsView
  const isMac = process.platform === 'darwin';
  const mainWindow = new BrowserWindow({
    width: defaultBounds.width,
    height: defaultBounds.height,
    // 自绘标题栏：
    //  - macOS：hiddenInset（保留左上角红绿灯，隐藏标题栏）
    //  - Windows/Linux：无边框（顶部工具栏兼任拖拽区，右上角自绘窗口按钮）
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const } : { frame: false }),
    // 最小尺寸：保证工具栏(46)+状态栏(28)+内容区都放得下（防止恢复成过小窗口导致状态栏被挤出）
    minWidth: 480,
    minHeight: 240,
    ...(defaultBounds.x !== undefined ? { x: defaultBounds.x + cascadeOffset, y: (defaultBounds.y || 0) + cascadeOffset } : {}),
    icon: resolveAsset('assets/icon.png'),
    title: 'Cuckoo Code Pro - ' + (provider ? provider.name : '未选择平台') + ' - ' + profileData.name,
    webPreferences: {
      // 壳页面 preload（只负责地址栏导航，与 AI 页面 preload 分离）
      preload: path.join(import.meta.dirname, 'shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      partition: profileData.partition, // 每个 profile 独立持久化 session
      additionalArguments: ['--cuckoo-user-data=' + app.getPath('userData'), '--cuckoo-platform=' + process.platform],
    },
  });

  // 无边框窗口：最大化时按当前显示器工作区设置 bounds，避免盖住任务栏（Windows 已知问题）
  try {
    const applyWorkArea = () => {
      if (!mainWindow.isMaximized()) return;
      const { screen } = require('electron');
      const disp = screen.getDisplayMatching(mainWindow.getBounds());
      mainWindow.setBounds(disp.workArea);
    };
    mainWindow.on('maximize', () => { try { applyWorkArea(); } catch (_) {} });
    mainWindow.on('unmaximize', () => { try { mainWindow.setBounds(mainWindow.getBounds()); } catch (_) {} });
  } catch (_) { /* ignore */ }

  // 子代理配置：序列化后经 additionalArguments 传给 bridge（供子代理窗口自识别）
  const subagentArg = profileData.subagentConfig
    ? '--cuckoo-subagent=' + encodeURIComponent(JSON.stringify(profileData.subagentConfig))
    : null;

  // AI 页面视图（复用现有 bridge preload；与壳共用 partition）
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(import.meta.dirname, '..', 'bridge', 'entry.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      partition: profileData.partition,
      backgroundThrottling: false,
      additionalArguments: subagentArg
        ? ['--cuckoo-user-data=' + app.getPath('userData'), subagentArg]
        : ['--cuckoo-user-data=' + app.getPath('userData')],
    },
  });
  mainWindow.contentView.addChildView(view);

  // ========== 插件覆盖层窗口（透明、置顶、鼠标穿透） ==========
  // 用独立 BrowserWindow（而非 WebContentsView）——因为只有 BrowserWindow 支持
  // setIgnoreMouseEvents（鼠标穿透）；WebContentsView 不支持，会拦截 AI 页面的滚轮/点击。
  // 插件 UI（如桌宠）住在这里，不注入 AI 页面；由 ctx.ui.overlay 驱动。
  let overlayWin: any = null;
  (mainWindow as any).__ckOverlayView = null;  // 兼容旧引用名（值为 overlayWin）
  (mainWindow as any).__ckEnsureOverlay = () => ensureOverlayView();
  const ensureOverlayView = (): any => {
    if (overlayWin && !overlayWin.isDestroyed()) return overlayWin;
    const ow = new BrowserWindow({
      parent: mainWindow,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,           // 不抢焦点
      show: false,
      hasShadow: false,
      webPreferences: {
        preload: path.join(import.meta.dirname, 'plugin-overlay-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        partition: profileData.partition,
        transparent: true,
        additionalArguments: ['--cuckoo-user-data=' + app.getPath('userData')],
      },
    });
    // 鼠标穿透：默认全穿透（滚轮/点击/滚动条透到 AI 页面）
    try { ow.setIgnoreMouseEvents(true, { forward: true }); } catch (_) {}
    overlayWin = ow;
    (mainWindow as any).__ckOverlayView = ow;
    // 主窗口关闭 → overlay 一起关
    mainWindow.on('closed', () => { try { if (!ow.isDestroyed()) ow.destroy(); } catch (_) {} });
    mainWindow.on('minimize', () => { try { ow.hide(); } catch (_) {} });
    mainWindow.on('restore', () => { try { ow.showInactive(); } catch (_) {} });
    // 挂到窗口上下文
    {
      const ctx: any = windowState.getWindowContext(mainWindow.id);
      if (ctx) { ctx.__ckEnsureOverlay = () => ensureOverlayView(); ctx.overlayView = ow; }
    }
    // 加载覆盖层页面（内联 HTML）
    ow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}*{box-sizing:border-box}</style></head><body><div id="__ck_overlay_root"></div></body></html>'
    ));
    ow.webContents.on('did-finish-load', () => {
      console.log('[Cuckoo Overlay] 页面加载完成');
      try { ow.showInactive(); } catch (_) {}
    });
    setTimeout(() => { try { (mainWindow as any).__ckLayout && (mainWindow as any).__ckLayout(); } catch (_) {} }, 50);
    return ow;
  };

  // ========== 纯净对话模式（Harness）覆盖视图（懒加载） ==========
  // 承载类 Codex 的纯净对话 UI，默认隐藏；按 Ctrl+Shift+H 或 IPC 切换。
  // AI 网页（view）继续在后台运行，仅被遮挡。
  // 懒加载：首次进入纯净模式才创建 WebContentsView，避免"从不使用纯净模式"的窗口
  // 也常驻一个渲染进程、并提前加载 1486 行页面（降内存/启动开销）。
  let harnessView: any = null;
  (mainWindow as any).__ckHarnessView = null;
  (mainWindow as any).__ckHarnessVisible = false; // 默认网页模式，Ctrl+Shift+H 进入纯净模式

  const ensureHarnessView = (): any => {
    if (harnessView && !harnessView.webContents.isDestroyed()) return harnessView;
    const hv = new WebContentsView({
      webPreferences: {
        preload: path.join(import.meta.dirname, 'harness-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        partition: profileData.partition,
        additionalArguments: ['--cuckoo-user-data=' + app.getPath('userData')],
      },
    });
    mainWindow.contentView.addChildView(hv);
    // harness 页面加载前的底色：跟随系统深浅色（对齐设计规范，加载后由页面 CSS 接管）
    // 透明：让 harness 透出下面的壳页面（壁纸/背景）
    hv.setBackgroundColor('#00000000');
    hv.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    harnessView = hv;
    (mainWindow as any).__ckHarnessView = hv;
    // 挂到窗口上下文，供 harness IPC 查找
    {
      const ctx: any = windowState.getWindowContext(mainWindow.id);
      if (ctx) ctx.harnessView = hv;
    }
    // 加载 harness 页面
    hv.webContents.loadFile(resolveSrc('ui/harness.html'));
    hv.webContents.on('did-finish-load', () => {
      console.log('[Cuckoo Harness] 页面加载完成');
      try { notifyHarnessSession(view.webContents.getURL()); } catch (_) {}
    });
    hv.webContents.on('did-fail-load', (_e: any, code: any, desc: any) => {
      console.error('[Cuckoo Harness] 页面加载失败: ' + code + ' ' + desc);
    });
    hv.webContents.on('console-message', (_e: any, _l: any, msg: any) => {
      console.log('[Harness Console] ' + msg);
    });
    // harness 页面内快捷键：Ctrl+R 重载页面（加载最新 HTML，无需重启）
    hv.webContents.on('before-input-event', (_event: any, input: any) => {
      if (input.control && !input.shift && (input.key === 'r' || input.key === 'R')) {
        hv.webContents.reloadIgnoringCache();
      }
    });
    return hv;
  };

  // 布局：AI 页面占地址栏下方、Cuckoo 侧边栏右侧区域。
  // 侧边栏可收起（收起时 x=0，AI 页面铺满）。
  const TOOLBAR_HEIGHT = 46; // 地址栏 46（与 shell.css .toolbar height 保持一致）
  const STATUS_HEIGHT = 28;  // 底部状态条（当前上下文 token，与 shell.css .statusbar 一致）
  const SIDEBAR_WIDTH = 320;      // 左侧 Cuckoo 侧边栏展开宽度
  const SIDEBAR_COLLAPSED = 46;   // 收起时仅保留图标栏
  // 平台未选择时：整个侧边栏隐藏 + 地址栏也隐藏（AI 页面从顶部铺满）
  (mainWindow as any).__ckSidebarWidth = providerChosen ? SIDEBAR_COLLAPSED : 0;
  (mainWindow as any).__ckToolbarHeight = providerChosen ? TOOLBAR_HEIGHT : 0;
  const layoutView = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const sbw = (mainWindow as any).__ckSidebarWidth ?? SIDEBAR_WIDTH;
    const tbh = (mainWindow as any).__ckToolbarHeight ?? TOOLBAR_HEIGHT;
    // 用壳页面上报的真实可视尺寸（getContentSize 在 Windows 上会多算菜单栏高度，
    // 导致 AI view 盖住底部状态栏）。上报值优先，未上报时回退 getContentSize。
    const [cw, ch] = mainWindow.getContentSize();
    const w = (mainWindow as any).__ckShellWidth || cw;
    const h = (mainWindow as any).__ckShellHeight || ch;
    // AI view 可见性（P3：点"插件"等主面板时，隐藏 AI view 让壳页面主区域露出来）
    if ((mainWindow as any).__ckAiViewVisible === false) {
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    } else {
      view.setBounds({
        x: sbw, y: tbh,
        width: Math.max(0, w - sbw),
        height: Math.max(0, h - tbh - STATUS_HEIGHT),
      });
    }
    // overlay（独立 BrowserWindow）覆盖整个"网页区域" —— 用屏幕坐标
    const ov = (mainWindow as any).__ckOverlayView;
    if (ov && !ov.isDestroyed()) {
      const cb = mainWindow.getContentBounds();  // 窗口内容区在屏幕上的位置
      ov.setBounds({
        x: cb.x + sbw, y: cb.y + tbh,
        width: Math.max(0, w - sbw),
        height: Math.max(0, h - tbh - STATUS_HEIGHT),
      });
    }
    // harness 覆盖整个"网页区域"（与 AI view 同位置）
    const hv = (mainWindow as any).__ckHarnessView;
    if (hv && !hv.webContents.isDestroyed()) {
      if ((mainWindow as any).__ckHarnessVisible) {
        hv.setBounds({
          x: sbw, y: tbh,
          width: Math.max(0, w - sbw),
          height: Math.max(0, h - tbh - STATUS_HEIGHT),
        });
      } else {
        hv.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      }
    }
  };
  (mainWindow as any).__ckLayout = layoutView;
  /** 设置 AI view 可见性（P3 主面板切换用） */
  (mainWindow as any).__ckSetAiViewVisible = (visible: boolean) => {
    (mainWindow as any).__ckAiViewVisible = !!visible;
    layoutView();
  };
  layoutView();
  mainWindow.on('resize', layoutView);
  mainWindow.on('move', layoutView);

  // 覆盖层：把"确保创建"挂到 windowState 的 ctx（供 IPC 调用；IPC 通过 getAllContexts 拿）
  {
    const ctx: any = windowState.getWindowContext(mainWindow.id);
    if (ctx) {
      ctx.__ckEnsureOverlay = () => ensureOverlayView();
      // 同步 overlayView 引用到 ctx（后续 ensure 创建时也会再写一次）
      Object.defineProperty(ctx, 'overlayView', {
        configurable: true,
        get() { return (mainWindow as any).__ckOverlayView; },
      });
    }
  }

  // 转发壳页面 console 到主进程日志（便于诊断插件加载 / 网络请求问题）
  mainWindow.webContents.on('console-message', (_event: any, _level: any, message: any) => {
    console.log('[Shell Console]', message);
    try {
      const { appendRendererLog } = require('./ipc/logs.js');
      appendRendererLog('shell', message);
    } catch (_) { /* ignore */ }
  });

  // 加载地址栏壳页面；壳就绪后主动推一次当前 URL 状态（避免与 view 加载竞态）
  mainWindow.loadFile(resolveSrc('ui/shell.html'));
  mainWindow.webContents.on('did-finish-load', () => {
    pushUrlState(view);
    // 平台未选择：通知壳页面隐藏侧边栏 + 项目选择器
    try { mainWindow.webContents.send('shell-platform-mode', { selecting: !providerChosen }); } catch (_) {}
  });

  // 保存 session 引用（窗口销毁后 webContents 不可访问）
  const winSession = view.webContents.session;

  // 注册窗口上下文（记录 providerId，未确定时为空字符串）
  windowState.addWindow(mainWindow, profileData.id, profileData.providerId || '', sessionStore, view, !!profileData.isSubagent);
  sessionsToFlush.add(winSession);

  // 通知 harness 当前会话已变化（用于按会话隔离历史/目标/计划）
  const notifyHarnessSession = (url: string) => {
    try {
      const c: any = windowState.getContextByWebContents(view.webContents);
      const hv = c && c.harnessView;
      if (!hv || hv.webContents.isDestroyed()) return; // 懒加载下 view 可能尚未创建
      let sid = '';
      const provider = c.providerId ? getProvider(c.providerId) : null;
      if (provider && typeof provider.extractSessionId === 'function') sid = provider.extractSessionId(url) || '';
      hv.webContents.send('harness-event', { type: 'session-changed', sessionId: sid });
    } catch (_) { /* ignore */ }
  };

  // 切换纯净模式（同窗口）：true=显示 harness，false=显示网页
  (mainWindow as any).__ckToggleHarness = (show?: boolean) => {
    if (mainWindow.isDestroyed()) return;
    const next = typeof show === 'boolean' ? show : !(mainWindow as any).__ckHarnessVisible;
    (mainWindow as any).__ckHarnessVisible = next;
    if (next) {
      // 懒加载：首次进入纯净模式才创建 harness 视图
      const hv = ensureHarnessView();
      try { hv.setVisible(true); } catch (_) {}
      // 隐藏 AI 视图（DS 页面）→ harness 透明可透出壳页面壁纸，天然对齐
      try { if (view && !view.webContents.isDestroyed()) view.setVisible(false); } catch (_) {}
      layoutView();
      if (hv && !hv.webContents.isDestroyed()) hv.webContents.focus();
    } else {
      // 切回网页模式：显式隐藏 harness（setVisible + setBounds 双保险，避免盖住工具栏）
      const hv0 = (mainWindow as any).__ckHarnessView;
      if (hv0 && !hv0.webContents.isDestroyed()) {
        try { hv0.setVisible(false); } catch (_) {}
        try { hv0.setBounds({ x: 0, y: 0, width: 0, height: 0 }); } catch (_) {}
      }
      // 恢复 AI 视图（DS 页面）
      try { if (view && !view.webContents.isDestroyed()) view.setVisible(true); } catch (_) {}
      layoutView();
    }
    // overlay 现在是独立 BrowserWindow（不是 WebContentsView），它本来就浮在主窗口之上，
    // 不会被 harnessView 盖住 —— 无需"提到顶层"。只需重新布局（同步位置）。
    try { layoutView(); } catch (_) {}
    // 注：不再向 AI 页面下发"纯净模式开关"。bridge 侧上报已不设门控
    //（门控一旦判断错就整片静默丢弃，曾导致界面空白 + 状态卡死）；
    // 主进程在没有 harness 视图时自会丢弃事件，无需 bridge 配合。
    // 通知壳页面：更新「纯净模式/原版模式」按钮
    try { mainWindow.webContents.send('shell-harness-mode', { harness: next }); } catch (_) {}
    // 通知 AI 页面（插件运行处）→ 广播 harness/change 给插件
    try { view.webContents.send('harness-mode-changed', { harness: next }); } catch (_) {}
  };

  // 更新主窗口引用
  windowState.setMainWindow(mainWindow);

  // 记录最后活跃的 profile，供下次启动恢复。
  // 子代理窗口跳过（临时 profile，不参与"上次活跃"恢复）。
  if (!profileData.isSubagent) {
    try { profileManager.setLastActiveProfileId(profileData.id); } catch (_) { /* ignore */ }
    mainWindow.on('focus', () => {
      try { profileManager.setLastActiveProfileId(profileData.id); } catch (_) { /* ignore */ }
    });
  }

  // 初始化自动更新（仅第一个窗口时初始化）
  if (windowState.getAllWindows().length === 1) {
    updater.initAutoUpdater(mainWindow);
  }

  // 转发 AI 页面 console.log 到主进程，并按平台写入独立日志文件
  view.webContents.on('console-message', (_event: any, level: any, message: any, _line: any, _sourceId: any) => {
    console.log('[Renderer Console][' + profileData.name + ']', message);
    try {
      const { appendRendererLog } = require('./ipc/logs.js');
      appendRendererLog('renderer[' + profileData.name + ']', message);
    } catch (_) { /* ignore */ }

    // 打包版不进行日志持久化（走上面 appendRendererLog）
    if (!RENDERER_LOG_DIR) return;

    // 根据当前窗口上下文确定 providerId，未确定用 default
    let providerId = profileData.providerId || 'default';
    const ctx = windowState.getContextByWebContents(view.webContents);
    if (ctx && ctx.providerId) providerId = ctx.providerId;

    const logFile = path.join(RENDERER_LOG_DIR, providerId + '.log');
    const timeIso = new Date().toISOString();
    fs.appendFileSync(logFile, '[' + timeIso + '][' + profileData.name + '] ' + message + '\n', 'utf-8');
  });

  // 恢复最大化状态（若有记录且曾最大化）
  if (savedBounds && savedBounds.maximized) {
    mainWindow.maximize();
  }

  // UA + 客户端提示：走 CDP override（唯一能真正影响 sec-ch-ua 请求头的方式）
  const lastUrl = profileData.lastUrl;
  console.log('[Cuckoo Code] 创建窗口: profile=' + profileData.id + ' providerChosen=' + providerChosen + ' lastUrl=' + (lastUrl || '(无)'));
  void (async () => {
    await applyChromeUserAgent(view.webContents, mainWindow);
    if (view.webContents.isDestroyed()) return;
    if (providerChosen && provider && lastUrl && /^https?:\/\//i.test(lastUrl)) {
      view.webContents.loadURL(lastUrl);
    } else if (providerChosen && provider) {
      // 平台已确定且存在，直接进入平台首页
      view.webContents.loadURL(provider.homeUrl);
    } else {
      // 平台未确定（或对应 provider 已缺失），显示平台选择页
      view.webContents.loadFile(resolveSrc('ui/platform-select.html'));
    }
  })();

  // 项目目录确定后，异步自动连该项目的 MCP（不阻塞导航/窗口）
  const autoConnectMcp = () => {
    try {
      const dir = (sessionStore && sessionStore.state && sessionStore.state.selectedProjectDir) || null;
      mcpClient.autoConnectForWindow(mainWindow.id, dir);
    } catch (_) {}
  };

  view.webContents.on('did-finish-load', () => {
    if (view.webContents && !view.webContents.isDestroyed()) {
      view.webContents.send('page-loaded');
      sessionStore.tryRestoreSessionFromUrl(view);
      pushUrlState(view);
      autoConnectMcp();
    }
  });

  view.webContents.on('did-navigate', (_event: any, url: string) => {
    sessionStore.handleUrlChange(url, view);
    pushUrlState(view);
    // 通知 AI 页面（overlay/看门狗）URL 已变，替代原先的渲染进程轮询
    try { view.webContents.send('cuckoo-url-changed', { url }); } catch (_) {}
    notifyHarnessSession(url);
    // 通知壳页面：网页 URL 变了 → 刷新对话列表高亮
    try { mainWindow.webContents.send('shell-web-url-changed', { url }); } catch (_) {}
    // 通知 harness 页面刷新"需初始化项目"状态（首页 ↔ 会话页）
    try { pushHarnessState(windowState.getContextByWebContents(view.webContents)); } catch (_) {}
    autoConnectMcp();
  });

  view.webContents.on('did-navigate-in-page', (_event: any, url: string) => {
    sessionStore.handleUrlChange(url, view);
    pushUrlState(view);
    // SPA 路由（pushState）变化也在此触发，替代轮询
    try { view.webContents.send('cuckoo-url-changed', { url }); } catch (_) {}
    notifyHarnessSession(url);
    try { mainWindow.webContents.send('shell-web-url-changed', { url }); } catch (_) {}
    // 通知 harness 页面刷新"需初始化项目"状态（首页 ↔ 会话页）
    try { pushHarnessState(windowState.getContextByWebContents(view.webContents)); } catch (_) {}
    autoConnectMcp();
  });

  view.webContents.on('before-input-event', (_event: any, input: any) => {
    if (input.key === 'F12') {
      view.webContents.toggleDevTools();
    }
  });

  // 关闭前记录窗口大小/位置（用 getNormalBounds 取"还原后"尺寸；closed 时窗口已销毁取不到）
  mainWindow.on('close', () => {
    if (profileData.isSubagent) return; // 子代理窗口：不记录
    try {
      if (mainWindow.isDestroyed()) return;
      const b = mainWindow.getNormalBounds();
      profileManager.setWindowBounds(profileData.id, {
        x: b.x, y: b.y, width: b.width, height: b.height,
        maximized: mainWindow.isMaximized(),
      });
      // 记录最后 URL（仅 http/https；view 可能已销毁）
      if (view && view.webContents && !view.webContents.isDestroyed()) {
        const curUrl = view.webContents.getURL();
        console.log('[Cuckoo Code] 关闭窗口记录 lastUrl: profile=' + profileData.id + ' url=' + curUrl);
        profileManager.setLastUrl(profileData.id, curUrl);
      } else {
        console.log('[Cuckoo Code] 关闭窗口：view 已销毁，跳过记录 URL (profile=' + profileData.id + ')');
      }
    } catch (_) { /* ignore */ }
  });

  mainWindow.on('closed', () => {
    sessionsToFlush.delete(winSession);
    windowState.removeWindow(mainWindow.id);
    // 释放该窗口持有的 MCP 连接引用 + 清理自动连记录
    try { mcpClient.forgetWindow(mainWindow.id); } catch (_) {}
    // 【修复渲染进程泄漏】本窗为「壳 BrowserWindow + AI 页 WebContentsView(+懒加载 harnessView)」双层结构。
    //   win.close() 只销毁壳窗口的 webContents；挂在 contentView 上的子 view 独立持有渲染进程，
    //   不会被连带销毁 → 每关一个窗口留下一个孤儿渲染进程（实测 120 任务 = 120 孤儿 + 275MB）。
    //   收口：显式 removeChildView（从壳摘除）+ webContents.close()（真正释放渲染进程）。
    //   次序：先摘除（须壳未销毁）再 close；异常吞掉，不阻断后续清理。
    try {
      if (!mainWindow.isDestroyed() && mainWindow.contentView) {
        if (view) mainWindow.contentView.removeChildView(view);
        if (harnessView) mainWindow.contentView.removeChildView(harnessView);
      }
    } catch (_) { /* ignore */ }
    for (const v of [view, harnessView]) {
      try {
        const wc = v && v.webContents;
        if (wc && !wc.isDestroyed()) wc.close();
      } catch (_) { /* ignore */ }
    }
  });

  return mainWindow.id;
}

// ========== 子代理窗口 ==========
/**
 * 创建子代理窗口（复用父窗口 partition → 免登录 + token 计入同一"窗口"）。
 * @param parentProfileId 父窗口 profile id
 * @param agentName 代理名（用于窗口标题）
 * @returns 子代理窗口的 windowId
 */
function createSubagentWindow(parentProfileId: string, agentName: string): number {
  const parent = profileManager.getProfileById(parentProfileId);
  if (!parent) throw new Error('父 profile 不存在: ' + parentProfileId);
  const sub = profileManager.createSubagentProfile(parent, agentName);
  return createWindow(sub);
}

// ========== 应用菜单 ==========
function setupAppMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '新建窗口',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            const profiles = profileManager.readProfiles();
            createWindow(profileManager.createProfile('窗口' + (profiles.length + 1), ''));
          }
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'delete', label: '删除' },
        { type: 'separator' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '导航',
      submenu: [
        {
          label: '后退',
          accelerator: 'Alt+Left',
          click: (_item: any, focusedWindow: any) => {
            const ctx = focusedWindow ? windowState.getContextByWebContents(focusedWindow.webContents) : null;
            const view = ctx ? ctx.view : null;
            if (view && view.webContents.navigationHistory.canGoBack()) {
              view.webContents.navigationHistory.goBack();
            }
          }
        },
        {
          label: '前进',
          accelerator: 'Alt+Right',
          click: (_item: any, focusedWindow: any) => {
            const ctx = focusedWindow ? windowState.getContextByWebContents(focusedWindow.webContents) : null;
            const view = ctx ? ctx.view : null;
            if (view && view.webContents.navigationHistory.canGoForward()) {
              view.webContents.navigationHistory.goForward();
            }
          }
        },
        { type: 'separator' },
        {
          label: '重新加载',
          accelerator: 'CmdOrCtrl+R',
          click: (_item: any, focusedWindow: any) => {
            const ctx = focusedWindow ? windowState.getContextByWebContents(focusedWindow.webContents) : null;
            const view = ctx ? ctx.view : null;
            if (view && view.webContents && !view.webContents.isDestroyed()) {
              view.webContents.reload();
            }
          }
        },
        {
          label: '停止加载',
          accelerator: 'Esc',
          click: (_item: any, focusedWindow: any) => {
            const ctx = focusedWindow ? windowState.getContextByWebContents(focusedWindow.webContents) : null;
            const view = ctx ? ctx.view : null;
            if (view && view.webContents && !view.webContents.isDestroyed()) {
              view.webContents.stop();
            }
          }
        },
        { type: 'separator' },
        {
          label: '主页',
          click: (_item: any, focusedWindow: any) => {
            if (!focusedWindow) return;
            const ctx = windowState.getContextByWebContents(focusedWindow.webContents);
            const view = ctx ? ctx.view : null;
            if (ctx && ctx.providerId && view && view.webContents && !view.webContents.isDestroyed()) {
              const provider = getProvider(ctx.providerId);
              if (provider) view.webContents.loadURL(provider.homeUrl);
            }
          }
        }
      ]
    },
    {
      label: '查看',
      submenu: [
        {
          label: '纯净对话模式',
          accelerator: 'CmdOrCtrl+Shift+H',
          click: (_item: any, focusedWindow: any) => {
            if (!focusedWindow) return;
            try { (focusedWindow as any).__ckToggleHarness?.(); } catch (_) {}
          }
        },
        {
          label: '重新加载界面（壳页面）',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: (_item: any, focusedWindow: any) => {
            // 刷新壳页面（左侧栏 + 状态栏），不动 AI 页面
            if (focusedWindow && focusedWindow.webContents && !focusedWindow.webContents.isDestroyed()) {
              focusedWindow.webContents.reloadIgnoringCache();
            }
          }
        },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: '开发者工具' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'front', label: '全部置于顶层' },
        { type: 'separator' },
        { role: 'close', label: '关闭窗口' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '检查更新',
          click: () => {
            updater.checkForUpdates();
          }
        },
        { type: 'separator' },
        { role: 'about', label: '关于 Cuckoo Code' }
      ]
    }
  ];
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ========== 子代理依赖注入 ==========
injectSubagentDeps({ createWindow, profileManager });
injectSessionDeps({ createWindow, profileManager });
// 给 runAgent 工具注入执行器（tools 层不依赖 app）
injectAgentRunner(async ({ agent, task, currentWindowId }: any) => {
  const ctx = windowState.getWindowContext(currentWindowId);
  if (!ctx) throw new Error('父窗口上下文不存在');
  return runAgentImpl({
    parentProfileId: ctx.profileId,
    parentWindowId: currentWindowId,
    agentName: agent.name,
    task,
    systemPrompt: agent.systemPrompt,
    tools: agent.tools,
    maxTurns: agent.maxTurns,
  });
});
// 给 runAgent 工具注入"是否子代理窗口"判定（防递归；tools 层不依赖 app）
injectSubagentChecker(isSubagentWindow);
// 给 goalDone 工具注入"推送目标完成事件"实现（tools 层不依赖 app）
injectGoalDonePusher(pushGoalDone);
// 给 nameConversation 工具注入"设置当前会话标题"实现
injectSessionTitleSetter(async ({ windowId, title }: any) => {
  const ctx = windowState.getWindowContext(windowId);
  if (!ctx || !ctx.sessionStore) return { success: false, error: '无会话上下文' };
  const r = ctx.sessionStore.setSessionTitle(String(title).trim());
  // 通知壳页面刷新工作区列表（暂存时不刷，等绑定后再刷）
  if (r && r.success && !r.pending) {
    try { if (ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send('shell-sessions-changed'); } catch (_) { /* ignore */ }
  }
  return r;
});

// ========== 窗口组探测 ==========
// 把目标窗口导航到 "首页?cuckoo-probe=1"，等其 bridge 上报探测结果。
// 返回 'ok' | 'limited' | 'timeout' | 'error'
const pendingProbes = new Map<string, { resolve: (r: string) => void; timer: any }>();

ipcMainForProfile.handle('probe-result', async (event: any, { result }: any) => {
  const ctx = windowState.getContextByWebContents(event.sender);
  if (!ctx || !ctx.win) return { success: false };
  const key = String(ctx.win.id);
  const p = pendingProbes.get(key);
  if (p) { pendingProbes.delete(key); clearTimeout(p.timer); p.resolve(result || 'error'); }
  return { success: true };
});

/** 探测指定窗口是否被限流（新开对话发"你好"） */
async function probeWindow(profileId: string): Promise<string> {
  // 打开/复用窗口
  let ctx = windowState.getWindowByProfileId(profileId);
  let windowId: number;
  if (ctx && ctx.win && !ctx.win.isDestroyed()) {
    windowId = ctx.win.id;
  } else {
    const prof = profileManager.getProfileById(profileId);
    if (!prof) return 'error';
    windowId = createWindow(prof);
    ctx = windowState.getWindowContext(windowId);
  }
  if (!ctx || !ctx.view || ctx.view.webContents.isDestroyed()) return 'error';
  const wc = ctx.view.webContents;
  const provider = ctx.providerId ? getProvider(ctx.providerId) : null;
  const homeUrl = (provider && provider.homeUrl) ? provider.homeUrl : '';
  if (!homeUrl) return 'error';
  const probeUrl = homeUrl + (homeUrl.includes('?') ? '&' : '?') + 'cuckoo-probe=1';

  return await new Promise<string>((resolve) => {
    const key = String(windowId);
    const timer = setTimeout(() => { pendingProbes.delete(key); resolve('timeout'); }, 70000);
    pendingProbes.set(key, { resolve, timer });
    try { wc.loadURL(probeUrl).catch(() => { /* did-fail 由超时兜底 */ }); }
    catch (_) { clearTimeout(timer); pendingProbes.delete(key); resolve('error'); }
  });
}

// ========== 窗口组切换编排 ==========
/** 把 fromProfileId 窗口的当前对话分享给组内下一个窗口（返回 { success, ... }） */
async function runSwitchForGroup(groupId: string, fromProfileId: string): Promise<any> {
    // 1) 找源窗口上下文
    const allCtx = windowState.getAllContexts().filter((c: any) => c.profileId === fromProfileId && !c.isSubagent);
    const cur: any = allCtx[0];
    if (!cur || !cur.win || cur.win.isDestroyed()) return { success: false, error: '源窗口不可用' };
    const curWindowId = cur.win.id;
    const curProfileId = cur.profileId;

    // 2) 校验：源窗口是否属于该组
    const group = windowGroups.getGroupByWindowId(curProfileId);
    if (!group || group.id !== groupId) {
      return { success: false, error: '当前窗口不属于该组，请先切到组内窗口' };
    }

    // 3) 停掉当前窗口的生成 + 工具调用
    try { await stopGeneration(cur); } catch (_) { /* ignore */ }

    // 4) 请求源窗口准备转移分享（清 IDB + 刷新 + 等重写 → 全量分享；复用压缩的重写逻辑）
    const share = await requestSwitchShare(curWindowId);
    if (!share || !share.ok || !share.shareId) {
      try { cur.view.webContents.send('harness-resume-retry'); } catch (_) { /* ignore */ }
      return { success: false, error: (share && share.error) || '分享失败' };
    }

    // 5) 取源窗口的项目目录
    const projectDir = (cur.sessionStore && cur.sessionStore.state && cur.sessionStore.state.selectedProjectDir) || null;

    // 6) 探测轮换：从"下一个"开始，逐个探测组内窗口，找第一个可用的
    const memberIds: string[] = Array.isArray(group.windowIds) ? group.windowIds : [];
    const startIdx = memberIds.indexOf(curProfileId);
    if (startIdx < 0) return { success: false, error: '当前窗口不在组内' };
    const probeOrder: string[] = [];
    for (let i = 1; i < memberIds.length; i++) {
      probeOrder.push(memberIds[(startIdx + i) % memberIds.length]);
    }
    if (probeOrder.length === 0) return { success: false, error: '组内没有其他窗口' };

    let nextProfileId: string | null = null;
    for (const pid of probeOrder) {
      console.log('[窗口组] 探测窗口 ' + pid + ' …');
      const pr = await probeWindow(pid);
      console.log('[窗口组] 探测结果 ' + pid + ' = ' + pr);
      if (pr === 'ok') { nextProfileId = pid; break; }
    }
    if (!nextProfileId) {
      // 全被限/超时 → 恢复源窗口的重试（切换开始时被取消了）
      try { cur.view.webContents.send('harness-resume-retry'); } catch (_) { /* ignore */ }
      return { success: false, error: '组内窗口均不可用（限流/超时），已退回重试', fallback: true };
    }

    // 7) 打开目标窗口（探测时已开/已建）
    let target = windowState.getWindowByProfileId(nextProfileId);
    let targetWindowId: number;
    if (target && target.win && !target.win.isDestroyed()) {
      targetWindowId = target.win.id;
    } else {
      const prof = profileManager.getProfileById(nextProfileId);
      if (!prof) return { success: false, error: '目标窗口不存在' };
      targetWindowId = createWindow(prof);
    }
    const tctx = windowState.getWindowContext(targetWindowId);
    if (!tctx || !tctx.view || tctx.view.webContents.isDestroyed()) {
      return { success: false, error: '目标窗口视图不可用' };
    }
    const twc = tctx.view.webContents;

    // 8) 导航到分享链接；加载完成后初始化项目
    const shareUrl = 'https://chat.deepseek.com/share/' + share.shareId;
    const onLoad = () => {
      try { twc.off('did-finish-load', onLoad); } catch (_) { /* ignore */ }
      setTimeout(async () => {
        try {
          // 指定项目目录；不追加"请继续"（isCompaction=false, extraPrompt=''）
          await initProject(false, tctx, projectDir, false, '', false);
        } catch (_) { /* ignore */ }
      }, 2500);
    };
    try { twc.on('did-finish-load', onLoad); } catch (_) { /* ignore */ }
    try { await twc.loadURL(shareUrl); } catch (err: any) {
      try { cur.view.webContents.send('harness-resume-retry'); } catch (_) { /* ignore */ }
      return { success: false, error: err.message };
    }

    // 9) 焦点切到新窗口
    try { if (tctx.win && !tctx.win.isDestroyed()) tctx.win.focus(); } catch (_) { /* ignore */ }

    // 10) 记录"最后一次继续"
    try {
      setTimeout(() => {
        const sid = (tctx.sessionStore && tctx.sessionStore.state && tctx.sessionStore.state.currentSessionId) || null;
        windowGroups.setLastContinue(groupId, nextProfileId, sid);
      }, 5000);
    } catch (_) { /* ignore */ }

    return { success: true, toProfileId: nextProfileId };
}

// 注入给 ipc 层（避免 ipc 直接依赖 entry 的 createWindow）
injectWindowGroupDeps({
  runSwitch: async (groupId: string, sender: any) => {
    const cur = (sender && windowState.getContextByWebContents(sender)) || windowState.getMainContext();
    if (!cur || !cur.win || cur.win.isDestroyed()) return { success: false, error: '无活跃窗口' };
    return runSwitchForGroup(groupId, cur.profileId);
  },
});

// ========== 限流触发自动切换 ==========
// bridge 检测到限流（429 / rate_limit）→ 上报 → 若该窗口属于某组，则触发自动切换
ipcMainForProfile.handle('rate-limit-hit', async (event: any) => {
  const ctx = windowState.getContextByWebContents(event.sender);
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return { success: false };
  const profileId = ctx.profileId;
  const group = windowGroups.getGroupByWindowId(profileId);
  if (!group) {
    console.log('[窗口组] 限流，但该窗口不在任何组，不切换');
    return { success: true, switched: false, reason: 'not-in-group' };
  }
  console.log('[窗口组] 限流触发自动切换，组=' + group.name);
  // 触发切换（复用 P2 的编排）
  try {
    const res = await runSwitchForGroup(group.id, profileId);
    return { success: true, switched: !!(res && res.success), result: res };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
});

// ========== IPC 处理器 ==========

registerIpcHandlers();

// ========== Cuko API 独立工作窗口 ==========
let cukoWindow: any = null;

function openCukoWindow(options?: { focus?: boolean }): void {
  const shouldFocus = options?.focus !== false;
  if (cukoWindow && !cukoWindow.isDestroyed()) {
    if (cukoWindow.isMinimized()) cukoWindow.restore();
    if (!cukoWindow.isVisible()) cukoWindow.showInactive();
    if (shouldFocus) {
      cukoWindow.show();
      cukoWindow.focus();
    }
    return;
  }

  const pagePath = resolveSrc('ui/cuko/built.html');
  const allowedUrl = pathToFileURL(pagePath).href;
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 760,
    minHeight: 560,
    title: 'Cuckoo Code - Cuko API',
    show: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'cuko-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      session: session.fromPartition('cuko-api'),
    },
  });

  cukoWindow = win;

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event: any, url: string) => {
    if (url !== allowedUrl) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event: any, url: string) => {
    if (url !== allowedUrl) event.preventDefault();
  });

  win.on('closed', () => {
    if (cukoWindow === win) cukoWindow = null;
  });

  // 启动自动打开时用 showInactive，避免抢走主窗口焦点
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (shouldFocus) {
      win.show();
      win.focus();
    } else {
      win.showInactive();
    }
  });

  win.loadFile(pagePath).catch((err: any) => {
    console.error('[Cuko API] 页面加载失败:', err?.message || err);
  });
}

/**
 * [261127-w3pd8n] 打开（或聚焦）Cuko 窗口；页面文件缺失或创建失败时，
 * 没有任何网页版窗口就退回打开一个，避免启动后一个窗口都看不到
 */
function openCukoOrFallback(): void {
  try {
    if (!fs.existsSync(resolveSrc('ui/cuko/built.html'))) {
      throw new Error('Cuko 页面文件不存在（是否没运行 npm run compile？）');
    }
    openCukoWindow({ focus: true });
    return;
  } catch (err: any) {
    console.error('[Cuko API] 打开失败，改为打开网页版窗口:', err?.message || err);
  }
  if (windowState.getAllWindows().length === 0) createWindow(null);
}

// [261127-w3pd8n] Cuko 窗口左下角「打开网页版窗口」：已有网页版窗口就聚焦，没有就按默认规则（上次活跃 / 第一个）打开
ipcMainForProfile.handle('cuko:open-web-window', (event: any) => {
  if (!cukoWindow || cukoWindow.isDestroyed() || event.sender !== cukoWindow.webContents) {
    return { success: false, error: 'Unauthorized sender' };
  }
  try {
    const main = windowState.getMainWindow();
    if (main && !main.isDestroyed()) {
      if (main.isMinimized()) main.restore();
      main.show();
      main.focus();
      return { success: true };
    }
    createWindow(null);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) };
  }
});

ipcMainForProfile.handle('shell-open-cuko-window', (event: any) => {
  const ctx = windowState.getContextByWebContents(event.sender);
  if (
    !ctx ||
    !ctx.win ||
    ctx.win.isDestroyed() ||
    ctx.win.webContents !== event.sender ||
    ctx.isSubagent ||
    (event.senderFrame && event.sender.mainFrame && event.senderFrame !== event.sender.mainFrame)
  ) {
    return { success: false, error: 'Unauthorized sender' };
  }

  try {
    openCukoWindow();
    return { success: true };
  } catch (err: any) {
    console.error('[Cuko API] 窗口创建失败:', err?.message || err);
    return { success: false, error: 'Failed to open Cuko API window' };
  }
});


// ========== 飞书同步（若已配置启用则自动连接）==========
try { initFeishu(); } catch (err: any) { console.error('[Feishu] 初始化失败:', err.message); }

// 覆盖层"新建窗口"按钮触发
ipcMainForProfile.handle('create-profile-window', async (_event: any, { providerId }: any = {}) => {
  const profiles = profileManager.readProfiles();
  // 不指定平台时创建"未确定平台"的 profile，窗口会显示平台选择页
  const pid = providerId || '';
  createWindow(profileManager.createProfile('窗口' + (profiles.length + 1), pid));
  return { success: true };
});

// 列出所有 profiles
ipcMainForProfile.handle('list-profiles', async () => {
  return { success: true, profiles: profileManager.readProfiles() };
});

// 删除指定 profile（会关闭其窗口）
ipcMainForProfile.handle('delete-profile', async (_event: any, { profileId }: any) => {
  if (!profileId) return { success: false, error: '缺少窗口ID' };
  // 关掉该 profile 的**全部**窗口（含子代理分身）
  const all = windowState.getAllWindowsByProfileId(profileId);
  for (const c of all) {
    if (c && c.win && !c.win.isDestroyed()) {
      c.win.close();
    }
  }
  const ok = profileManager.deleteProfile(profileId);
  return { success: ok, error: ok ? null : '窗口不存在' };
});

// 列出所有内置平台
ipcMainForProfile.handle('list-providers', async () => {
  const { getAllProviders } = await import('../providers/registry.js');
  return {
    success: true,
    providers: getAllProviders().map(p => ({
      id: p.id,
      name: p.name,
      custom: !!p._customPath,
      path: p._customPath || null,
    })),
  };
});

// 导入自定义 Provider（弹文件选择框，复制到 userData，并处理重名）
ipcMainForProfile.handle('import-provider', async (event: any, { replace = false }: any = {}) => {
  const win = windowState.getMainWindow();
  const result = dialog.showOpenDialogSync(win, {
    properties: ['openFile'],
    filters: [{ name: 'JavaScript', extensions: ['js'] }],
    title: '选择自定义 Provider 文件',
  });
  if (!result || result.length === 0) {
    return { success: false, canceled: true };
  }

  const filePath = result[0];
  const { importCustomProvider } = await import('../providers/custom/loader.js');
  try {
    const res = importCustomProvider(filePath, { replace });
    if (res.exists && !replace) {
      // 同名 provider 已存在，询问是否替换
      const confirmRes = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['取消', '替换'],
        defaultId: 0,
        cancelId: 0,
        title: 'Provider 已存在',
        message: '已导入过 id 为 "' + res.provider.id + '" 的 Provider，是否替换？',
      });
      if (confirmRes.response !== 1) {
        return { success: false, canceled: true };
      }
      // 用户确认替换，重新导入
      const finalRes = importCustomProvider(filePath, { replace: true });
      return { success: true, provider: { id: finalRes.provider.id, name: finalRes.provider.name, path: finalRes.targetPath } };
    }
    return { success: true, provider: { id: res.provider.id, name: res.provider.name, path: res.targetPath } };
  } catch (err: any) {
    return { success: false, error: '加载失败: ' + err.message };
  }
});

// 删除自定义 Provider（先检查是否有窗口在使用）
ipcMainForProfile.handle('remove-provider', async (_event: any, { path: filePath, providerId }: any) => {
  if (!filePath) return { success: false, error: '缺少文件路径' };

  // 检查是否有窗口正在使用该 provider
  const usingContexts = windowState.getAllContexts().filter(
    (ctx) => ctx.providerId === providerId
  );

  if (usingContexts.length > 0) {
    const profileNames = usingContexts
      .map((ctx) => {
        const profile = profileManager.getProfileById(ctx.profileId);
        return profile ? profile.name : ctx.profileId;
      })
      .join('、');
    return {
      success: false,
      error: '以下窗口正在使用此 Provider，请先在窗口管理中更换这些窗口的平台再删除：' + profileNames,
    };
  }

  const { removeCustomProviderPath } = await import('../providers/custom/loader.js');
  removeCustomProviderPath(filePath);
  return { success: true };
});

// 替换自定义 Provider（弹文件选择框，校验 id 一致后覆盖）
ipcMainForProfile.handle('replace-provider', async (event: any, { providerId }: any) => {
  if (!providerId) return { success: false, error: '缺少 providerId' };
  const win = windowState.getMainWindow();
  const result = dialog.showOpenDialogSync(win, {
    properties: ['openFile'],
    filters: [{ name: 'JavaScript', extensions: ['js'] }],
    title: '选择新的 Provider 文件（id 必须为 ' + providerId + '）',
  });
  if (!result || result.length === 0) {
    return { success: false, canceled: true };
  }

  const filePath = result[0];
  const { replaceCustomProvider } = await import('../providers/custom/loader.js');
  try {
    const res = replaceCustomProvider(providerId, filePath);
    return { success: true, provider: { id: res.provider.id, name: res.provider.name, path: res.targetPath } };
  } catch (err: any) {
    return { success: false, error: '替换失败: ' + err.message };
  }
});

// 用户在平台选择页选择平台后，绑定 profile 并重建窗口（partition 必须随 profile 更新）
ipcMainForProfile.handle('select-platform', async (event: any, { providerId }: any) => {
  if (!providerId) return { success: false, error: '缺少平台ID' };
  const ctx = windowState.getContextByWebContents(event.sender);
  if (!ctx) return { success: false, error: '窗口上下文不存在' };

  const provider = getProvider(providerId);
  if (!provider) return { success: false, error: '平台不存在: ' + providerId };

  // 更新该窗口 profile 的 providerId 和 partition
  const updatedProfile = profileManager.updateProfileProvider(ctx.profileId, providerId);
  if (!updatedProfile) return { success: false, error: '更新 profile 失败' };
  // 切换平台：清掉旧平台的 lastUrl，避免用旧 URL 打开新平台
  profileManager.clearLastUrl(ctx.profileId);

  // 关闭旧窗口（其 session 仍是旧 partition）
  // 注意：这里销毁最后一个窗口会触发 window-all-closed，
  // 但紧接着会 createWindow 重建，故 window-all-closed 采用延迟确认避免误退。
  console.log('[Cuckoo Code] 切换平台: ' + ctx.providerId + ' -> ' + providerId + '，重建窗口');
  const oldWin = ctx.win;
  if (oldWin && !oldWin.isDestroyed()) {
    oldWin.destroy();
  }

  // 用新 profile（含新 partition）重建窗口
  createWindow(updatedProfile);
  console.log('[Cuckoo Code] 切换平台完成，当前窗口数=' + windowState.getAllWindows().length);
  return { success: true };
});

// 设置某 profile 是否"启动时默认打开"
ipcMainForProfile.handle('set-profile-auto-open', async (_event: any, { profileId, autoOpen }: any) => {
  if (!profileId) return { success: false, error: '缺少 profileId' };
  const p = profileManager.setAutoOpen(profileId, !!autoOpen);
  if (!p) return { success: false, error: '窗口不存在' };
  return { success: true };
});

// 打开指定 profile 的窗口（若已存在则聚焦）
ipcMainForProfile.handle('open-profile-window', async (_event: any, { profileId }: any) => {
  const existing = windowState.getWindowByProfileId(profileId);
  if (existing && existing.win && !existing.win.isDestroyed()) {
    const win = existing.win;
    if (win.isMinimized()) win.restore();
    win.focus();
    return { success: true, focused: true };
  }
  const profile = profileManager.getProfileById(profileId);
  if (!profile) return { success: false, error: '窗口不存在' };
  createWindow(profile);
  return { success: true, focused: false };
});

// 更新窗口名称（提取到 DeepSeek 用户信息后）
ipcMainForProfile.handle('update-window-name', async (event: any, { displayName }: any) => {
  if (!displayName || !displayName.trim()) return { success: false };
  const ctx = windowState.getContextByWebContents(event.sender);
  if (!ctx) return { success: false, error: '窗口上下文不存在' };
  const updated = profileManager.updateProfileName(ctx.profileId, displayName);
  if (updated && ctx.win && !ctx.win.isDestroyed()) {
    ctx.win.setTitle('Cuckoo Code Pro - ' + updated.name);
  }
  return { success: !!updated, name: updated ? updated.name : null };
});

// ========== MCP 相关 IPC ==========

// 取事件来源窗口的 projectDir
function getProjectDirOfEvent(event: any): string | null {
  try {
    const ctx = windowState.getContextByWebContents(event.sender);
    return (ctx && ctx.sessionStore && ctx.sessionStore.state.selectedProjectDir) || null;
  } catch (_) { return null; }
}

// 列出所有 MCP server（含启用状态）。scope='user' 时只返回用户级（供 UI JSON 编辑框）
ipcMainForProfile.handle('list-mcp-servers', async (event: any, opts: any = {}) => {
  if (opts && opts.scope === 'user') {
    return { success: true, servers: mcpConfig.getUserServers() };
  }
  const projectDir = getProjectDirOfEvent(event);
  const servers = mcpClient.listConfiguredServers(projectDir);
  return { success: true, servers };
});

// 添加或更新 MCP server 配置（固定写用户级）
ipcMainForProfile.handle('upsert-mcp-server', async (_event: any, { server }: any) => {
  if (!server || !server.name || !server.type) {
    return { success: false, error: 'server 配置不完整（需要 name 和 type）' };
  }
  mcpConfig.upsertServer(server);
  return { success: true };
});

// 删除 MCP server
ipcMainForProfile.handle('remove-mcp-server', async (event: any, { name }: any) => {
  const projectDir = getProjectDirOfEvent(event);
  // 断开可能存在的连接
  await mcpClient.disconnectAll().catch(() => {});
  mcpConfig.removeServer(name);
  return { success: true };
});

// 启用 MCP server（连接并拉取工具）
ipcMainForProfile.handle('enable-mcp-server', async (event: any, { name }: any) => {
  try {
    const projectDir = getProjectDirOfEvent(event);
    mcpConfig.setServerEnabled(name, true, projectDir);
    await mcpClient.connectServerByName(name, projectDir, null);
    return { success: true };
  } catch (err: any) {
    console.error('[MCP] enable 失败:', err);
    return { success: false, error: err.message };
  }
});

// 禁用 MCP server（断开连接）
ipcMainForProfile.handle('disable-mcp-server', async (event: any, { name }: any) => {
  const projectDir = getProjectDirOfEvent(event);
  mcpConfig.setServerEnabled(name, false, projectDir);
  // 简单处理：断开该 server 可能存在的连接（引用清零后由空闲计时断开）
  await mcpClient.disconnectAll().catch(() => {});
  return { success: true };
});

// 获取已启用 server 的工具列表（用于注入提示词）
ipcMainForProfile.handle('get-mcp-tools', async (event: any) => {
  const projectDir = getProjectDirOfEvent(event);
  const servers = mcpClient.listConfiguredServers(projectDir);
  const tools: any[] = [];
  for (const s of servers) {
    if (!s.connected) continue;
    try {
      const list = await mcpClient.getToolsByServer(s.name, projectDir);
      for (const t of list) tools.push({ server: s.name, ...t });
    } catch (_) {}
  }
  return { success: true, tools };
});

// [261201-m7x2qd] cuko 命令行配好 Provider 后：打开设置页并聚焦
// 设置页只存在于壳窗口（shell.html）；Cuko 独立窗口没有，所以要按 URL 找，找不到就开一个默认壳窗口。
function notifyCukoProviderAdded(result: any): void {
  const payload = { tab: 'cuko-api', result };
  // 设置页在 Cuko 独立窗口里（同一个 SettingsModal 组件），优先用它
  let target: any = null;
  try {
    if (typeof cukoWindow !== 'undefined' && cukoWindow && !cukoWindow.isDestroyed()) target = cukoWindow;
  } catch { /* ignore */ }
  if (!target) {
    try { openCukoWindow({ focus: true }); } catch (err: any) {
      console.error('[cli] 打开 Cuko 窗口失败:', (err && err.message) || err);
    }
    try {
      if (typeof cukoWindow !== 'undefined' && cukoWindow && !cukoWindow.isDestroyed()) target = cukoWindow;
    } catch { /* ignore */ }
  }
  if (!target) {
    try { openCukoOrFallback(); } catch { /* ignore */ }
    return;
  }
  const send = () => {
    try { target.webContents.send('cuko-open-settings', payload); } catch { /* ignore */ }
  };
  try {
    if (target.webContents.isLoading()) target.webContents.once('did-finish-load', send);
    else send();
    // 壳页面里的 React 挂载略晚于 did-finish-load，补发一次
    setTimeout(send, 1200);
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  } catch (err: any) {
    console.error('[cli] 通知界面失败:', (err && err.message) || err);
  }
}

// ========== 单实例锁 ==========
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const mainWindow = windowState.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else {
      // [261127-w3pd8n] 没有网页版窗口（只用 Cuko 的用户）：打开 / 聚焦 Cuko 窗口
      openCukoOrFallback();
    }
  });

  app.whenReady().then(() => {
    setupAppMenu();
    // [261201-m7x2qd] cuko 命令行：本地通道 + PATH 自注册（失败只记日志，不影响启动）
    import('./cli-server.js').then((m: any) => {
      try {
        m.startCliServer({ db: globalDb, userDataDir: app.getPath('userData'), onProviderAdded: notifyCukoProviderAdded });
        console.log('[cli] 本地通道已启动');
      } catch (err: any) {
        console.error('[cli] 本地通道启动失败:', (err && err.message) || err);
      }
    }).catch((err: any) => console.error('[cli] 模块加载失败:', (err && err.message) || err));
    // [261202-cedcea] 内置模型网关：接管旧的 3100（Capy 走 /v1/responses，croli 走 /croli/v1）
    import('../gateway/index.js').then((m: any) => {
      m.startGateway({ userDataDir: app.getPath('userData'), capyDataDir: path.join(app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath(), 'cuko-api-provider-capy-data') }).then((h: any) => {
        console.log('[gateway] 已监听 127.0.0.1:' + h.port);
        // 3100 被占时端口会 +1：同步给内置免费模型 provider，避免它继续指向旧端口
        import('./ipc/cuko.js').then((c: any) => c.syncFreeProviderPort(h.port)).catch((err: any) => console.error('[cuko] 同步免费模型端口失败:', (err && err.message) || err));
      })
        .catch((err: any) => console.error('[gateway] 启动失败:', (err && err.message) || err));
    }).catch((err: any) => console.error('[gateway] 模块加载失败:', (err && err.message) || err));
    import('./cli-path.js').then((m: any) => {
      try {
        const cliDir = app.isPackaged ? path.join(process.resourcesPath, 'cli') : path.join(process.cwd(), 'resources', 'cli');
        const portable = app.isPackaged && fs.existsSync(path.join(path.dirname(process.execPath), 'portable.flag'));
        const r = m.ensureCukoOnPath({ cliDir, portable });
        if (r.action === 'added') console.log('[cli] 已把 cuko 加入 PATH:', r.target);
      } catch (err: any) {
        console.error('[cli] PATH 注册失败:', (err && err.message) || err);
      }
    }).catch(() => {});
    // [261123-q4h7tn-cuko-openai] 把库里已有的明文 API 密钥迁移成密文。
    // 幂等：已加密的跳过；系统加密不可用（如 Linux 无密钥环）时整批跳过并告警，不静默降级。
    import('./secrets.js').then((m: any) => {
      m.migratePlaintextSecrets(globalDb)
        .then((r: any) => {
          if (r.skipped) {
            console.warn('[secrets] 系统加密不可用，已跳过明文密钥迁移（密钥仍是明文存储）');
          }
        })
        .catch((e: any) => console.error('[secrets] 迁移明文密钥失败:', (e && e.message) || e));
    }).catch(() => {});
    // MCP 配置首次迁移（旧 userData/mcp.json → ~/.cuckoo/mcp.json，旧文件保留）
    try { mcpConfig.migrateLegacy(); } catch (_) { /* ignore */ }
    // 加载已启用的 Cuckoo 插件（DSH 兼容；注册其工具到全局工具表）
    import('../plugins/cuckoo-plugins/index.js').then((m: any) => {
      import('../tools/index.js').then((t: any) => {
        import('./cuckoo-host.js').then((h: any) => {
          const host = h.buildCuckooHost({ db: globalDb, logicIdMap: globalLogicIdMap, createWindow, profileManager });
          m.loadEnabledPlugins(t.registry, host).then((r: any) => {
            if (r.loaded.length || r.failed.length) {
              console.log('[Cuckoo Plugin] 已加载: ' + (r.loaded.join(' | ') || '(无)') +
                (r.failed.length ? '；失败: ' + r.failed.map((f: any) => f.id + ':' + f.error).join(' | ') : ''));
            }
            // 恢复所有待发队列（重启续跑）
            import('../plugins/dsh-compat/agents-service.js').then((ag: any) => {
              if (ag.restorePendingQueues) ag.restorePendingQueues(host);
            }).catch(() => {});
          }).catch((e: any) => console.error('[Cuckoo Plugin] 加载失败:', e && e.message));
        }).catch(() => {});
      });
    }).catch(() => {});
    // 清理子代理窗口遗留的 session 存储文件（历史 bug：子代理不需要持久化）
    try { profileManager.cleanupSubagentStores(); } catch (_) { /* ignore */ }
    // [261127-w3pd8n] 启动：
    // - 有"默认打开"的窗口：照旧打开它们，Cuko 窗口随后不抢焦点地打开
    // - 一个都没勾（含新用户）：只打开 Cuko 窗口并聚焦；Cuko 打不开再退回打开一个网页版窗口
    const autoOpen = profileManager.getAutoOpenProfiles();
    if (autoOpen.length > 0) {
      console.log('[Cuckoo Code] 启动默认打开 ' + autoOpen.length + ' 个窗口');
      for (const p of autoOpen) createWindow(p);
      setTimeout(() => {
        try {
          openCukoWindow({ focus: false });
        } catch (err: any) {
          console.error('[Cuko API] 自动打开失败:', err?.message || err);
        }
      }, 800);
    } else {
      console.log('[Cuckoo Code] 没有默认打开的窗口，只打开 Cuko API 窗口');
      openCukoOrFallback();
    }

    });
}

app.on('window-all-closed', () => {
  // 切换平台时会先销毁旧窗口（select-platform）再创建新窗口，
  // 这个间隙窗口数会短暂为 0，若直接 quit 会导致闪退。
  // 延迟确认：稍后仍无窗口才真正退出。
  setTimeout(() => {
    if (windowState.getAllWindows().length === 0) {
      app.quit();
    }
  }, 500);
});

// 退出前刷新所有 session 数据 + 断开所有 MCP 连接
let quitFlushed = false;
app.on('before-quit', (event: any) => {
  if (quitFlushed) return;
  event.preventDefault();
  quitFlushed = true;
  Promise.all([
    flushAllSessions().catch(() => {}),
    mcpClient.disconnectAll().catch(() => {}),
  ]).finally(() => {
    app.quit();
  });
});

app.on('activate', () => {
  // [261127-w3pd8n] 没有网页版窗口：打开 / 聚焦 Cuko 窗口（不再弹出选择平台页）
  if (windowState.getAllWindows().length === 0) {
    openCukoOrFallback();
  }
});
