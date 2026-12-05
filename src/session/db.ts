/**
 * [261109-8ms69z-cuko-api] 数据库定义与迁移（包含 cuko_* 相关表）
 * 此文件属于 Cuko API 独立工作窗口需求，详细设计见：
 * docs/requirements/261109-8ms69z-cuko-api.md
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// 当前数据库结构版本（每次改表结构 +1）
const CURRENT_DB_VERSION = 5;

// [261031-x7k9p2] AI 用量统计日志表
const AI_USAGE_LOGS_DDL = `
  CREATE TABLE IF NOT EXISTS ai_usage_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    logic_id TEXT,
    profile_id TEXT,
    provider_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    total_token INTEGER DEFAULT 0,
    diff_token INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_ai_usage_time ON ai_usage_logs(created_at);
`;

// [022] workspaces 表 DDL——启动时建表（和 sessions 一致）
// 决策 9.5：持久化注册表。详见 docs/dsh-compat-decisions.md 9.5
// 注：workspace-registry.ts 里也有同一 DDL 的兜底副本（供测试用 :memory: 场景）

// [261109-cuko-api] Cuko API 杂项配置表
const CUKO_CONFIG_DDL = `
  CREATE TABLE IF NOT EXISTS cuko_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

// [261109-cuko-api] Cuko Provider 表
const CUKO_PROVIDERS_DDL = `
  CREATE TABLE IF NOT EXISTS cuko_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key TEXT,
    protocol TEXT DEFAULT 'cuko',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`;

// [261109-cuko-api] Cuko Models 表
const CUKO_MODELS_DDL = `
  CREATE TABLE IF NOT EXISTS cuko_models (
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_id, model_id),
    FOREIGN KEY(provider_id) REFERENCES cuko_providers(id) ON DELETE CASCADE
  );
`;

// [261109-cuko-api] Cuko 工作区表
const CUKO_WORKSPACES_DDL = `
  CREATE TABLE IF NOT EXISTS cuko_workspaces (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`;

// [261109-cuko-api] Cuko 会话表
const CUKO_SESSIONS_DDL = `
  CREATE TABLE IF NOT EXISTS cuko_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    provider_session_id TEXT,
    provider_id TEXT,
    model_id TEXT,
    project_dir TEXT,
    system_prompt TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

// [261109-cuko-api] Cuko 消息表
const CUKO_MESSAGES_DDL = `
  CREATE TABLE IF NOT EXISTS cuko_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    think TEXT,
    usage_json TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(session_id) REFERENCES cuko_sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_cuko_messages_session ON cuko_messages(session_id, created_at);
`;

const WORKSPACES_DDL = `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    session_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/**
 * 初始化并打开 SQLite 数据库。
 * 包含：自动建表、开启 WAL、版本迁移、老 JSON 数据迁移。
 * @param userDataDir 用户数据目录（通常是 app.getPath('userData')）
 * @returns DatabaseSync 实例
 */
function initDatabase(userDataDir: string): DatabaseSync {
  const dbPath = path.join(userDataDir, 'cuckoo.db');
  const db = new DatabaseSync(dbPath);

  // 基础配置
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  // 获取当前数据库版本
  const verRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
  let currentVersion = verRow.user_version;

  // === 执行迁移 (Migration) ===
  while (currentVersion < CURRENT_DB_VERSION) {
    const nextVersion = currentVersion + 1;
    db.exec('BEGIN TRANSACTION;');
    try {
      if (nextVersion === 1) {
        // 初始版本：核心表
        db.exec(`
          CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE IF NOT EXISTS sessions (
            logic_id TEXT PRIMARY KEY, web_id TEXT UNIQUE, profile_id TEXT, project_dir TEXT,
            title TEXT, pending_messages TEXT, archived INTEGER DEFAULT 0, superseded INTEGER DEFAULT 0,
            parent_id TEXT, kind TEXT, agent_name TEXT, created_at TEXT, updated_at TEXT
          );
          ${WORKSPACES_DDL}
          ${AI_USAGE_LOGS_DDL}
        `);
      } else if (nextVersion === 2) {
        // 版本 2 跳过（历史遗留）
      } else if (nextVersion === 3) {
        // 版本 3 新增 workspaces 和 usage_logs（为了兼容老代码，确保建表）
        db.exec(WORKSPACES_DDL);
        db.exec(AI_USAGE_LOGS_DDL);
      } else if (nextVersion === 4) {
        db.exec(CUKO_CONFIG_DDL);
        db.exec(CUKO_SESSIONS_DDL);
        db.exec(CUKO_MESSAGES_DDL);
      } else if (nextVersion === 5) {
        // 版本 5 重构为 Provider / Model 分离结构
        db.exec(CUKO_PROVIDERS_DDL);
        db.exec(CUKO_MODELS_DDL);
      }
      
      db.exec(`PRAGMA user_version = ${nextVersion};`);
      db.exec('COMMIT;');
      currentVersion = nextVersion;
      console.log(`[db] 迁移至版本 ${nextVersion}`);
    } catch (e) {
      db.exec('ROLLBACK;');
      console.error(`[db] 迁移至版本 ${nextVersion} 失败:`, e);
      throw e;
    }
  }

  // 强制兜底：不管历史版本号是多少，确保最新的 Cuko 表一定存在
  db.exec(CUKO_CONFIG_DDL);
  db.exec(CUKO_WORKSPACES_DDL);
  db.exec(CUKO_SESSIONS_DDL);
  db.exec(CUKO_MESSAGES_DDL);
  db.exec(CUKO_PROVIDERS_DDL);
  db.exec(CUKO_MODELS_DDL);

  // 补齐 cuko_sessions 可能缺失的新列（无条件执行，幂等）
  try {
    const cols = db.prepare('PRAGMA table_info(cuko_sessions)').all() as any[];
    const colNames = cols.map((c: any) => c.name);
    if (!colNames.includes('provider_id')) db.exec('ALTER TABLE cuko_sessions ADD COLUMN provider_id TEXT');
    if (!colNames.includes('model_id')) db.exec('ALTER TABLE cuko_sessions ADD COLUMN model_id TEXT');
    if (!colNames.includes('project_dir')) db.exec('ALTER TABLE cuko_sessions ADD COLUMN project_dir TEXT');
    if (!colNames.includes('archived')) db.exec('ALTER TABLE cuko_sessions ADD COLUMN archived INTEGER DEFAULT 0');
    // 首轮注入的完整系统提示词（保留现场，便于事后核对 / 重新注入）
    if (!colNames.includes('system_prompt')) db.exec('ALTER TABLE cuko_sessions ADD COLUMN system_prompt TEXT');
  } catch (e) {
    console.error('[db] 补充 cuko_sessions 列失败:', e);
  }

  // 补齐 cuko_workspaces 可能缺失的新列（无条件执行，幂等）
  try {
    const wcols = db.prepare('PRAGMA table_info(cuko_workspaces)').all() as any[];
    const wcolNames = wcols.map((c: any) => c.name);
    if (!wcolNames.includes('archived')) db.exec('ALTER TABLE cuko_workspaces ADD COLUMN archived INTEGER DEFAULT 0');
  } catch (e) {
    console.error('[db] 补充 cuko_workspaces 列失败:', e);
  }

  // [261123-q4h7tn-cuko-openai] OpenAI 兼容协议新增列（无条件执行，幂等；不升 CURRENT_DB_VERSION）
  const ensureColumns = (table: string, defs: Array<[string, string]>): void => {
    try {
      const names = (db.prepare('PRAGMA table_info(' + table + ')').all() as any[]).map((c: any) => c.name);
      for (const [name, type] of defs) {
        if (!names.includes(name)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
      }
    } catch (e) {
      console.error('[db] 补充 ' + table + ' 列失败:', e);
    }
  };
  // 发给模型的原文（写入即固定，OpenAI 协议每轮原样重放）
  // [261130-h4n8qw] sent_attachments：该行固化的附件清单（老库在这里补列，新库建表后同样走这条）
  ensureColumns('cuko_messages', [['sent_role', 'TEXT'], ['sent_text', 'TEXT'], ['sent_attachments', 'TEXT']]);
  // 会话级思考强度
  ensureColumns('cuko_sessions', [['reasoning_effort', 'TEXT']]);
  // Provider：额外请求参数 / 推理强度字段名 / 关闭思考参数（JSON 文本）
  // [261205-r3qb6b-cuko-anthropic] auth_mode：Anthropic 认证方式（both / x-api-key / bearer）
  ensureColumns('cuko_providers', [['extra_params', 'TEXT'], ['reasoning_field', 'TEXT'], ['disable_reasoning_params', 'TEXT'], ['auth_mode', 'TEXT']]);
  // 模型：接口返回的信息 / 用户修改 / 来源（api | manual）/ 最近一次刷新接口是否返回
  ensureColumns('cuko_models', [['api_meta', 'TEXT'], ['user_meta', 'TEXT'], ['source', "TEXT DEFAULT 'api'"], ['listed', 'INTEGER DEFAULT 1']]);

  // 一次性迁移：从已有会话的 project_dir 回填 cuko_workspaces（仅在表为空时执行，幂等）
  try {
    const cnt = db.prepare('SELECT COUNT(*) as c FROM cuko_workspaces').get() as any;
    if (cnt && cnt.c === 0) {
      const dirs = db.prepare("SELECT DISTINCT project_dir FROM cuko_sessions WHERE project_dir IS NOT NULL AND project_dir != ''").all() as any[];
      if (dirs.length > 0) {
        const insert = db.prepare('INSERT OR IGNORE INTO cuko_workspaces (path, name) VALUES (?, ?)');
        for (const row of dirs) {
          const parts = String(row.project_dir).replace(/[\\/]+$/, '').split(/[\\/]/);
          const name = parts[parts.length - 1] || row.project_dir;
          insert.run(row.project_dir, name);
        }
        console.log('[db] 已从历史会话回填', dirs.length, '个工作区');
      }
    }
  } catch (e) {
    console.error('[db] 回填工作区失败:', e);
  }

  return db;
}

function migrateLegacyData(db: DatabaseSync, userDataDir: string): void {
  // 0. 检查是否已经迁移过
  try {
    const migrated = db.prepare("SELECT value FROM meta WHERE key = 'legacy_migrated'").get();
    if (migrated && (migrated as any).value === '1') {
      return; // 已经迁移过，直接跳过
    }
  } catch (_) {
    // 如果 meta 表不存在（比如刚升级上来的），建一下
    try { db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);"); } catch (_) {}
  }

  // 0.1 清理之前迁移失败的脏数据（如果有 profile_id 结尾带 .bak 的错误记录）
  try {
    db.exec("DELETE FROM sessions WHERE profile_id LIKE '%.bak'");
  } catch (_) { /* ignore */ }



  // 1. 只找真正的 .json 文件
  const files = fs.readdirSync(userDataDir).filter(f => f.startsWith('session-dir-map-') && f.endsWith('.json'));
  if (files.length === 0) return;

  console.log('[DB] 开始检查并迁移老 JSON 数据...');
  
  // 准备插入语句（如果存在则覆盖更新，解决老数据脏的问题）
  const stmt = db.prepare(`
    INSERT INTO sessions (
      logic_id, web_id, profile_id, project_dir, title, pending_messages, 
      archived, superseded, parent_id, kind, agent_name, 
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(logic_id) DO UPDATE SET
      profile_id = excluded.profile_id,
      project_dir = excluded.project_dir,
      title = excluded.title,
      pending_messages = excluded.pending_messages,
      archived = excluded.archived,
      superseded = excluded.superseded,
      parent_id = excluded.parent_id,
      kind = excluded.kind,
      agent_name = excluded.agent_name,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);
  
  // 专门针对 project_archive 的补丁语句
  const archiveStmt = db.prepare(`
    INSERT INTO sessions (
      logic_id, web_id, profile_id, project_dir, kind, archived, created_at, updated_at
    ) VALUES (?, NULL, ?, ?, 'project_archive', 1, ?, ?)
    ON CONFLICT(logic_id) DO UPDATE SET
      profile_id = excluded.profile_id,
      project_dir = excluded.project_dir,
      kind = excluded.kind,
      archived = excluded.archived,
      updated_at = excluded.updated_at
  `);

  db.exec('BEGIN TRANSACTION;');
  try {
    for (const f of files) {
      const filePath = path.join(userDataDir, f);
      const raw = fs.readFileSync(filePath, 'utf-8');
      let data: any = {};
      try { data = JSON.parse(raw); } catch (_) { continue; }

      // 从文件名推断 profileId（兼容 .json 和 .json.bak）
      const match = f.match(/^session-dir-map-(.*?)\.json/);
      const profileId = match ? match[1] : f.replace('session-dir-map-', '').replace('.json', '').replace('.bak', '');

      // 先处理归档项目列表
      if (data._archivedProjects && Array.isArray(data._archivedProjects)) {
        const now = new Date().toISOString();
        for (const dir of data._archivedProjects) {
          if (typeof dir !== 'string') continue;
          // 修正参数：logic_id, web_id, profile_id, project_dir, kind, archived, created_at, updated_at
          archiveStmt.run(
            'project_archive_' + dir, profileId, dir, now, now
          );
        }
      }

      for (const [webId, meta] of Object.entries(data)) {
        if (webId === '_archivedProjects') continue;
        if (!meta) continue;

        let projectDir = null;
        let title = null;
        let pendingMessages = null;
        let archived = 0;
        let superseded = 0;
        let parentId = null;
        let kind = null;
        let agentName = null;
        let createdAt = null;
        let updatedAt = null;

        if (typeof meta === 'string') {
          projectDir = meta;
        } else if (typeof meta === 'object') {
          projectDir = (meta as any).projectDir || null;
          title = (meta as any).title || null;
          pendingMessages = Array.isArray((meta as any).pendingMessages) ? JSON.stringify((meta as any).pendingMessages) : null;
          archived = (meta as any).archived ? 1 : 0;
          superseded = (meta as any).superseded ? 1 : 0;
          parentId = (meta as any).parentId || null;
          kind = (meta as any).kind || null;
          agentName = (meta as any).agentName || null;
          createdAt = (meta as any).createdAt || null;
          updatedAt = (meta as any).updatedAt || null;
        }

        // 因为老规矩：logicId = webId，所以直接插入
        // 注意：这里即使 logic-id-map.json 里有错乱的映射，我们也强行纠正为 logicId = webId
        // 真正插入会话
        stmt.run(
          webId, webId, profileId, projectDir, title, pendingMessages,
          archived, superseded, parentId, kind, agentName,
          createdAt, updatedAt
        );
      }
      
      // 再处理归档列表
      if (data._archivedProjects && Array.isArray(data._archivedProjects)) {
        const now = new Date().toISOString();
        for (const dir of data._archivedProjects) {
          if (typeof dir !== 'string') continue;
          archiveStmt.run('project_archive_' + dir, profileId, dir, now, now);
        }
      }
    }
    
    db.exec('COMMIT;');

    // [022] 决策 9.5：从 sessions 的 project_dir 回填 workspaces
    // 背景：JSON 时代没有独立 workspace 概念，工作区是从 session.project_dir 动态聚合的。
    //       接线到持久化 registry 后，必须迁移这些"隐式工作区"，否则侧栏工作区会消失。
    // 幂等：path UNIQUE + INSERT OR IGNORE
    // 排除 project_archive：归档是 Cuckoo 独有的项目归档概念，不是工作区
    // 失败不阻塞：最坏情况是侧栏显示不全，用户重新选目录时自动补建
    try {
      const dirs = db.prepare(`
        SELECT DISTINCT project_dir FROM sessions
        WHERE project_dir IS NOT NULL
          AND project_dir != ''
          AND (kind IS NULL OR kind != 'project_archive')
      `).all() as Array<{ project_dir: string }>;

      const insertWs = db.prepare(`
        INSERT OR IGNORE INTO workspaces (id, path, title, session_ids, created_at, updated_at)
        VALUES (?, ?, ?, '[]', ?, ?)
      `);

      const now = new Date().toISOString();
      let created = 0;
      for (const row of dirs) {
        let canonical = row.project_dir;
        try {
          if (fs.existsSync(canonical)) canonical = fs.realpathSync(canonical);
        } catch { /* 保留原值 */ }
        const title = canonical.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || canonical;
        try {
          insertWs.run(randomUUID(), canonical, title, now, now);
          created++;
        } catch { /* 单条失败不影响其他 */ }
      }
      if (created > 0) console.log('[DB] workspaces 回填完成，共 ' + created + ' 条');
    } catch (err: any) {
      console.error('[DB] workspaces 回填失败（不阻塞）:', err.message);
    }

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_migrated', '1')").run();
    console.log('[DB] 老数据迁移完成，已打上标记，以后不再重复读取老 JSON。');
  } catch (err: any) {
    db.exec('ROLLBACK;');
    console.error('[DB] 数据迁移失败，已回滚:', err.message);
  }
}

export { initDatabase, migrateLegacyData, DatabaseSync };
