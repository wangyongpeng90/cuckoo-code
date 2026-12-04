/**
 * [261202-cedcea] 网关侧的账号视图：模型 id 前缀、组织与实时状态都从这里取。
 *
 * 账号存在 <安装目录>/cuko-api-provider-capy-data/accounts.json，
 * 与主进程的 capy 账号模块共用同一份，避免两套实现漂移。
 */
import { ensureOrgId, listAccounts, mintSessionToken } from '../../../app/capy-account.js';
import type { CapyAccountRecord, TunnelStatus } from '../../../app/capy-account.js';

export type GatewayAccount = CapyAccountRecord & { tunnel: TunnelStatus; tunnelDetail: string };

let accountsDir = '';

export function setAccountsDir(dir: string): void {
  accountsDir = dir;
}

export function gatewayAccounts(): GatewayAccount[] {
  if (!accountsDir) return [];
  try {
    return listAccounts(accountsDir);
  } catch {
    return [];
  }
}

export function accountOrgId(account: GatewayAccount): Promise<string | null> {
  return ensureOrgId(accountsDir, account);
}

export { mintSessionToken };
