import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModelBackend } from './types.js';
import { GATEWAY_ERRORS, errorBody } from './errors.js';
import { handleResponses } from './backends/capy/responses.js';

/** 端口固定 3100：老用户的 baseUrl 本来就是它，升级后不用改任何配置。 */
const DEFAULT_PORT = 3100;
const DEFAULT_HOST = '127.0.0.1';

export interface StartGatewayOptions {
  capy: ModelBackend;
  port?: number;
  host?: string;
}

export interface GatewayHandle {
  port: number;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function handle(req: IncomingMessage, res: ServerResponse, capy: ModelBackend): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { ok: true, backends: [{ id: capy.id, ...capy.status() }] });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    const models = await capy.listModels();
    sendJson(res, 200, {
      object: 'list',
      data: models.map((m) => ({ id: m.id, object: 'model', owned_by: capy.id, name: m.name, context: m.context, output: m.output })),
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/responses') {
    await handleResponses(req, res);
    return;
  }
  sendJson(res, 404, errorBody(GATEWAY_ERRORS.notFound, '未知路径 ' + String(req.method) + ' ' + url.pathname));
}

/** 监听失败要给人话：EADDRINUSE 在用户眼里只是一个看不懂的系统错误。 */
function describeListenError(err: NodeJS.ErrnoException, host: string, port: number): Error {
  if (err.code === 'EADDRINUSE') {
    return new Error(
      '端口 ' + port + ' 已被占用：可能是旧版 cuko-provider-capy 进程还在运行。' +
      '请先关闭它，内置模型网关会接管这个端口。',
    );
  }
  if (err.code === 'EACCES') return new Error('没有权限监听 ' + host + ':' + port);
  return err;
}

export async function startModelGateway(options: StartGatewayOptions): Promise<GatewayHandle> {
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;
  const server = http.createServer((req, res) => {
    handle(req, res, options.capy).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, errorBody(GATEWAY_ERRORS.providerUnavailable, message));
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening);
      reject(describeListenError(err, host, port));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  return {
    port: actualPort,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}
