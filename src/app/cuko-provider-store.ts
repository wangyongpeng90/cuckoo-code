/**
 * [261201-m7x2qd-cuko-cli-provider] Provider 与模型目录的写库逻辑。
 * 设置页 IPC 与 cuko 命令行共用这一份，避免两套实现漂移。
 * 详见 docs/requirements/261201-m7x2qd-cuko-cli-provider.md
 */
import { createElectronHttpGet } from '../plugins/index.js';
import { nowLocalIso } from '../infra/time.js';
import {
  joinApiUrl,
  normalizeProtocol,
  parseJsonObjectParam,
  parseModelList,
  guessProtocolFromModelList,
  listedToApiMeta,
} from './cuko-openai.js';
import type { CukoProtocol, ListedModel, ProtocolGuess } from './cuko-openai.js';
import { anthropicModelsFallbackUrl, anthropicUrl, buildAnthropicListHeaders, builtinAnthropicMeta, normalizeAuthMode, parseAnthropicModelList } from './cuko-anthropic.js';
import type { AnthropicAuthMode } from './cuko-anthropic.js';
import { encryptSecret, readProviderSecret } from './secrets.js';

/** JSON 文本 -> 普通对象；不是对象或解析失败返回 null */
export function parseMetaText(text: unknown): any {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** 只保留有值的字段；空对象返回 null */
export function cleanMeta(v: any): any {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) {
    if (v[k] !== undefined && v[k] !== null && v[k] !== '') out[k] = v[k];
  }
  return Object.keys(out).length ? out : null;
}

/** 显示名优先级：用户改的 > 接口给的 > 库里的 name > id */
export function displayName(m: any, apiMeta: any, userMeta: any): string {
  return String((userMeta && userMeta.name) || (apiMeta && apiMeta.name) || m.name || m.id || '');
}

/**
 * 请求 GET {baseUrl}/v1/models（地址末尾已有 /v1 时不重复），解析标准字段 + 扩展字段。
 * 顺带推断协议（只用于界面提示，猜错不影响任何配置）。
 */
export async function requestModelList(
  baseUrl: string,
  apiKey: string | null,
  protocol: CukoProtocol = 'cuko',
  authMode: AnthropicAuthMode = 'both',
): Promise<{ listed: ListedModel[]; protocolGuess: ProtocolGuess }> {
  const httpGet = createElectronHttpGet();
  if (protocol === 'anthropic') {
    const listHeaders = buildAnthropicListHeaders(String(apiKey || ''), authMode);
    const readJson = async (url: string): Promise<any> => {
      const res = await httpGet({ url, headers: listHeaders });
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      const text = res.body ? res.body.toString('utf-8') : '';
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('返回的不是 JSON');
      }
    };
    let json: any;
    try {
      json = await readJson(anthropicUrl(baseUrl, '/models'));
    } catch (err: any) {
      // DeepSeek 等兼容端点：模型列表在站点根 /models，不在 /anthropic/v1/models
      const fallback = anthropicModelsFallbackUrl(baseUrl);
      if (!fallback) throw err;
      try {
        json = await readJson(fallback);
      } catch {
        throw err;
      }
      return { listed: parseModelList(json), protocolGuess: null };
    }
    const listed: ListedModel[] = parseAnthropicModelList(json).map((m) => {
      const builtin = builtinAnthropicMeta(m.id);
      const item: ListedModel = { id: m.id };
      if (m.name) item.name = m.name;
      const contextWindow = m.contextWindow ?? builtin?.contextWindow;
      if (contextWindow) item.contextWindow = contextWindow;
      const maxOutput = m.maxTokens ?? builtin?.maxTokens;
      if (maxOutput) item.maxOutputTokens = maxOutput;
      if (builtin?.reasoningLevels) item.reasoningLevels = builtin.reasoningLevels;
      if (builtin?.defaultEffort) item.defaultEffort = builtin.defaultEffort;
      return item;
    });
    return { listed, protocolGuess: null };
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  const res = await httpGet({ url: joinApiUrl(baseUrl, '/v1/models'), headers });
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  const text = res.body ? res.body.toString('utf-8') : '';
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('返回的不是 JSON');
  }
  return { listed: parseModelList(json), protocolGuess: guessProtocolFromModelList(json) };
}

/** 刷新：只更新接口信息；接口没返回的标 listed=0，不删除，不碰用户修改 */
export function mergeListedModels(db: any, providerId: string, listed: ListedModel[], options?: { prune?: boolean }): void {
  const prune = options?.prune === true;
  const now = nowLocalIso();
  db.exec('BEGIN');
  try {
    const upsert = db.prepare('INSERT INTO cuko_models (provider_id, model_id, name, api_meta, source, listed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT(provider_id, model_id) DO UPDATE SET api_meta = excluded.api_meta, listed = 1, updated_at = excluded.updated_at');
    const ids = new Set<string>();
    for (const m of listed) {
      ids.add(m.id);
      const apiMeta = cleanMeta(listedToApiMeta(m));
      upsert.run(providerId, m.id, m.name || m.id, apiMeta ? JSON.stringify(apiMeta) : null, 'api', now, now);
    }
    const rows = db.prepare('SELECT model_id FROM cuko_models WHERE provider_id = ?').all(providerId) as any[];
    const mark = db.prepare('UPDATE cuko_models SET listed = 0, updated_at = ? WHERE provider_id = ? AND model_id = ?');
    const drop = db.prepare('DELETE FROM cuko_models WHERE provider_id = ? AND model_id = ?');
    for (const r of rows) {
      if (ids.has(r.model_id)) continue;
      if (prune) drop.run(providerId, r.model_id);
      else mark.run(now, providerId, r.model_id);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export interface SaveProviderResult {
  success: boolean;
  error?: string;
  ignoredKeys?: string[];
}

/**
 * 写入 Provider 与其模型目录。apiKey 语义：
 *   undefined / null -> 不修改；空串 -> 清除；其它 -> 加密后入库。
 * models 为 null 时不碰模型表；为数组时按 id 覆盖并删除表单里已移除的模型。
 */
export async function saveProvider(db: any, provider: any): Promise<SaveProviderResult> {
  if (!db) return { success: false, error: 'Database unavailable' };
  if (!provider || !provider.id) return { success: false, error: '缺少 Provider ID' };
  const protocol = normalizeProtocol(provider.protocol);
  const authMode = normalizeAuthMode(provider.authMode);
  const extraText = String(provider.extraParams || '').trim();
  const disableText = String(provider.disableReasoningParams || '').trim();
  const fieldText = String(provider.reasoningField || '').trim();
  const extra: any = parseJsonObjectParam(extraText);
  if (!extra.ok) return { success: false, error: '额外请求参数：' + extra.error };
  const disable: any = parseJsonObjectParam(disableText);
  if (!disable.ok) return { success: false, error: '关闭思考参数：' + disable.error };
  const models: any[] | null = Array.isArray(provider.models)
    ? provider.models.filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
    : null;
  if (models) {
    const ids = new Set<string>();
    for (const m of models) {
      const id = m.id.trim();
      if (ids.has(id)) return { success: false, error: '模型 ID 重复：' + id };
      ids.add(id);
    }
  }
  const now = nowLocalIso();
  const rawKey = provider.apiKey;
  let storedKey: string | null | undefined;
  if (rawKey === undefined || rawKey === null) {
    storedKey = undefined;
  } else if (String(rawKey).trim() === '') {
    storedKey = null;
  } else {
    try {
      storedKey = await encryptSecret(String(rawKey));
    } catch (err: any) {
      return { success: false, error: '无法加密保存 API 密钥：' + String((err && err.message) || err) };
    }
  }
  try {
    db.exec('BEGIN');
    const existing = db.prepare('SELECT id FROM cuko_providers WHERE id = ?').get(provider.id);
    if (existing) {
      if (storedKey === undefined) {
        db.prepare('UPDATE cuko_providers SET name = ?, base_url = ?, protocol = ?, auth_mode = ?, extra_params = ?, reasoning_field = ?, disable_reasoning_params = ?, updated_at = ? WHERE id = ?')
          .run(provider.name, provider.baseUrl, protocol, authMode, extraText || null, fieldText || null, disableText || null, now, provider.id);
      } else {
        db.prepare('UPDATE cuko_providers SET name = ?, base_url = ?, api_key = ?, protocol = ?, auth_mode = ?, extra_params = ?, reasoning_field = ?, disable_reasoning_params = ?, updated_at = ? WHERE id = ?')
          .run(provider.name, provider.baseUrl, storedKey, protocol, authMode, extraText || null, fieldText || null, disableText || null, now, provider.id);
      }
    } else {
      db.prepare('INSERT INTO cuko_providers (id, name, base_url, api_key, protocol, auth_mode, extra_params, reasoning_field, disable_reasoning_params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(provider.id, provider.name, provider.baseUrl, storedKey === undefined ? null : storedKey, protocol, authMode, extraText || null, fieldText || null, disableText || null, now, now);
    }
    if (models) {
      const keep = new Set<string>();
      const upsert = db.prepare('INSERT INTO cuko_models (provider_id, model_id, name, api_meta, user_meta, source, listed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider_id, model_id) DO UPDATE SET name = excluded.name, api_meta = excluded.api_meta, user_meta = excluded.user_meta, source = excluded.source, listed = excluded.listed, updated_at = excluded.updated_at');
      for (const m of models) {
        const id = m.id.trim();
        keep.add(id);
        const apiMeta = cleanMeta(m.apiMeta);
        const userMeta = cleanMeta(m.userMeta);
        upsert.run(provider.id, id, displayName({ name: m.name, id }, apiMeta, userMeta), apiMeta ? JSON.stringify(apiMeta) : null, userMeta ? JSON.stringify(userMeta) : null, m.source === 'manual' ? 'manual' : 'api', m.listed === false ? 0 : 1, now, now);
      }
      const rows = db.prepare('SELECT model_id FROM cuko_models WHERE provider_id = ?').all(provider.id) as any[];
      const del = db.prepare('DELETE FROM cuko_models WHERE provider_id = ? AND model_id = ?');
      for (const r of rows) {
        if (!keep.has(r.model_id)) del.run(provider.id, r.model_id);
      }
    }
    db.exec('COMMIT');
    return { success: true, ignoredKeys: [...extra.ignoredKeys, ...disable.ignoredKeys] };
  } catch (err: any) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    return { success: false, error: err.message };
  }
}

export interface RefreshModelsResult {
  count: number;
  error?: string;
}

/** 按库里存的地址与密钥重新拉一次模型列表；只动 api_meta */
export async function refreshProviderModels(db: any, providerId: string, prune = false): Promise<RefreshModelsResult> {
  const row = db.prepare('SELECT base_url, api_key, protocol, auth_mode FROM cuko_providers WHERE id = ?').get(providerId) as any;
  if (!row) return { count: 0, error: 'Provider 不存在：' + providerId };
  let key: string | null = null;
  if (row.api_key) key = (await readProviderSecret(db, providerId)) || null;
  const fetched = await requestModelList(String(row.base_url || ''), key, normalizeProtocol(row.protocol), normalizeAuthMode(row.auth_mode));
  mergeListedModels(db, providerId, fetched.listed, { prune });
  return { count: fetched.listed.length };
}

/** 当前没有选中模型时，把新配的 Provider 的第一个模型设为默认（与界面兜底规则一致） */
export function setActiveIfNone(db: any, providerId: string, modelId: string): boolean {
  const rows = db.prepare("SELECT key, value FROM cuko_config WHERE key IN ('active_provider', 'active_model')").all() as any[];
  const cur: Record<string, string> = {};
  for (const r of rows) cur[r.key] = r.value;
  if (cur.active_provider && cur.active_model) return false;
  const stmt = db.prepare('INSERT OR REPLACE INTO cuko_config (key, value) VALUES (?, ?)');
  stmt.run('active_provider', providerId);
  stmt.run('active_model', modelId);
  return true;
}
