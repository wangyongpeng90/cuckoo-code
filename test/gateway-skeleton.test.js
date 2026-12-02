import { describe, it, expect } from 'vitest';
import { startModelGateway } from '../src/gateway/server.js';
import { createCapyBackend } from '../src/gateway/backends/capy/index.js';

// [261202-cedcea-builtin-model-gateway] 网关骨架：健康检查、模型目录、端口冲突提示

function gateway(port) {
  return startModelGateway({ capy: createCapyBackend(), port });
}

describe('内置模型网关骨架', () => {
  it('健康检查列出后端状态', async () => {
    const gw = await gateway(0);
    try {
      const res = await fetch('http://127.0.0.1:' + gw.port + '/health');
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.backends[0].id).toBe('capy');
      expect(body.backends[0].state).toBe('not_configured');
    } finally {
      await gw.close();
    }
  });

  it('/v1/models 给出对外模型', async () => {
    const gw = await gateway(0);
    try {
      const res = await fetch('http://127.0.0.1:' + gw.port + '/v1/models');
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.object).toBe('list');
      const ids = body.data.map((m) => m.id);
      expect(ids).toContain('deepseek/deepseek-v4.1-flash-ads');
      expect(body.data[0].owned_by).toBe('capy');
    } finally {
      await gw.close();
    }
  });

  it('未知路径回 404 且带错误码', async () => {
    const gw = await gateway(0);
    try {
      const res = await fetch('http://127.0.0.1:' + gw.port + '/nope');
      const body = await res.json();
      expect(res.status).toBe(404);
      expect(body.error.code).toBe('not_found');
    } finally {
      await gw.close();
    }
  });

  it('端口被占用时给出人话提示', async () => {
    const first = await gateway(0);
    try {
      await expect(gateway(first.port)).rejects.toThrow(/已被占用/);
    } finally {
      await first.close();
    }
  });
});
