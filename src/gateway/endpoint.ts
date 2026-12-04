/**
 * 内置模型网关的实际端口。
 *
 * 单实例从 3100 起探测；端口被占（双开、旧版 cuko-provider-capy 残留）时
 * server.ts 会 +1 重试，成功后把最终端口写到这里，provider baseUrl 与日志统一读它。
 */
export const DEFAULT_GATEWAY_PORT = 3100;

let activePort = DEFAULT_GATEWAY_PORT;

export function getGatewayPort(): number {
  return activePort;
}

export function setGatewayPort(port: number): void {
  activePort = port;
}

export function gatewayBaseUrl(): string {
  return 'http://127.0.0.1:' + activePort;
}
