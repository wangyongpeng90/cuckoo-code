/**
 * 内置 ChatGPT Cuko API Provider —— HTTP 服务（Cuko API + 管理接口）
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/index.js：
 *  - 业务链路（解析请求 → 拿 CDP 连接 → 拦截 conversation 请求 → 填文本 → 点击发送 → 解析 SSE → 推 Cuko）保持原样
 *  - 与原版的差异：不再在模块加载时自动 listen / process.exit / 注册 SIGINT，
 *    改为 createCukoServer(options) 返回一个未监听的 http.Server，由 service 统一 start / stop
 *  - /api/* 管理路由改为调用 admin.js（与 Electron IPC 共用同一套实现）
 */
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getDataDir } from './app-paths.js';
import {
  getAccounts, resolveProfile, launchChrome, waitPort, activeModels,
} from './core.js';
import { randomInRange } from './default-config.js';
import { closeConnection, getConnection } from './cdp-connection.js';
import { createFrameDecoder, extractData } from './sse.js';
import { createExtractor, resolveStatus } from './extractor.js';
import { probeInput, waitInput, fillInput, triggerSend, checkLogin } from './chatgpt-driver.js';
import { normalizeInputItems } from './input.js';
import { loadSessions, saveSessions } from './session-store.js';
import { resolveRuntimeConfig, portInUseHint, runtimeConfigFile } from './runtime-config.js';
import * as admin from './admin.js';

/** Provider 会话映射（providerSessionId -> ChatGPT 会话信息）；首次使用时从磁盘恢复 */
let providerSessions = null;
function sessions() {
  if (!providerSessions) providerSessions = loadSessions();
  return providerSessions;
}
/** 服务重启时重新从磁盘读取会话映射 */
export function reloadSessions() {
  providerSessions = loadSessions();
  return providerSessions;
}

/** 已处理的 requestId，用于幂等检查 */
const processedRequestIds = new Set();

/** URL 匹配：POST /backend-api/(f/)?conversation */
const CONVERSATION_RE = /\/backend-api\/(?:f\/)?conversation\/?$/;
function isConversationRequest(url, method) {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  try {
    const u = new URL(url);
    if (u.hostname.indexOf('chatgpt.com') === -1 && u.hostname.indexOf('chat.openai.com') === -1) return false;
    return CONVERSATION_RE.test(u.pathname);
  } catch (_) { return false; }
}

/** 返回协议规定的 HTTP 错误 */
function sendHttpError(res, status, code, message) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ code, message }));
}

/** 无法取得真实 Token 数时，按字符数估算 */
function estimateTokens(value) {
  const text = String(value || '');
  let count = 0;
  let latinRun = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) {
      count += Math.ceil(latinRun / 4);
      latinRun = 0;
      count += 1;
    } else {
      latinRun += 1;
    }
  }
  return count + Math.ceil(latinRun / 4);
}

/** SSE 帧写出 */
function writeSse(res, event, data) {
  try {
    if (res.writableEnded) return;
    if (event) res.write('event: ' + event + '\n');
    res.write('data: ' + JSON.stringify(data) + '\n\n');
  } catch (_) {}
}

/** 处理一次 Cuko 请求（POST /v1/responses） */
async function handleCukoRequest(req, body, res) {
  const payload = body || {};
  const modelId = typeof payload.model === 'string' ? payload.model.trim() : '';
  const cuckSessionId = typeof payload.cuckSessionId === 'string' ? payload.cuckSessionId.trim() : '';
  const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
  const providerSessionId = typeof payload.providerSessionId === 'string' && payload.providerSessionId.trim()
    ? payload.providerSessionId.trim()
    : null;
  const requestType = payload.type || 'user';

  if (!cuckSessionId || !modelId || !requestId || !Array.isArray(payload.input)) {
    sendHttpError(res, 400, 'invalid_request', 'cuckSessionId、model、requestId 和 input（数组）均为必填项');
    return;
  }
  if (!['user', 'tool', 'compress'].includes(requestType)) {
    sendHttpError(res, 400, 'invalid_request', 'type 仅支持 user、tool、compress');
    return;
  }
  if (requestType === 'compress' && providerSessionId) {
    sendHttpError(res, 400, 'invalid_request', 'compress 请求不得携带 providerSessionId');
    return;
  }
  const norm = normalizeInputItems(payload.input);
  if (norm.items.some(i => i.kind === 'file')) {
    sendHttpError(res, 400, 'invalid_request', '当前 Provider 版本暂不支持文件输入');
    return;
  }
  if (norm.unknown.length) console.warn('[cuko-gpt] 未识别的输入项:', norm.unknown.join(', '));
  const texts = norm.items.map(i => i.text);
  const userText = texts.join(requestType === 'compress' ? '\n\n' : '\n').trim();
  if (requestType === 'compress') console.log('[cuko-gpt] 历史压缩请求：' + texts.length + ' 段，合并后 ' + userText.length + ' 字（强制新对话）');
  if (!userText) {
    sendHttpError(res, 400, 'invalid_request', 'input 中至少需要一条非空文本');
    return;
  }

  if (processedRequestIds.has(requestId)) {
    sendHttpError(res, 409, 'idempotency_conflict', 'requestId 已处理，不允许重复提交');
    return;
  }

  const sessionMap = sessions();
  const existingSession = providerSessionId ? sessionMap.get(providerSessionId) : null;
  if (providerSessionId && !existingSession) {
    sendHttpError(res, 400, 'invalid_request', 'providerSessionId 不存在或已失效，请重新创建会话');
    return;
  }
  if (existingSession && existingSession.cuckSessionId !== cuckSessionId) {
    sendHttpError(res, 400, 'invalid_request', 'providerSessionId 与 cuckSessionId 不匹配');
    return;
  }
  if (existingSession && existingSession.modelId !== modelId) {
    sendHttpError(res, 400, 'invalid_request', '续接会话时 model 必须与原会话一致；切换模型请使用 compress');
    return;
  }

  const account = getAccounts().find(a => a.modelId === modelId);
  if (!account) {
    sendHttpError(res, 400, 'invalid_request', 'Model not found: ' + modelId);
    return;
  }
  if (activeModels.has(modelId)) {
    sendHttpError(res, 429, 'rate_limit_exceeded', '该账号正在处理另一请求');
    return;
  }

  processedRequestIds.add(requestId);
  if (processedRequestIds.size > 10000) {
    processedRequestIds.delete(processedRequestIds.values().next().value);
  }

  const responseProviderSessionId = providerSessionId || randomUUID();
  const inputTokens = estimateTokens(userText);
  activeModels.add(modelId);
  const cfg = resolveProfile(account).values;

  let scope = null;
  let keepAliveTimer = null;
  let idleTimer = null;
  let totalTimer = null;
  let aborted = false;
  let timedOut = false;
  let dispatched = false;
  const IDLE_TIMEOUT_MS = 90000;
  const TOTAL_TIMEOUT_MS = Math.round((cfg.requestTimeoutSec || 600) * 1000);
  const KEEPALIVE_MS = 20000;

  const clearAllTimers = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
  };
  const shouldAbort = () => aborted || dispatched;

  // 客户端断开 → 中止（提前注册，覆盖连接、导航和输入框等待阶段）
  res.on('close', () => {
    if (!dispatched) {
      console.log('[cuko-gpt] 客户端断开');
      aborted = true;
      clearAllTimers();
      try { if (scope) scope.close(); } catch (_) {}
      activeModels.delete(modelId);
      dispatched = true;
    }
  });

  try {
    // 1) 拿连接（端口不通则启动 Chrome）
    let conn;
    try {
      conn = await getConnection(account);
      if (shouldAbort()) return;
    } catch (e) {
      if (shouldAbort()) return;
      console.log('[cuko-gpt] 连接失败，启动 Chrome:', account.modelId);
      launchChrome(account, cfg.targetUrl, cfg);
      const ok = await waitPort(account, cfg.connectPollMaxSec);
      if (shouldAbort()) return;
      if (!ok) { const e = new Error('Chrome 启动超时'); e.code = 'provider_unavailable'; throw e; }
      conn = await getConnection(account);
      if (shouldAbort()) return;
    }

    // 2) 登录态检查
    const login = await checkLogin(conn);
    if (shouldAbort()) return;
    if (login.loggedOut) {
      const error = new Error('账号未登录（URL=' + login.url + '），请先手动登录');
      error.code = 'authentication_required';
      throw error;
    }

    // 3) 导航判断（区分新对话 / 续接）：
    //  - 新对话（无 sessionMap 记录）→ 必须回到首页 https://chatgpt.com/
    //  - 续接（有 sessionMap 记录）→ 导航到 /c/<convId>（若当前不在该对话页）
    const wantConvId = existingSession ? existingSession.conversationId : null;
    const urlNow = (await conn.Runtime.evaluate({ expression: 'location.href', returnByValue: true })).result.value || '';
    if (shouldAbort()) return;
    let needNavigate = false;
    let targetUrl = cfg.targetUrl || 'https://chatgpt.com/';
    if (wantConvId) {
      if (urlNow.indexOf('/c/' + wantConvId) < 0) {
        needNavigate = true;
        targetUrl = 'https://chatgpt.com/c/' + wantConvId;
      }
    } else {
      const isRoot = /^https:\/\/chatgpt\.com\/?(\?.*)?$/.test(urlNow);
      if (!isRoot) {
        needNavigate = true;
        targetUrl = 'https://chatgpt.com/';
      }
    }
    if (needNavigate) {
      console.log('[cuko-gpt] 导航:', (wantConvId ? '续接 ' + wantConvId : '新对话'), '→', targetUrl, '（原 URL:', urlNow + '）');
      await conn.Page.navigate({ url: targetUrl });
      if (shouldAbort()) return;
      // 导航后不能只固定等 2.5s —— ProseMirror 编辑器挂载有延迟，
      // DOM 出现但 execCommand 写入无效（实测 written=0）。改为轮询 readyState，
      // 再多等 1.5s 让 React hydration 完成。
      const navStart = Date.now();
      let ready = false;
      while (Date.now() - navStart < 15000) {
        if (shouldAbort()) return;
        try {
          const st = await conn.Runtime.evaluate({ expression: "document.readyState", returnByValue: true });
          if (shouldAbort()) return;
          const rs = (st && st.result && st.result.value) || '';
          if (rs === 'complete') { ready = true; break; }
        } catch (_) {}
        await new Promise(r => setTimeout(r, 500));
      }
      console.log('[cuko-gpt] 导航后 readyState:', ready ? 'complete' : 'timeout', '耗时', Date.now() - navStart, 'ms');
      await new Promise(r => setTimeout(r, 1500));
      if (shouldAbort()) return;
    }

    // 4) 等输入框就绪（导航后可能还在加载，waitInput 内部已轮询）
    if (shouldAbort()) return;
    const inputReady = await waitInput(conn, cfg.pageReadyPollMaxSec);
    if (shouldAbort()) return;
    if (!inputReady) { const e = new Error('输入框未就绪（可能未登录或页面未加载）'); e.code = 'provider_unavailable'; throw e; }

    // 5) 建立 SSE 响应头
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 6) 建作用域 + 拦截
    scope = conn.createScope();
    let targetRequestId = null;
    let bufferedFed = false;
    const frameDecoder = createFrameDecoder();
    const extractor = createExtractor(null);

    // 边生成边推送
    let headSent = false;
    let sentText = '';
    let divergeWarned = false;
    const pushDelta = () => {
      if (res.writableEnded) return;
      const convId = (extractor.msgIds && extractor.msgIds.conversationId)
        || (existingSession && existingSession.conversationId);
      if (!convId) return; // 拿到 conversation_id 才开始推，保证 providerSessionId 可续接
      if (!headSent) {
        headSent = true;
        recordSession();
        writeSse(res, 'message', { cuckSessionId, providerSessionId: responseProviderSessionId, output: [] });
      }
      const cur = extractor.text;
      if (cur.length <= sentText.length) return;
      if (!cur.startsWith(sentText)) {
        if (!divergeWarned) { divergeWarned = true; console.warn('[cuko-gpt] 正文被改写（replace/truncate），暂停增量推送'); }
        return;
      }
      writeSse(res, 'message', { output: [cur.slice(sentText.length)] });
      sentText = cur;
    };

    const flushFrame = (frame) => {
      const r = extractData(frame);
      if (r == null) return;
      if (r === '[DONE]') { extractor.markDone(); return; }
      let parsed;
      try { parsed = JSON.parse(r); } catch (_) { return; }
      extractor.consume(parsed);
    };

    const feed = (chunkText) => {
      const frames = frameDecoder.push(chunkText);
      for (const f of frames) flushFrame(f);
      pushDelta();
      if (extractor.endTurn && !dispatched) {
        finishStream();
      }
    };

    const recordSession = () => {
      const convId = (extractor.msgIds && extractor.msgIds.conversationId)
        || (existingSession && existingSession.conversationId);
      if (convId) {
        sessions().set(responseProviderSessionId, {
          conversationId: convId,
          cuckSessionId,
          modelId,
          updatedAt: Date.now(),
        });
        saveSessions(sessions());
      }
    };

    const finishStream = (errorCode = null, errorMessage = null) => {
      if (dispatched) return;
      dispatched = true;
      clearAllTimers();
      try {
        const rest = frameDecoder.finish();
        for (const f of rest) flushFrame(f);
      } catch (_) {}
      recordSession();
      const sessionReady = sessions().has(responseProviderSessionId);

      const status = resolveStatus(extractor, aborted);
      const finalErrorCode = errorCode || (timedOut ? 'request_timeout' : null);
      const finalErrorMessage = errorMessage || (timedOut
        ? '响应超时，内容可能不完整'
        : null);

      if (finalErrorCode || status === 'error' || status === 'stopped' || !sessionReady) {
        writeSse(res, 'error', {
          code: finalErrorCode || 'provider_unavailable',
          message: finalErrorMessage || (!sessionReady
            ? '未能获取 ChatGPT conversation_id，无法建立可续接的 Provider 会话'
            : status === 'stopped'
              ? '生成已中断'
              : 'Provider 未能生成有效响应'),
        });
      } else {
        pushDelta();
        if (sentText.length !== extractor.textLen) {
          console.warn('[cuko-gpt] 增量与最终正文不一致：已推 ' + sentText.length + ' 字，最终 ' + extractor.textLen + ' 字');
        }

        const outputTokens = estimateTokens(extractor.text);
        writeSse(res, 'done', {
          finishReason: 'stop',
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
          providerSessionId: responseProviderSessionId,
        });
      }

      try { res.end(); } catch (_) {}
      try { if (scope) scope.close(); } catch (_) {}
      activeModels.delete(modelId);
    };

    const onTimeout = (reason) => {
      if (dispatched) return;
      timedOut = true;
      console.warn('[cuko-gpt] ' + reason + '，强制结束');
      finishStream('request_timeout', reason);
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => onTimeout('空闲超时（90s 无数据）'), IDLE_TIMEOUT_MS);
    };

    // 拦截 requestWillBeSent：命中则打开增量
    scope.Network.requestWillBeSent(async (params) => {
      try {
        const u = params.request && params.request.url;
        const m = params.request && params.request.method;
        if (!isConversationRequest(u, m)) return;
        if (targetRequestId) return; // 只认第一个（本次请求）
        targetRequestId = params.requestId;
        console.log('[cuko-gpt] 命中 conversation 请求:', account.modelId, targetRequestId);
        resetIdle();
        try {
          const sr = await conn.Network.streamResourceContent({ requestId: targetRequestId });
          if (sr && sr.bufferedData) {
            const init = Buffer.from(sr.bufferedData, 'base64').toString('utf8');
            if (init) { feed(init); bufferedFed = true; }
          }
        } catch (e) {
          console.warn('[cuko-gpt] streamResourceContent 失败:', e.message);
        }
      } catch (_) {}
    });

    scope.Network.dataReceived((params) => {
      if (!targetRequestId || params.requestId !== targetRequestId) return;
      if (!params.data) return;
      resetIdle();
      try {
        const chunk = Buffer.from(params.data, 'base64').toString('utf8');
        feed(chunk);
      } catch (e) {
        console.warn('[cuko-gpt] dataReceived 解析失败:', e.message);
      }
    });

    scope.Network.loadingFinished(async (params) => {
      if (!targetRequestId || params.requestId !== targetRequestId) return;
      console.log('[cuko-gpt] conversation 流结束:', targetRequestId);
      if (!bufferedFed && extractor.textLen === 0) {
        try {
          const body = await conn.Network.getResponseBody({ requestId: targetRequestId });
          let txt = body && body.body || '';
          if (body && body.base64Encoded) txt = Buffer.from(txt, 'base64').toString('utf8');
          if (txt) feed(txt);
        } catch (_) {}
      }
      finishStream();
    });

    scope.Network.loadingFailed((params) => {
      if (!targetRequestId || params.requestId !== targetRequestId) return;
      console.warn('[cuko-gpt] conversation 加载失败:', params.errorText);
      finishStream('provider_unavailable', 'ChatGPT 请求失败: ' + (params.errorText || '未知错误'));
    });

    // 7) 心跳 + 总超时
    keepAliveTimer = setInterval(() => {
      try { if (!res.writableEnded) res.write(': keepalive\n\n'); } catch (_) {}
    }, KEEPALIVE_MS);
    totalTimer = setTimeout(() => onTimeout('请求总超时（' + Math.round(TOTAL_TIMEOUT_MS / 1000) + 's）'), TOTAL_TIMEOUT_MS);

    // 8) 填文本 + 点击发送
    console.log('[cuko-gpt] 填文本:', userText.length, '字');
    const fill = await fillInput(conn, userText, undefined, shouldAbort);
    if (shouldAbort()) return;
    if (!fill.ok) { const e = new Error('填入文本失败: ' + JSON.stringify(fill)); e.code = 'provider_unavailable'; throw e; }
    await new Promise(r => setTimeout(r, randomInRange(cfg.preEnterWaitMinSec, cfg.preEnterWaitMaxSec)));
    if (shouldAbort()) return;

    console.log('[cuko-gpt] 触发发送');
    const send = await triggerSend(conn, 10000, shouldAbort);
    if (shouldAbort()) return;
    if (!send.ok) { const e = new Error('发送失败（输入框未被清空）'); e.code = 'provider_unavailable'; throw e; }
    console.log('[cuko-gpt] 已发送，method=' + send.method);

    // 等拦截到 conversation 请求（最多 30s）
    const waitStart = Date.now();
    while (!targetRequestId && Date.now() - waitStart < 30000) {
      if (shouldAbort()) return;
      await new Promise(r => setTimeout(r, 500));
      if (shouldAbort()) return;
    }
    if (!targetRequestId) { const e = new Error('30s 内未拦截到 conversation 请求'); e.code = 'provider_unavailable'; throw e; }

    // 到此进入流式等待（由 dataReceived / loadingFinished 驱动 finishStream）
  } catch (e) {
    clearAllTimers();
    try { if (scope) scope.close(); } catch (_) {}
    activeModels.delete(modelId);
    console.error('[cuko-gpt] 请求失败:', e.message);
    if (!dispatched) {
      dispatched = true;
      try {
        const errorCode = e.code || 'internal_error';
        const errorMessage = e.message || 'Provider 内部错误';
        if (!res.headersSent) {
          sendHttpError(res, errorCode === 'authentication_required' ? 401 : 500, errorCode, errorMessage);
        } else {
          writeSse(res, 'error', { code: errorCode, message: errorMessage });
          res.end();
        }
      } catch (_) {}
    }
  }
}

const MAX_BODY_BYTES = 50 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        const err = new Error('请求体过大（上限 50MB）');
        err.code = 'body_too_large';
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

/**
 * 只接受本机请求：Host 必须是回环地址；带 Origin 时必须同源。
 * 服务没有鉴权，如果任意网页都能 fetch 127.0.0.1:3001，就能偷偷改账号 / 删数据 / 消耗 ChatGPT 额度。
 * Cuko 客户端（主进程 fetch）不带 Origin，正常放行。
 */
function isAllowedLocalRequest(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return false;
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol !== 'http:' || u.host.toLowerCase() !== host) return false;
    } catch (_) { return false; }
  }
  return true;
}

/**
 * 创建 HTTP 服务（不监听；由 service.start 调用 server.listen）。
 * @param {{version?:string, adminHtmlPath?:string, skipChrome?:boolean}} [options]
 */
export function createCukoServer(options = {}) {
  const version = options.version || '0.0.0';
  const adminHtmlPath = options.adminHtmlPath || '';
  const skipChrome = options.skipChrome === true;

  function readAdminHtml() {
    if (adminHtmlPath) return fs.readFileSync(adminHtmlPath, 'utf8');
    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Cuckoo · 内置 ChatGPT 服务</title></head><body><h1>内置 ChatGPT 服务运行中</h1><p>请在 Cuckoo Code 的 设置 → ChatGPT 本地服务 里管理账号。</p><p>API: <code>GET /v1/models</code> · <code>POST /v1/responses</code></p></body></html>';
  }

  const server = http.createServer(async (req, res) => {
    if (!isAllowedLocalRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: only local requests are allowed');
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    const readJson = async () => { try { return JSON.parse((await readBody(req)) || '{}'); } catch (_) { return null; } };

    try {
      // 管理页（原 cuko-api-gpt 的管理台；Cuckoo 设置页已内置同样能力，这里保留给浏览器直接访问）
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        try {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(readAdminHtml());
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>内置 ChatGPT 服务</h1><p>管理页未就绪。API: GET /v1/models, POST /v1/responses</p>');
        }
        return;
      }

      // GET /v1/models
      if (req.method === 'GET' && pathname === '/v1/models') {
        const accounts = getAccounts();
        const data = accounts.map(a => ({ id: a.modelId, name: a.displayName || a.modelId }));
        json(200, { data });
        return;
      }

      // POST /v1/responses
      if (req.method === 'POST' && pathname === '/v1/responses') {
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw || '{}'); } catch (_) {
          sendHttpError(res, 400, 'invalid_request', '请求体不是有效 JSON');
          return;
        }
        await handleCukoRequest(req, body, res);
        return;
      }

      // ===== 管理 API（与 cuko-api-gpt 原管理接口保持一致） =====
      if (req.method === 'GET' && pathname === '/api/info') {
        const cfg = resolveRuntimeConfig();
        const addr = server.address();
        const port = addr && typeof addr === 'object' ? addr.port : cfg.port;
        json(200, {
          port, host: cfg.host, baseUrl: 'http://127.0.0.1:' + port,
          portSource: cfg.portSource, configFile: runtimeConfigFile(), version,
          headless: cfg.headless !== false,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/accounts') {
        const r = await admin.listAccounts();
        json(200, r.accounts);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/accounts') {
        const data = await readJson();
        if (!data) { json(400, { error: '请求体不是有效 JSON' }); return; }
        const r = await admin.createAccount(data, { skipChrome });
        if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
        json(200, { success: true, account: r.account });
        return;
      }

      const am = pathname.match(/^\/api\/accounts\/([^/]+)(\/open)?$/);
      if (am && ((am[2] && req.method === 'POST') || (!am[2] && (req.method === 'PUT' || req.method === 'DELETE')))) {
        const id = decodeURIComponent(am[1]);
        if (am[2]) {
          const r = await admin.openAccount(id);
          if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
          json(200, { success: true });
          return;
        }
        if (req.method === 'PUT') {
          const data = await readJson();
          if (!data) { json(400, { error: '请求体不是有效 JSON' }); return; }
          const r = admin.updateAccount(id, data);
          if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
          json(200, { success: true, account: r.account });
          return;
        }
        const r = await admin.deleteAccount(id, url.searchParams.get('purge') === '1');
        if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
        json(200, { success: true, purged: r.purged });
        return;
      }

      const hm = req.method === 'GET' && pathname.match(/^\/api\/accounts\/([^/]+)\/health$/);
      if (hm) {
        const r = await admin.checkAccount(decodeURIComponent(hm[1]));
        json(r.ok ? 200 : (r.status || 404), r);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/profiles') {
        const r = admin.listProfiles();
        json(200, { default: r.default, profiles: r.profiles, labels: r.labels });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/profiles') {
        const data = await readJson();
        if (!data) { json(400, { error: '请求体不是有效 JSON' }); return; }
        const r = admin.createProfile(data);
        if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
        json(200, r.profile);
        return;
      }
      const pm = pathname.match(/^\/api\/profiles\/([^/]+)$/);
      if (pm && (req.method === 'PUT' || req.method === 'DELETE')) {
        const id = decodeURIComponent(pm[1]);
        if (req.method === 'PUT') {
          const data = await readJson();
          if (!data) { json(400, { error: '请求体不是有效 JSON' }); return; }
          const r = admin.updateProfile(id, data);
          if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
          json(200, r.profile);
          return;
        }
        const r = admin.deleteProfile(id);
        if (!r.ok) { json(r.status || 400, { error: r.error }); return; }
        json(200, { success: true, affectedAccounts: r.affectedAccounts });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (e) {
      console.error('[cuko-gpt] HTTP 错误:', e && e.message);
      try {
        const tooLarge = !!(e && e.code === 'body_too_large');
        const message = (e && e.message) || 'HTTP 服务内部错误';
        if (!res.headersSent && !res.writableEnded) {
          sendHttpError(res, tooLarge ? 413 : 500, tooLarge ? 'invalid_request' : 'internal_error', message);
        } else if (!res.writableEnded) {
          if (req.method === 'POST' && pathname === '/v1/responses') {
            writeSse(res, 'error', { code: 'internal_error', message });
          }
          res.end();
        }
      } catch (_) {}
    }
  });

  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') console.error('[cuko-gpt] ' + portInUseHint(resolveRuntimeConfig().port));
    else console.error('[cuko-gpt] HTTP 启动失败:', e && e.message);
  });

  return server;
}
