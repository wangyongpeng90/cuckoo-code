/**
 * [261109-8ms69z-cuko-api] Cuko API IPC 处理器（整合 Provider、Session、工具执行）
 * 此文件属于 Cuko API 独立工作窗口需求，详细设计见：
 * docs/requirements/261109-8ms69z-cuko-api.md
 */

/**
 * Cuko API 独立窗口的 IPC 处理器。
 * 采用 Provider / Model 分离结构（类似 DSH 的工业级设计）。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { searchPlugins, createElectronHttpGet } from '../../plugins/index.js';
import { buildPrompt } from '../../session/prompt-builder.js';
import { jsRunner } from '../../tools/index.js';
import { pickJsResultPhrase } from '../../overlay/js-result-phrases.js';
import { nowLocalIso } from '../../infra/time.js';
import { splitPromptByH1 } from '../cuko-run-protocol.js';
import { attachmentsRoot, readAttachmentBase64, removeSessionAttachments } from '../cuko-attachments.js';
import { normalizeProtocol, joinApiUrl, parseJsonObjectParam, parseModelList, guessProtocolFromModelList, listedToApiMeta, effectiveModelMeta, resolveEffortAfterSwitch } from '../cuko-openai.js';
import { anthropicModelsFallbackUrl, anthropicUrl, buildAnthropicListHeaders, builtinAnthropicMeta, normalizeAuthMode, parseAnthropicModelList } from '../cuko-anthropic.js';
import type { AnthropicAuthMode } from '../cuko-anthropic.js';
import type { CukoProtocol } from '../cuko-openai.js';
import { connectAccount } from '../capy-account.js';
import { applyProxy, checkEgress, egressFetch, loadProxy, readSystemProxy } from '../capy-egress.js';
import { autoCheckinAll, claimClientLoginBonus, croliStatus, doCroliCheckin, fetchCroliCredits, fetchCroliOpsHome, removeCroliAccount, setCroliDataDir } from '../croli-account.js';
import { getLoginState, startCroliLogin } from '../croli-login.js';
import { setHttpTransport } from '../../gateway/backends/capy/client.js';
import { gatewayBaseUrl, setGatewayPort } from '../../gateway/endpoint.js';
import { glog } from '../../gateway/backends/capy/log.js';
import { saveProvider, refreshProviderModels, requestModelList, mergeListedModels, parseMetaText, cleanMeta, displayName } from '../cuko-provider-store.js';
import { ensureCukoOnPath, removeCukoFromPath, cliPathRegistered } from '../cli-path.js';
import type { ProtocolGuess } from '../cuko-openai.js';
import type { ListedModel } from '../cuko-openai.js';
import { getEncryptionStatus, decryptSecret, isEncryptedSecret, readProviderSecret, maskSecret, migratePlaintextSecrets } from '../secrets.js';
import {
  startCukoRun,
  cancelCukoRun,
  cancelAllCukoRuns,
  listCukoRuns,
  subscribeCukoRuns,
  switchModelWithHistory,
  continueAfterSwitch,
  listCukoRequestLogs,
  getCukoRequestLogRaw,
  clearCukoRequestLogs,
} from '../cuko-runner.js';
// [261126-q7mxk2-cuko-message-queue] 消息队列
import { cukoQueue } from '../cuko-queue.js';
// [261127-w3pd8n-cuko-default-workspace] 默认工作区
import { resolveDefaultWorkspace } from '../cuko-default-workspace.js';
import { kickCukoQueue, runQueueItemNow } from '../cuko-runner.js';
import { startBrowserLogin, getBrowserLoginStatus } from '../capy-login.js';
import { listAccounts, deleteAccount, setAccountReadyHook } from '../capy-account.js';
const require = createRequire(import.meta.url);
const { ipcMain, app } = require('electron');

function getDb() {
  return (global as any).__globalDb;
}

/** 打包版在 resources/cli，开发版在仓库的 resources/cli */
function cliInstallDir(): string {
  return app.isPackaged
    ? path.join(String(process.resourcesPath), 'cli')
    : path.join(String(process.cwd()), 'resources', 'cli');
}


// ================= [261123-q4h7tn-cuko-openai] Provider / 模型目录辅助 =================

// [261201-m7x2qd] parseMetaText / cleanMeta / displayName 已移到 cuko-provider-store.ts

/** cuko_models 行 → 界面用的模型（id / name 保持旧字段，模型选择器不受影响） */
function modelRowToUi(m: any): any {
  const apiMeta = parseMetaText(m.api_meta) || {};
  const userMeta = parseMetaText(m.user_meta) || {};
  return {
    id: m.model_id,
    name: displayName({ name: m.name, id: m.model_id }, apiMeta, userMeta),
    apiMeta,
    userMeta,
    source: m.source === 'manual' ? 'manual' : 'api',
    listed: m.listed !== 0,
    meta: effectiveModelMeta(apiMeta, userMeta),
  };
}

/** 表单里「获取可用模型」：已有模型保留用户修改、更新接口信息；新模型追加；接口没返回的标 listed=false（不写库） */
function mergeFetchedForForm(current: any[], listed: ListedModel[]): any[] {
  const byId = new Map<string, ListedModel>();
  for (const m of listed) byId.set(m.id, m);
  const out: any[] = [];
  const seen = new Set<string>();
  for (const m of current) {
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    seen.add(m.id);
    const hit = byId.get(m.id);
    if (hit) out.push({ ...m, apiMeta: cleanMeta(listedToApiMeta(hit)) || {}, listed: true });
    else out.push({ ...m, listed: m.source === 'manual' ? m.listed !== false : false });
  }
  for (const l of listed) {
    if (!seen.has(l.id)) out.push({ id: l.id, name: l.name || l.id, apiMeta: cleanMeta(listedToApiMeta(l)) || {}, userMeta: {}, source: 'api', listed: true });
  }
  return out.map((m) => {
    const apiMeta = m.apiMeta || {};
    const userMeta = m.userMeta || {};
    return { ...m, apiMeta, userMeta, name: displayName(m, apiMeta, userMeta), meta: effectiveModelMeta(apiMeta, userMeta) };
  });
}

// [261202-cedcea] capy 数据目录跟着安装目录走：打包后是 exe 同级，开发时是项目根，
// 整体可拷贝、可搬移，与旧 provider 的约定保持一致
function capyDataDir(): string {
  const base = app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath();
  return path.join(base, 'cuko-api-provider-capy-data');
}

// [261202-cedcea] 隧道只在内存里，重启后得有人去连。按账号做冷却，
// 免得每 2 秒重连一次；「刷新设备状态」走 force 强制重来。
const lastConnectAttempt = new Map<string, number>();
const CONNECT_COOLDOWN_MS = 8000;
function kickAccountConnects(force: boolean): void {
  try {
    const dir = capyDataDir();
    const now = Date.now();
    for (const account of listAccounts(dir)) {
      if (!account.device || !account.device.deviceId) continue;
      if (account.tunnel === 'ready' || account.tunnel === 'connecting') continue;
      const last = lastConnectAttempt.get(account.userId) ?? 0;
      if (!force && now - last < CONNECT_COOLDOWN_MS) continue;
      lastConnectAttempt.set(account.userId, now);
      const who = String(account.alias ?? account.userId).slice(0, 24);
      glog('conn', '开始连接 ' + who + ' 设备=' + account.device.deviceId.slice(0, 12));
      void connectAccount(dir, account.userId, (s) => glog('conn', '步骤 ' + who + ' ' + JSON.stringify(s).slice(0, 300)))
        .then((r) => glog('conn', '结果 ' + who + ' ok=' + r.ok + ' 错误=' + (r.error ?? '-')))
        .catch((e) => glog('conn', '异常 ' + who + ' ' + String(e?.message ?? e)));
    }
  } catch (e: any) { glog('conn', '扫描账号失败 ' + String(e?.message ?? e)); }
}

const FREE_PROVIDER_ID = 'cuckoo-free-api-model-cuko-api';
const FREE_PROVIDER_NAME = 'cuko-api 版免费模型';
// 进程内只自动刷一次：把加账号之前残留的裸 id 清掉，之后交给用户手动刷新
let freeRefreshedOnBoot = false;

// [261202-cedcea] croli：OpenAI 兼容协议，provider 指向本地签名代理
const CHAT_COMPLETIONS_PROVIDER_ID = 'cuckoo-free-api-model-chat-completions-api';
// [261202-k7m2qd] provider id 沿用历史值（改 id 会连带库里模型行、面板路由、网关路径），
// 协议早已切到 anthropic，显示名跟协议对齐
const CHAT_COMPLETIONS_PROVIDER_NAME = 'Anthropic Messages API 版免费模型';
// 改名前的单账号 croli provider：开机连同模型一起清掉，免得多拉里留一条没有模型的死条目
const LEGACY_CROLI_PROVIDER_ID = 'cuckoo-free-api-model-croli';
let chatCompletionsBooted = false;

function chatCompletionsProviderBase() {
  return gatewayBaseUrl() + '/chat-completions';
}

async function ensureChatCompletionsProvider() {
  const db = getDb();
  if (!db) return;
  try {
    const baseUrl = chatCompletionsProviderBase();
    const row = db.prepare('SELECT name, base_url, protocol FROM cuko_providers WHERE id = ?').get(CHAT_COMPLETIONS_PROVIDER_ID) as any;
    if (!row) {
      await saveProvider(db, { id: CHAT_COMPLETIONS_PROVIDER_ID, name: CHAT_COMPLETIONS_PROVIDER_NAME, baseUrl, protocol: 'anthropic', authMode: 'bearer', apiKey: '', models: [] });
      return;
    }
    // 名字也纳入同步：历史行还叫「Chat Completions API 版免费模型」，协议早就是 anthropic
    const nameMatches = String(row.name || '') === CHAT_COMPLETIONS_PROVIDER_NAME;
    if (String(row.base_url || '') === baseUrl && String(row.protocol || '') === 'anthropic' && nameMatches) return;
    // Cuko 只有走 Anthropic 协议才会发 thinking、也才收得到 thinking 块；地址仍指向本地签名代理
    db.prepare('UPDATE cuko_providers SET name = ?, base_url = ?, protocol = ?, auth_mode = ?, updated_at = ? WHERE id = ?')
      .run(CHAT_COMPLETIONS_PROVIDER_NAME, baseUrl, 'anthropic', 'bearer', nowLocalIso(), CHAT_COMPLETIONS_PROVIDER_ID);
  } catch (e) {
    console.warn('[cuko] 初始化 croli provider 失败：' + String((e as any)?.message ?? e));
  }
}

/**
 * [261202-cedcea] croli 的 /models 只给 id 和名字，不给能力。实测上游认 reasoning_effort、
 * 响应里回 reasoning_content，所以这里补一份档位；生图模型不补。
 */
// [261202-k7m2qd] 档位 → 上游预算（真值映射，与 Anthropic 官方档位语义一致）。
// 命中思考与否由上游 auto-router 随机决定，与预算大小无因果关系（同期"未带参数"的请求也出过思考）；
// 预算只决定「这次若出思考，给多少 token」。实测同配置连续请求结果不同，故保留 reasoningUnstable 提示。
const CHAT_COMPLETIONS_LEVELS: Array<{ id: string; value: string }> = [
  { id: 'off', value: '' },
  { id: 'minimal', value: '1024' },
  { id: 'low', value: '2048' },
  { id: 'medium', value: '8192' },
  { id: 'high', value: '16384' },
];
function applyReasoningMeta(db: any): void {
  try {
    const rows = db.prepare('SELECT model_id, api_meta FROM cuko_models WHERE provider_id = ?').all(CHAT_COMPLETIONS_PROVIDER_ID) as any[];
    const stmt = db.prepare('UPDATE cuko_models SET api_meta = ? WHERE provider_id = ? AND model_id = ?');
    for (const row of rows) {
      if (/seedream|image/i.test(String(row.model_id))) continue;
      const meta: any = parseMetaText(row.api_meta) || {};
      // [261202-cedcea] 无条件覆盖：旧版本写进来的 reasoningLevels 没有 value 字段、且默认档位是 medium，
      // 保留 meta.reasoningEnabled 的短路判断会让这些旧行永远不更新。api_meta 由本函数专管，覆盖安全。
      meta.reasoningEnabled = true;
      meta.reasoningLevels = CHAT_COMPLETIONS_LEVELS.map((l) => ({ ...l }));
      meta.defaultEffort = 'high';
      // 上游 croli 免费池思考命中不稳（auto-router 随机），UI 据此提示
      meta.reasoningUnstable = true;
      stmt.run(JSON.stringify(meta), CHAT_COMPLETIONS_PROVIDER_ID, row.model_id);
    }
  } catch (e: any) {
    console.warn('[cuko] 补 croli 思考档位失败：' + String(e?.message ?? e));
  }
}

async function refreshChatCompletionsProvider() {
  const db = getDb();
  if (!db) return;
  try {
    const row = db.prepare('SELECT base_url FROM cuko_providers WHERE id = ?').get(CHAT_COMPLETIONS_PROVIDER_ID);
    if (!row) return;
    // 先补一次：列表拉失败（网关没起来、上游抽风）时档位也不能丢
    applyReasoningMeta(db);
    const listed = (await requestModelList(String(row.base_url || chatCompletionsProviderBase()), null)).listed;
    mergeListedModels(db, CHAT_COMPLETIONS_PROVIDER_ID, listed, { prune: true });
    // 再补一次：这一轮新加进来的模型行还没有 meta
    applyReasoningMeta(db);
    console.warn('[cuko] croli 模型目录已刷新，共 ' + listed.length + ' 个');
  } catch (e) {
    console.warn('[cuko] 刷新 croli 模型失败：' + String((e as any)?.message ?? e));
  }
}

/**
 * [261202-cedcea] 打开 Cuko 窗口时保证内置免费模型 provider 存在，且地址指向本机网关。
 * 只纠正端口，不覆盖用户改过的模型与密钥。
 */
/** 改名前的 croli provider 留着会让人以为还能用：连它的模型行一起删掉。 */
function dropLegacyCroliProvider(): void {
  try {
    const db = getDb();
    if (!db) return;
    const row = db.prepare('SELECT id FROM cuko_providers WHERE id = ?').get(LEGACY_CROLI_PROVIDER_ID);
    if (!row) return;
    db.prepare('DELETE FROM cuko_models WHERE provider_id = ?').run(LEGACY_CROLI_PROVIDER_ID);
    db.prepare('DELETE FROM cuko_providers WHERE id = ?').run(LEGACY_CROLI_PROVIDER_ID);
    console.warn('[cuko] 已清理改名前的 croli provider');
  } catch { /* 清不掉不影响新条目 */ }
}

function ensureFreeProvider(): void {
  kickAccountConnects(false);
  dropLegacyCroliProvider();
  if (!chatCompletionsBooted) {
    chatCompletionsBooted = true;
    void (async () => { await ensureChatCompletionsProvider(); await refreshChatCompletionsProvider(); })();
  }
  if (!freeRefreshedOnBoot) {
    freeRefreshedOnBoot = true;
    void refreshFreeProvider();
  }
  try {
    const db = getDb();
    if (!db) return;
    const baseUrl = gatewayBaseUrl();
    const row = db.prepare('SELECT base_url, name FROM cuko_providers WHERE id = ?').get(FREE_PROVIDER_ID) as any;
    if (!row) {
      void saveProvider(db, {
        id: FREE_PROVIDER_ID,
        name: FREE_PROVIDER_NAME,
        baseUrl,
        protocol: 'cuko',
        apiKey: '',
        models: [],
      }).then(() => refreshFreeProvider()).catch(() => undefined);
      return;
    }
    if (String(row.base_url || '') === baseUrl && String(row.name || '') === FREE_PROVIDER_NAME) return;
    db.prepare('UPDATE cuko_providers SET name = ?, base_url = ?, updated_at = ? WHERE id = ?').run(FREE_PROVIDER_NAME, baseUrl, nowLocalIso(), FREE_PROVIDER_ID);
    console.warn('[cuko] 内置免费模型 provider 的地址已同步为 ' + baseUrl);
  } catch (e: any) {
    console.warn('[cuko] 初始化内置免费模型 provider 失败：' + String(e?.message ?? e));
  }
}

/**
 * 网关启动成功后由 entry 调用：把最终端口写进注册表，并立刻校验/同步内置 provider。
 * 端口要到 listen 成功才确定（3100 被占则 +1），不能只靠打开窗口时那一次 ensureFreeProvider。
 */
/** [261202-k7m2qd] 启动自动签到只排一次（多个入口都会调 syncFreeProviderPort） */
let autoCheckinBooted = false;

export function syncFreeProviderPort(port: number): void {
  if (!Number.isInteger(port) || port <= 0) return;
  setGatewayPort(port);
  freeRefreshedOnBoot = false;
  ensureFreeProvider();
  // [261202-k7m2qd] 启动后 10 秒自动签到一次：先 GET /ops/home，未签才 POST，已签的跳过
  if (!autoCheckinBooted) {
    autoCheckinBooted = true;
    setTimeout(() => { void autoCheckinAll(capyDataDir()); }, 10000);
  }
}

/** [261202-cedcea] 拉一次内置网关的模型目录，写进「Cuckoo 免费模型」这条 provider。 */
async function refreshFreeProvider(): Promise<void> {
  const db = getDb();
  if (!db) return;
  try {
    const row = db.prepare('SELECT base_url FROM cuko_providers WHERE id = ?').get(FREE_PROVIDER_ID) as any;
    if (!row) return;
    const { listed } = await requestModelList(String(row.base_url || gatewayBaseUrl()), null);
    mergeListedModels(db, FREE_PROVIDER_ID, listed, { prune: true });
    console.warn('[cuko] 已刷新内置免费模型目录，共 ' + listed.length + ' 个');
  } catch (e: any) {
    console.warn('[cuko] 刷新内置免费模型失败：' + String(e?.message ?? e));
  }
}

export function registerCukoIpc(): void {
  // ====== 市场 ======
  // [261202-cedcea] capy 数据目录跟着安装目录走：打包后是 exe 同级，开发时是项目根，
// 整体可拷贝、可搬移，与旧 provider 的约定保持一致

// [261202-cedcea] capy 账号的浏览器登录：起 Chrome，后台轮询 cookie
ipcMain.handle('cuko:capy-login-start', () => startBrowserLogin(capyDataDir()));
ipcMain.handle('cuko:capy-login-status', () => getBrowserLoginStatus());
// [261202-cedcea] 免费模型锁区，Capy 的 API 必须能从支持国家发出：注入走代理 session 的 fetch
setHttpTransport(egressFetch);
void applyProxy(capyDataDir(), loadProxy(capyDataDir()));
setCroliDataDir(capyDataDir());
ipcMain.handle('cuko:capy-proxy-get', () => ({ proxy: loadProxy(capyDataDir()), system: readSystemProxy() }));
ipcMain.handle('cuko:capy-proxy-set', async (_event: any, value: string) => {
  try {
    await applyProxy(capyDataDir(), String(value ?? ''));
    return { ok: true, proxy: loadProxy(capyDataDir()) };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  }
});
ipcMain.handle('cuko:capy-egress-check', () => checkEgress(loadProxy(capyDataDir())));
ipcMain.handle('cuko:croli-login-start', () => startCroliLogin(capyDataDir()));
ipcMain.handle('cuko:croli-login-status', () => getLoginState());
ipcMain.handle('cuko:croli-status', () => croliStatus());
ipcMain.handle('cuko:croli-credits', (_event: any, id?: string) => fetchCroliCredits(id ? String(id) : undefined, capyDataDir()));
ipcMain.handle('cuko:croli-ops-home', (_event: any, id?: string) => fetchCroliOpsHome(id ? String(id) : undefined, capyDataDir()));
ipcMain.handle('cuko:croli-claim-client-login', (_event: any, id?: string) => claimClientLoginBonus(id ? String(id) : undefined, capyDataDir()));
ipcMain.handle('cuko:croli-checkin', (_event: any, id?: string) => doCroliCheckin(id ? String(id) : undefined, capyDataDir()));
ipcMain.handle('cuko:croli-refresh', async () => {
  await ensureChatCompletionsProvider();
  await refreshChatCompletionsProvider();
  return { ok: true };
});
ipcMain.handle('cuko:croli-account-delete', (_event: any, id: string) => {
  removeCroliAccount(capyDataDir(), String(id));
  void refreshChatCompletionsProvider();
  return { ok: true };
});
ipcMain.handle('cuko:capy-accounts', () => {
  kickAccountConnects(false);
  return listAccounts(capyDataDir());
});
ipcMain.handle('cuko:capy-account-refresh', () => {
  kickAccountConnects(true);
  return { ok: true };
});
ipcMain.handle('cuko:capy-account-delete', (_event: any, userId: string) => {
  deleteAccount(capyDataDir(), String(userId));
  // 账号删掉后模型目录要立刻跟着变，否则下拉里还留着已经用不了的条目
  void refreshFreeProvider();
  return { ok: true };
});
// [261202-cedcea] 新账号接续完成后，顺手把免费模型目录刷一遍
setAccountReadyHook(() => { void refreshFreeProvider(); });

ipcMain.handle('cuko:market-list', async (_event: any, topic: string) => {
    try {
      const httpGet = createElectronHttpGet();
      const r = await searchPlugins({ httpGet, topic: topic || 'cuko-api', force: true });
      return { success: r.success, items: r.items, error: r.error };
    } catch (e: any) { return { success: false, items: [], error: e.message }; }
  });

  // ====== 杂项配置（保留） ======
  ipcMain.handle('cuko:get-config', () => {
    const db = getDb();
    if (!db) return {};
    try {
      const rows = db.prepare('SELECT key, value FROM cuko_config').all() as Array<{ key: string; value: string }>;
      const config: Record<string, string> = {};
      for (const row of rows) config[row.key] = row.value;
      return config;
    } catch { return {}; }
  });

  ipcMain.handle('cuko:save-config', (_event: any, config: Record<string, string>) => {
    const db = getDb();
    if (!db) return { success: false, error: 'Database unavailable' };
    try {
      const stmt = db.prepare('INSERT OR REPLACE INTO cuko_config (key, value) VALUES (?, ?)');
      for (const [key, value] of Object.entries(config)) stmt.run(key, String(value));
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  // ====== Provider 管理 ======
  // [261123-q4h7tn-cuko-openai] 协议 / 额外参数 / 模型设置；模型合并写入，刷新不删模型、不覆盖用户修改
  // [261123-q4h7tn-cuko-openai] 密钥一律不出主进程：这里只返回「是否已设置」与掩码，
  // 不再把 api_key 原文送到渲染进程（渲染进程加载插件 / Markdown，攻击面比主进程大得多）
  ipcMain.handle('cuko:list-providers', async () => {
    ensureFreeProvider();
    const db = getDb();
    if (!db) return [];
    try {
      const rows = db.prepare('SELECT * FROM cuko_providers').all() as any[];
      const out: any[] = [];
      for (const p of rows) {
        const models = db.prepare('SELECT * FROM cuko_models WHERE provider_id = ? ORDER BY rowid ASC').all(p.id) as any[];
        // 掩码需要解密后取后 4 位；解不开（换机器 / 密钥环变了）就当已设置但显示不可读
        let masked = '';
        let readable = true;
        if (p.api_key) {
          try {
            masked = maskSecret(await decryptSecret(p.api_key));
          } catch {
            readable = false;
            masked = '（无法解密）';
          }
        }
        out.push({
          id: p.id,
          name: p.name,
          baseUrl: p.base_url,
          // 不返回明文；界面据 apiKeySet 判断要不要显示「已设置」
          apiKeySet: !!p.api_key,
          apiKeyMask: masked,
          apiKeyReadable: readable,
          protocol: normalizeProtocol(p.protocol),
          // [261205-r3qb6b-cuko-anthropic] 认证方式只在 Anthropic 协议下生效
          authMode: normalizeAuthMode(p.auth_mode),
          extraParams: p.extra_params || '',
          reasoningField: p.reasoning_field || '',
          disableReasoningParams: p.disable_reasoning_params || '',
          models: models.map(modelRowToUi),
        });
      }
      return out;
    } catch { return []; }
  });

  // [261201-m7x2qd] 写库逻辑在 cuko-provider-store.ts，设置页与 cuko 命令行共用
  ipcMain.handle('cuko:save-provider', async (_event: any, provider: any) => saveProvider(getDb(), provider));
  // 侧边栏「刷新模型」：逐个 Provider 请求模型列表，只更新接口信息
  ipcMain.handle('cuko:refresh-models', async () => {
    const db = getDb();
    if (!db) return { success: false, error: 'Database unavailable' };
    try {
      const providers = db.prepare('SELECT id, name FROM cuko_providers').all() as any[];
      const errors: string[] = [];
      await Promise.all(providers.map(async (p: any) => {
        try {
          const r = await refreshProviderModels(db, p.id, p.id === FREE_PROVIDER_ID || p.id === CHAT_COMPLETIONS_PROVIDER_ID);
          if (r.error) errors.push(p.name + ': ' + r.error);        } catch (err: any) {
          errors.push(p.name + ': ' + (err?.message || String(err)));
        }
      }));
      return { success: true, errors };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 表单里「获取可用模型」：按表单填的地址 / 密钥请求（Provider 未保存也能用），返回合并后的列表，不写库
  ipcMain.handle('cuko:fetch-models', async (_event: any, params: any) => {
    try {
      // [261123-q4h7tn-cuko-openai] 密钥来源优先级：表单里新填的 > 库里已存的（界面不再回显明文）
      let key: string | null = params?.apiKey ? String(params.apiKey) : null;
      const providerId = params?.providerId ? String(params.providerId) : '';
      if (!key && providerId) {
        const db = getDb();
        if (db) {
          try {
            key = (await readProviderSecret(db, providerId)) || null;
          } catch (err: any) {
            return { success: false, error: '无法解密已保存的 API 密钥：' + String((err && err.message) || err) };
          }
        }
      }
      let protocol: CukoProtocol = normalizeProtocol(params?.protocol);
      let authMode: AnthropicAuthMode = normalizeAuthMode(params?.authMode);
      if (providerId) {
        const db = getDb();
        if (db) {
          try {
            const row = db.prepare('SELECT protocol, auth_mode FROM cuko_providers WHERE id = ?').get(providerId) as any;
            if (row) {
              if (params?.protocol === undefined) protocol = normalizeProtocol(row.protocol);
              if (params?.authMode === undefined) authMode = normalizeAuthMode(row.auth_mode);
            }
          } catch { /* 读不到就按表单值 */ }
        }
      }
      const fetched = await requestModelList(String(params?.baseUrl || ''), key, protocol, authMode);
      const current: any[] = Array.isArray(params?.models) ? params.models : [];
      // protocolGuess 只给界面提示用（'openai' / 'cuko' / null = 判断不了）
      return { success: true, count: fetched.listed.length, models: mergeFetchedForForm(current, fetched.listed), protocolGuess: fetched.protocolGuess };
    } catch (err: any) {
      return { success: false, error: err?.message || '获取失败' };
    }
  });

  // [261123-q4h7tn-cuko-openai] 系统加密是否可用（设置页据此提示「本机无法安全保存密钥」）
  ipcMain.handle('cuko:get-encryption-status', async () => {
    try {
      return { success: true, ...(await getEncryptionStatus()) };
    } catch (err: any) {
      return { success: false, error: String((err && err.message) || err) };
    }
  });

  // [261123-q4h7tn-cuko-openai] 把库里已有的明文密钥迁移成密文（幂等；加密不可用时跳过）
  ipcMain.handle('cuko:migrate-secrets', async () => {
    const db = getDb();
    if (!db) return { success: false, error: 'Database unavailable' };
    try {
      const res = await migratePlaintextSecrets(db);
      return { success: true, ...res };
    } catch (err: any) {
      return { success: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('cuko:delete-provider', (_event: any, id: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('DELETE FROM cuko_providers WHERE id = ?').run(id);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  // [261201-m7x2qd] cuko 命令行的 PATH 注册状态与开关
  ipcMain.handle('cuko:cli-path-status', () => {
    try {
      const dir = cliInstallDir();
      return { success: true, dir, registered: cliPathRegistered({ cliDir: dir }) };
    } catch (err: any) {
      return { success: false, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('cuko:cli-path-set', (_event: any, enabled: boolean) => {
    try {
      const dir = cliInstallDir();
      const r = enabled ? ensureCukoOnPath({ cliDir: dir }) : removeCukoFromPath({ cliDir: dir });
      return { success: r.ok, action: r.action, error: r.reason, dir };
    } catch (err: any) {
      return { success: false, error: (err && err.message) || String(err) };
    }
  });

  // ====== 当前激活状态 ======
  ipcMain.handle('cuko:get-active', () => {
    const db = getDb();
    if (!db) return {};
    try {
      const rows = db.prepare("SELECT key, value FROM cuko_config WHERE key IN ('active_provider', 'active_model')").all() as any[];
      const res: Record<string, string> = {};
      for (const r of rows) res[r.key] = r.value;
      return { providerId: res.active_provider, modelId: res.active_model };
    } catch { return {}; }
  });

  ipcMain.handle('cuko:set-active', (_event: any, providerId: string, modelId: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      const stmt = db.prepare('INSERT OR REPLACE INTO cuko_config (key, value) VALUES (?, ?)');
      stmt.run('active_provider', providerId);
      stmt.run('active_model', modelId);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  // ====== 会话管理 ======
  ipcMain.handle('cuko:list-sessions', () => {
    const db = getDb();
    if (!db) return [];
    return db.prepare('SELECT * FROM cuko_sessions ORDER BY updated_at DESC').all();
  });

  // 首轮注入的系统提示词（留档在 cuko_sessions.system_prompt）
  ipcMain.handle('cuko:get-system-prompt', (_event: any, sessionId: string) => {
    const db = getDb();
    if (!db) return { success: false, error: '数据库未就绪' };
    try {
      const row = db.prepare('SELECT system_prompt FROM cuko_sessions WHERE id = ?').get(sessionId) as any;
      return { success: true, prompt: (row && row.system_prompt) || '' };
    } catch (err: any) {
      return { success: false, error: err?.message || '读取失败' };
    }
  });

  ipcMain.handle('cuko:create-session', (_event: any, sessionId: string, providerId?: string, modelId?: string, projectDir?: string) => {
    const db = getDb();
    if (!db) return { success: false };
    const now = nowLocalIso();
    db.prepare('INSERT INTO cuko_sessions (id, title, provider_id, model_id, project_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sessionId, 'New Chat', providerId || null, modelId || null, projectDir || null, now, now);
    return { success: true };
  });

  ipcMain.handle('cuko:rename-session', (_event: any, sessionId: string, title: string) => {
    const db = getDb();
    if (!db) return { success: false };
    const now = nowLocalIso();
    db.prepare('UPDATE cuko_sessions SET title = ?, updated_at = ? WHERE id = ?').run(title, now, sessionId);
    return { success: true };
  });

  // 执行 cuckoo 代码块（复用主项目 JsRunner，projectDir 由调用方传入）
  ipcMain.handle('cuko:execute-js', async (event: any, code: string, projectDir: string) => {
    if (!code || typeof code !== 'string') {
      return { success: false, error: '无效的 JS 代码' };
    }
    try {
      const win = require('electron').BrowserWindow.fromWebContents(event.sender);
      const windowId = win && !win.isDestroyed() ? win.id : null;
      const result = await jsRunner.run(code, projectDir || null, windowId, {});
      return result;
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 从工具结果回复语池随机取一条
  ipcMain.handle('cuko:pick-result-phrase', (_event: any, n: number) => {
    try {
      return { success: true, phrase: pickJsResultPhrase(n || 1) };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 组装完整系统提示词并按一级标题切分成段
  ipcMain.handle('cuko:build-system-prompt', (_event: any, projectDir: string) => {
    try {
      if (!projectDir) return { success: true, segments: [] };
      const built = buildPrompt({ providerId: 'cuko', selectedDir: projectDir });
      if (built.error) return { success: false, error: built.error };
      const segments = splitPromptByH1(built.prompt);
      return { success: true, segments };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // ====== 工作区管理 ======
  ipcMain.handle('cuko:list-workspaces', () => {
    const db = getDb();
    if (!db) return [];
    try {
      return db.prepare('SELECT path, name, COALESCE(archived, 0) AS archived FROM cuko_workspaces ORDER BY created_at ASC').all();
    } catch { return []; }
  });

  ipcMain.handle('cuko:add-workspace', (_event: any, path: string, name: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('INSERT OR IGNORE INTO cuko_workspaces (path, name, created_at) VALUES (?, ?, ?)').run(path, name, nowLocalIso());
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:open-workspace-folder', async (_event: any, path: string) => {
    try {
      const err = await require('electron').shell.openPath(path);
      if (err) return { success: false, error: err };
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:rename-workspace', (_event: any, path: string, name: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('UPDATE cuko_workspaces SET name = ? WHERE path = ?').run(name, path);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:get-active-workspace', () => {
    const db = getDb();
    if (!db) return null;
    try {
      const row = db.prepare("SELECT value FROM cuko_config WHERE key = 'active_workspace'").get() as any;
      return row ? row.value : null;
    } catch { return null; }
  });

  ipcMain.handle('cuko:set-active-workspace', (_event: any, path: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('INSERT OR REPLACE INTO cuko_config (key, value) VALUES (?, ?)').run('active_workspace', path);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:select-directory', async (event: any) => {
    const win = require('electron').BrowserWindow.fromWebContents(event.sender);
    const result = require('electron').dialog.showOpenDialogSync(win, {
      properties: ['openDirectory'],
      title: '选择工作区目录',
      buttonLabel: '选择',
    });
    if (!result || result.length === 0) return { success: false, canceled: true };
    return { success: true, dir: result[0] };
  });

  // [261127-w3pd8n-cuko-default-workspace] 默认工作区完整路径（不存在就创建）；不会加入工作区列表
  ipcMain.handle('cuko:get-default-workspace', () => {
    try {
      const dir = resolveDefaultWorkspace();
      return dir ? { success: true, dir } : { success: false, error: '找不到可写的默认目录' };
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('cuko:delete-session', (_event: any, sessionId: string) => {
    const db = getDb();
    if (!db) return { success: false };
    // 正在后台跑的会话先停掉，避免删完还在往库里写
    cancelCukoRun(sessionId);
    // [261126-q7mxk2-cuko-message-queue] 会话删了，它的排队消息也清掉
    cukoQueue.clear(sessionId);
    db.prepare('DELETE FROM cuko_sessions WHERE id = ?').run(sessionId);
    // [261130-sweep-cuko-attachments] 会话没了，它的附件目录一起清掉（O(1)，不扫盘）
    removeSessionAttachments(attachmentsRoot(), sessionId);
    return { success: true };
  });

  ipcMain.handle('cuko:update-session-model', (_event: any, sessionId: string, providerId: string, modelId: string) => {
    const db = getDb();
    if (!db) return { success: false };
    const now = nowLocalIso();
    // [261123-q4h7tn-cuko-openai] 思考强度：新模型有同名档位就沿用，否则用新模型的默认档位（与 switchModelWithHistory 一致）
    let effort: string | null = null;
    try {
      const session = db.prepare('SELECT reasoning_effort FROM cuko_sessions WHERE id = ?').get(sessionId) as any;
      const model = db.prepare('SELECT api_meta, user_meta FROM cuko_models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId) as any;
      const meta = effectiveModelMeta(parseMetaText(model && model.api_meta), parseMetaText(model && model.user_meta));
      effort = resolveEffortAfterSwitch((session && session.reasoning_effort) || null, meta) ?? null;
    } catch (err: any) {
      console.error('[Cuko] 读取模型档位失败:', (err && err.message) || err);
    }
    db.prepare('UPDATE cuko_sessions SET provider_id = ?, model_id = ?, reasoning_effort = ?, updated_at = ? WHERE id = ?').run(providerId, modelId, effort, now, sessionId);
    return { success: true, reasoningEffort: effort };
  });

  // [261123-q4h7tn-cuko-openai] 保存会话的推理等级（下一次请求生效；不改 updated_at，避免会话列表重新排序）
  ipcMain.handle('cuko:update-session-effort', (_event: any, sessionId: string, effort: string | null) => {
    const db = getDb();
    if (!db) return { success: false, error: '数据库未就绪' };
    try {
      const value = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
      db.prepare('UPDATE cuko_sessions SET reasoning_effort = ? WHERE id = ?').run(value, sessionId);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: (err && err.message) || '保存失败' };
    }
  });

  ipcMain.handle('cuko:archive-session', (_event: any, sessionId: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('UPDATE cuko_sessions SET archived = 1, updated_at = ? WHERE id = ?').run(nowLocalIso(), sessionId);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:unarchive-session', (_event: any, sessionId: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('UPDATE cuko_sessions SET archived = 0, updated_at = ? WHERE id = ?').run(nowLocalIso(), sessionId);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:archive-workspace', (_event: any, path: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('UPDATE cuko_workspaces SET archived = 1 WHERE path = ?').run(path);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:unarchive-workspace', (_event: any, path: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      db.prepare('UPDATE cuko_workspaces SET archived = 0 WHERE path = ?').run(path);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:update-session-project', (_event: any, sessionId: string, projectDir: string) => {
    const db = getDb();
    if (!db) return { success: false };
    try {
      const now = nowLocalIso();
      db.prepare('UPDATE cuko_sessions SET project_dir = ?, updated_at = ? WHERE id = ?').run(projectDir || null, now, sessionId);
      return { success: true };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  ipcMain.handle('cuko:update-provider-id', (_event: any, sessionId: string, providerSessionId: string) => {
    const db = getDb();
    if (!db || !sessionId) return { success: false };
    // 前端允许留空（下次请求重新开始），这里只做去空白与长度兜底
    const value = String(providerSessionId ?? '').trim().slice(0, 512);
    const now = nowLocalIso();
    db.prepare('UPDATE cuko_sessions SET provider_session_id = ?, updated_at = ? WHERE id = ?').run(value, now, sessionId);
    return { success: true };
  });

  // ====== 附件管理 ======
  // 原文件落盘：<userData>/cuko-attachments/<sessionId>/<messageId>/<index>.<ext>
  // 消息里只存相对路径，换模型 / 换供应商后历史附件依然可读（见需求档案 261109-8ms69z）
  const safeSegment = (v: string) => String(v || '').replace(/[^a-zA-Z0-9_-]/g, '');

  ipcMain.handle('cuko:save-attachments', async (_event: any, sessionId: string, messageId: string, files: Array<{ filename: string; mimeType: string; data: string; absPath?: string }>) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const sid = safeSegment(sessionId);
    const mid = safeSegment(messageId);
    if (!sid || !mid || !Array.isArray(files) || files.length === 0) {
      return { success: false, error: 'invalid arguments' };
    }
    const baseDir = path.join(attachmentsRoot(), sid, mid);
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      const saved: Array<{ filename: string; mimeType: string; path: string }> = [];
      files.forEach((f, i) => {
        // [261130-h4n8qw] 非图片文档零拷贝：原文件就在那儿，登记绝对路径即可，不复制进 userData
        const mimeType = f.mimeType || 'application/octet-stream';
        const absPath = String(f.absPath || '');
        if (!mimeType.toLowerCase().startsWith('image/') && absPath && fs.existsSync(absPath)) {
          saved.push({ filename: f.filename || path.basename(absPath), mimeType, path: absPath });
          return;
        }
        const ext = (/\.([a-zA-Z0-9]+)$/.exec(f.filename || '') || ['', ''])[1];
        const fileName = String(i) + (ext ? '.' + ext.toLowerCase() : '');
        fs.writeFileSync(path.join(baseDir, fileName), Buffer.from(String(f.data || ''), 'base64'));
        saved.push({
          filename: f.filename || fileName,
          mimeType: f.mimeType || 'application/octet-stream',
          path: sid + '/' + mid + '/' + fileName,
        });
      });
      return { success: true, attachments: saved };
    } catch (err: any) { return { success: false, error: err.message }; }
  });

  // [261130-h4n8qw] 越权校验与读盘收进 cuko-attachments.ts，运行器与界面共用同一份实现
  ipcMain.handle('cuko:read-attachment', async (_event: any, relPath: string) => readAttachmentBase64(relPath));

  // ====== 消息管理 ======
  ipcMain.handle('cuko:get-messages', (_event: any, sessionId: string) => {
    const db = getDb();
    if (!db) return [];
    // 系统提示词（role=system）排最前；同毫秒插入的多条消息按 rowid 稳定排序
    return db.prepare(`SELECT * FROM cuko_messages WHERE session_id = ?
      ORDER BY CASE WHEN role = 'system' THEN 0 ELSE 1 END, created_at ASC, rowid ASC`).all(sessionId);
  });

  ipcMain.handle('cuko:save-message', (_event: any, msg: any) => {
    const db = getDb();
    if (!db) return { success: false };
    const now = nowLocalIso();
    db.prepare('INSERT INTO cuko_messages (id, session_id, role, content, think, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(msg.id, msg.sessionId, msg.role, msg.content, msg.think || null, msg.usage ? JSON.stringify(msg.usage) : null, now);
    
    db.prepare('UPDATE cuko_sessions SET updated_at = ? WHERE id = ?').run(now, msg.sessionId);
    return { success: true };
  });

  // ====== 后台运行（运行循环在主进程，关窗后继续；每个会话可并行） ======
  // 切换模型：把压缩后的历史发给新模型（type: "compress"），成功后才改绑定
  ipcMain.handle('cuko:switch-model', (_event: any, params: any) => switchModelWithHistory(params));

  // 切模型压缩的回复里带工具块：从这条回复继续执行工具 + 后续对话循环
  ipcMain.handle('cuko:continue-after-switch', (event: any, params: any) => {
    let windowId: number | null = null;
    try {
      const win = require('electron').BrowserWindow.fromWebContents(event.sender);
      windowId = win && !win.isDestroyed() ? win.id : null;
    } catch { /* ignore */ }
    return continueAfterSwitch({ ...(params || {}), windowId });
  });

  // 请求日志（请求由主进程发出，渲染进程 DevTools Network 看不到）
  ipcMain.handle('cuko:get-request-logs', () => listCukoRequestLogs());
  // [261123-q4h7tn-cuko-openai] 点开某一条时读取原始报文
  ipcMain.handle('cuko:get-request-log-raw', (_event: any, id: string) => getCukoRequestLogRaw(id));
  ipcMain.handle('cuko:clear-request-logs', () => {
    clearCukoRequestLogs();
    return { success: true };
  });

  ipcMain.handle('cuko:start-run', (event: any, params: any) => {
    // 把发起窗口的 id 传给运行器：nameConversation / runAgent 这类工具需要窗口上下文
    let windowId: number | null = null;
    try {
      const win = require('electron').BrowserWindow.fromWebContents(event.sender);
      windowId = win && !win.isDestroyed() ? win.id : null;
    } catch { /* ignore */ }
    return startCukoRun({ ...(params || {}), windowId });
  });

  // [261126-q7mxk2-cuko-message-queue] 消息队列（主进程内存；变化经 cuko:run-event 的 queue-update 推给界面）
  const queueWindowId = (event: any): number | null => {
    try {
      const win = require('electron').BrowserWindow.fromWebContents(event.sender);
      return win && !win.isDestroyed() ? win.id : null;
    } catch {
      return null;
    }
  };
  const queueAdd = (event: any, sessionId: string, text: string, lane: 'queue' | 'steer') => {
    const r = cukoQueue.enqueue(sessionId, text, { lane, windowId: queueWindowId(event) });
    // 界面判断「在运行」到这里之间运行可能刚好结束：没有运行就接着发，免得消息卡在队列里
    if (r.success) kickCukoQueue(sessionId);
    return r;
  };
  ipcMain.handle('cuko:queue-get', (_event: any, sessionId: string) => cukoQueue.get(sessionId));
  ipcMain.handle('cuko:queue-enqueue', (event: any, sessionId: string, text: string, lane?: string) =>
    queueAdd(event, sessionId, text, lane === 'steer' ? 'steer' : 'queue'));
  ipcMain.handle('cuko:queue-steer', (event: any, sessionId: string, text: string) => queueAdd(event, sessionId, text, 'steer'));
  ipcMain.handle('cuko:queue-move', (_event: any, sessionId: string, itemId: string, placement: any) => cukoQueue.move(sessionId, itemId, placement));
  ipcMain.handle('cuko:queue-edit', (_event: any, sessionId: string, itemId: string, text: string) => cukoQueue.edit(sessionId, itemId, text));
  ipcMain.handle('cuko:queue-remove', (_event: any, sessionId: string, itemId: string) => cukoQueue.remove(sessionId, itemId));
  ipcMain.handle('cuko:queue-run-now', (_event: any, sessionId: string, itemId: string) => runQueueItemNow(sessionId, itemId));
  ipcMain.handle('cuko:cancel-run', (_event: any, sessionId: string) => cancelCukoRun(sessionId));
  ipcMain.handle('cuko:get-runs', () => listCukoRuns());
  ipcMain.handle('cuko:subscribe-runs', (event: any) => {
    try {
      if (event && event.sender) subscribeCukoRuns(event.sender);
    } catch (err: any) {
      return { success: false, error: err?.message || 'subscribe failed', runs: listCukoRuns() };
    }
    return { success: true, runs: listCukoRuns() };
  });
  // 退出主进程前把仍在跑的请求 abort 掉，避免半截消息
  try { require('electron').app.once('before-quit', () => cancelAllCukoRuns()); } catch { /* ignore */ }
}
