/**
 * [261202-cedcea] Capy 对外暴露的模型与兜底思考档位。
 *
 * 从 cuko-provider-capy 的 src/catalog.js 原样搬来：-ads 免费变体不出现在上游目录里，
 * 档位要从对应基础模型推；推不到就用这张兜底表，绝不因为目录拉不到就没有档位可选。
 */

export const EXPOSED_MODEL_IDS = [
  'deepseek/deepseek-v4.1-flash-ads',
  'zai/glm-5.3-flash-ads',
  'particle/particle-1',
] as const;

const FALLBACK_EFFORTS: Record<string, readonly string[]> = {
  'deepseek/deepseek-v4.1-flash-ads': ['low', 'high', 'max'],
  'zai/glm-5.3-flash-ads': ['low', 'high', 'max'],
  'particle/particle-1': ['low', 'medium', 'high'],
};

export const DEFAULT_EFFORT: Record<string, string> = {
  'deepseek/deepseek-v4.1-flash-ads': 'max',
  'zai/glm-5.3-flash-ads': 'max',
  'particle/particle-1': 'high',
};

export interface ModelCaps {
  efforts: string[];
  defaultEffort: string;
  context: number | null;
  output: number | null;
}

export function fallbackCaps(ids: readonly string[]): Record<string, ModelCaps> {
  const out: Record<string, ModelCaps> = {};
  for (const id of ids) {
    const efforts = [...(FALLBACK_EFFORTS[id] ?? ['low', 'medium', 'high'])];
    out[id] = {
      efforts,
      defaultEffort: DEFAULT_EFFORT[id] ?? efforts[Math.floor(efforts.length / 2)],
      context: null,
      output: null,
    };
  }
  return out;
}
