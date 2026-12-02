import type { BackendStatus, GatewayModel, ModelBackend } from '../../types.js';
import { EXPOSED_MODEL_IDS, fallbackCaps } from './catalog.js';

/**
 * [261202-cedcea] Capy 后端。
 *
 * P1 只实现模型目录：单轮（/v1/responses + realtime 订阅）在 P2 搬进来。
 * status 现在如实回报 not_configured，设置页才不会把「还没登录」显示成故障。
 */
export function createCapyBackend(): ModelBackend {
  return {
    id: 'capy',
    async listModels(): Promise<GatewayModel[]> {
      const caps = fallbackCaps(EXPOSED_MODEL_IDS);
      return EXPOSED_MODEL_IDS.map((id) => ({ id, name: id, context: caps[id].context, output: caps[id].output }));
    },
    status(): BackendStatus {
      return { state: 'not_configured', detail: 'Capy 登录与单轮在 P2 接入' };
    },
  };
}
