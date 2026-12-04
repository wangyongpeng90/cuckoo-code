import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModelBackend } from './types.js';
import { GATEWAY_ERRORS, errorBody } from './errors.js';
import { handleResponses } from './backends/capy/responses.js';
import { handleChatCompletions } from './chat-completions.js';
import { DEFAULT_GATEWAY_PORT } from './endpoint.js';

/** 从 3100 起最多试 20 个端口：双开时第二个实例自然落到 3101。 */
const PORT_SCAN_LIMIT = 20;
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
  if (url.pathname === '/chat-completions' || url.pathname.startsWith('/chat-completions/')) {
    const raw = url.pathname.slice('/chat-completions'.length);
    const rest = raw.startsWith('/v1/') ? raw.slice(3) : raw;
    try {
      await handleChatCompletions(req, res, rest);
    } catch (e: any) {
      if (!res.headersSent) sendJson(res, 502, errorBody(GATEWAY_ERRORS.providerUnavailable, String(e?.message ?? e)));
      else res.end();
    }
    return;
  }
  sendJson(res, 404, errorBody(GATEWAY_ERRORS.notFound, '未知路径 ' + String(req.method) + ' ' + url.pathname));
}

function createGatewayServer(capy: ModelBackend): http.Server {
  return http.createServer((req, res) => {
    handle(req, res, capy).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, errorBody(GATEWAY_ERRORS.providerUnavailable, message));
      else res.end();
    });
  });
}

function listenOnce(server: http.Server, host: string, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/** 监听失败要给人话：EADDRINUSE 只在全部候选端口都试过之后才报。 */
function describeListenError(err: NodeJS.ErrnoException, host: string, port: number): Error {
  if (err.code === 'EACCES') return new Error('没有权限监听 ' + host + ':' + port);
  return err;
}

export async function startModelGateway(options: StartGatewayOptions): Promise<GatewayHandle> {
  const host = options.host ?? DEFAULT_HOST;
  const first = options.port ?? DEFAULT_GATEWAY_PORT;
  let lastError: NodeJS.ErrnoException | null = null;
  for (let offset = 0; offset < PORT_SCAN_LIMIT; offset++) {
    const port = first + offset;
    const server = createGatewayServer(options.capy);
    try {
      await listenOnce(server, host, port);
    } catch (err) {
      lastError = err as NodeJS.ErrnoException;
      try { server.close(); } catch { /* 没监听成功，关不掉也没关系 */ }
      if (lastError.code !== 'EADDRINUSE') throw describeListenError(lastError, host, port);
      continue;
    }
    if (offset > 0) console.warn('[gateway] 端口 ' + first + ' 被占用，改用 ' + port);
    const address = server.address();
    const actualPort = typeof address === 'object' && address !== null ? address.port : port;
    return {
      port: actualPort,
      close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
    };
  }
  throw new Error('端口 ' + first + '~' + (first + PORT_SCAN_LIMIT - 1) + ' 都被占用，内置模型网关无法启动');
}

