import fs from 'node:fs';
import path from 'node:path';
import { createCapyBackend } from './backends/capy/index.js';
import { setLegacyDataDir } from './backends/capy/legacy.js';
import { setAccountsDir } from './backends/capy/accounts.js';
import { setLogFile } from './backends/capy/log.js';
import { startModelGateway } from './server.js';
import type { GatewayHandle } from './server.js';

/**
 * [261202-cedcea] 内置模型网关的启动入口。
 *
 * 主进程只调这一个函数：端口从 3100 起探测（被占则 +1），后端在这里装配。
 * P1 只有 Capy 的模型目录；P2 接单轮，之后接 croli。
 */
export interface GatewayOptions {
  port?: number;
  userDataDir?: string;
  /** capy 数据目录：accounts.json 与旧 provider 的 config/credential/device 都在这里 */
  capyDataDir?: string;
}

/** 读 userData 下的 gateway.json：目前只有 capyDataDir，迁移期用来指向旧 provider 的数据目录。 */
function applyUserConfig(userDataDir?: string): void {
  if (!userDataDir) return;
  try {
    const raw = fs.readFileSync(path.join(userDataDir, 'gateway.json'), 'utf8');
    const cfg = JSON.parse(raw);
    if (typeof cfg?.capyDataDir === 'string' && cfg.capyDataDir.length > 0) setLegacyDataDir(cfg.capyDataDir);
  } catch { /* 没有配置就用默认探测 */ }
}

export async function startGateway(options: GatewayOptions = {}): Promise<GatewayHandle> {
  applyUserConfig(options.userDataDir);
  if (options.capyDataDir) { setAccountsDir(options.capyDataDir); setLogFile(options.capyDataDir); }
  return startModelGateway({ capy: createCapyBackend(), port: options.port });
}
