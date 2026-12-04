import type { BackendStatus, GatewayModel, ModelBackend } from '../../types.js';
import { EXPOSED_MODEL_IDS, fallbackCaps } from './catalog.js';
import { gatewayAccounts } from './accounts.js';
import { describeCredentials, getTunnelStatus, loadRuntimeConfig } from './runtime.js';

/**
 * [261202-cedcea] Capy 后端：模型目录来自旧 provider 的 config.json。
 *
 * 有账号时按「别名/模型 id」展开，一个账号一组；status 以账号设备在线数为准，
 * 没有账号才回落到旧 provider 的单账号凭据与隧道。
 */
export function createCapyBackend(): ModelBackend {
  const baseModels = () => {
    const cfg = loadRuntimeConfig();
    return cfg && cfg.models.length > 0
      ? cfg.models.filter((m) => m.enabled !== false).map((m) => ({ id: m.id, name: m.name || m.id }))
      : EXPOSED_MODEL_IDS.map((id) => ({ id, name: id }));
  };

  return {
    id: 'capy',
    async listModels(): Promise<GatewayModel[]> {
      const base = baseModels();
      const caps = fallbackCaps(base.map((m) => m.id));
      const pick = (m: { id: string; name: string }): GatewayModel => ({
        id: m.id,
        name: m.name,
        context: caps[m.id]?.context ?? null,
        output: caps[m.id]?.output ?? null,
      });

      const accounts = gatewayAccounts().filter((a) => a.alias);
      if (accounts.length === 0) {
        return describeCredentials().hasCredential ? base.map(pick) : [];
      }

      const out: GatewayModel[] = [];
      for (const account of accounts) {
        for (const m of base) {
          out.push({ ...pick(m), id: 'capy/' + account.alias + '/' + m.id, name: m.name + ' · capy · ' + account.alias });
        }
      }
      return out;
    },
    status(): BackendStatus {
      const accounts = gatewayAccounts().filter((a) => a.alias);
      if (accounts.length > 0) {
        const online = accounts.filter((a) => a.tunnel === 'ready').length;
        return online > 0
          ? { state: 'ready', detail: online + '/' + accounts.length + ' 个账号在线' }
          : { state: 'error', detail: '账号设备都离线了，重新登录可恢复' };
      }
      const cfg = loadRuntimeConfig();
      if (!cfg) return { state: 'not_configured', detail: '没有找到 Capy 数据目录' };
      const cred = describeCredentials();
      if (!cred.hasCredential) return { state: 'not_configured', detail: '没有找到 Capy 登录凭据' };
      if (!cred.hasDevice) return { state: 'error', detail: '没有设备凭据，无法接收工具调用' };
      const tunnel = getTunnelStatus();
      return tunnel === 'ready'
        ? { state: 'ready', detail: '设备在线' }
        : { state: 'error', detail: '设备隧道状态：' + tunnel };
    },
  };
}
