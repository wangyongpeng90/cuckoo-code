import { createCapyBackend } from './backends/capy/index.js';
import { startModelGateway } from './server.js';
import type { GatewayHandle } from './server.js';

/**
 * [261202-cedcea] 内置模型网关的启动入口。
 *
 * 主进程只调这一个函数：端口固定 3100，后端在这里装配。
 * P1 只有 Capy 的模型目录；P2 接单轮，之后接 croli。
 */
export async function startGateway(options: { port?: number } = {}): Promise<GatewayHandle> {
  return startModelGateway({ capy: createCapyBackend(), port: options.port });
}
