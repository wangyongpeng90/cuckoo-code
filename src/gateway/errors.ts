/** [261202-cedcea] 网关错误码：调用方按 code 分流，message 给人看。 */
export const GATEWAY_ERRORS = {
  notFound: 'not_found',
  providerUnavailable: 'provider_unavailable',
  modelNotFound: 'model_not_found',
} as const;

export type GatewayErrorCode = (typeof GATEWAY_ERRORS)[keyof typeof GATEWAY_ERRORS];

export interface GatewayErrorBody {
  error: { code: GatewayErrorCode; message: string };
}

export function errorBody(code: GatewayErrorCode, message: string): GatewayErrorBody {
  return { error: { code, message } };
}
