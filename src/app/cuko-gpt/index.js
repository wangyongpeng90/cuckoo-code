/**
 * 内置 ChatGPT Cuko API Provider —— 服务门面（给 Cuckoo 主进程用）
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/index.js 启动部分：
 *  - 上游是独立进程（npm start / 单文件 exe），模块加载即 listen，端口冲突直接 process.exit
 *  - 整合进 Cuckoo Code 后由主进程在 app.whenReady 后调用 createCukoGptService().start()，
 *    进程内起一个 http.Server；端口冲突只记 error 不退出整个应用
 *  - 数据目录由调用方指定（默认 <userData>/cuko-gpt），不再往安装目录写
 *
 * 返回的 service 对象同时暴露账号 / 配置方案操作，IPC 层直接调用，无需绕 HTTP。
 */
import path from 'node:path';
import { setDataDir, getDataDir, ensureDataDir } from './app-paths.js';
import { ensureRuntimeConfigFile, resolveRuntimeConfig, writeRuntimePort, writeRuntimeHeadless, runtimeConfigFile } from './runtime-config.js';
import { initLogFile, teeConsoleToFile, closeLogFile } from './logger.js';
import { createCukoServer, reloadSessions } from './server.js';
import { closeAllConnections } from './cdp-connection.js';
import { closeAllAccountBrowsers } from './core.js';
import * as admin from './admin.js';

/**
 * @param {{
 *   dataDir?: string,
 *   version?: string,
 *   adminHtmlPath?: string,
 *   skipChrome?: boolean,
 *   port?: number,
 * }} [options]
 */
export function createCukoGptService(options = {}) {
  const dataDir = options.dataDir || path.join(process.cwd(), 'cuko-gpt-data');
  const version = options.version || '0.0.0';
  const adminHtmlPath = options.adminHtmlPath || '';
  const skipChrome = options.skipChrome === true;
  const fixedPort = options.port; // 仅测试用：覆盖 config.json 的端口（0 = 系统分配）

  setDataDir(dataDir);
  ensureDataDir();

  let server = null;
  let running = false;
  let boundPort = 0;
  let boundHost = '127.0.0.1';
  let lastError = '';
  let startedAt = 0;
  let logFile = '';
  let starting = null;

  /** 启动 HTTP 服务（幂等；并发调用复用同一个 Promise） */
  async function start() {
    if (running && server) return { ok: true, port: boundPort, host: boundHost };
    if (starting) return starting;
    starting = (async () => {
      lastError = '';
      try {
        ensureRuntimeConfigFile();
        const cfg = resolveRuntimeConfig();
        const port = fixedPort !== undefined ? fixedPort : cfg.port;
        logFile = initLogFile();
        teeConsoleToFile();
        reloadSessions();
        const srv = createCukoServer({ version, adminHtmlPath, skipChrome });
        await new Promise((resolve) => {
          let settled = false;
          const done = (ok, err) => {
            if (settled) return;
            settled = true;
            if (!ok) lastError = err || '启动失败';
            resolve();
          };
          srv.once('error', (e) => done(false, e && e.code === 'EADDRINUSE'
            ? '端口 ' + port + ' 已被占用，请在 设置 → ChatGPT 本地服务 里换一个端口'
            : ((e && e.message) || '启动失败')));
          srv.listen(port, cfg.host, () => {
            const addr = srv.address();
            boundPort = addr && typeof addr === 'object' ? addr.port : port;
            boundHost = cfg.host;
            running = true;
            server = srv;
            startedAt = Date.now();
            console.log('[cuko-gpt] 运行在 http://' + boundHost + ':' + boundPort + '（端口来源：' + (fixedPort !== undefined ? '测试覆盖' : cfg.portSource) + '）');
            console.log('[cuko-gpt] 数据目录:', getDataDir());
            done(true);
          });
        });
      } catch (e) {
        lastError = (e && e.message) || String(e);
      }
      return { ok: running, port: boundPort, host: boundHost, error: lastError || undefined };
    })();
    try { return await starting; } finally { starting = null; }
  }

  /** 停止 HTTP 服务（幂等） */
  async function stop() {
    const srv = server;
    server = null;
    running = false;
    if (srv) {
      try { await closeAllConnections(); } catch (_) {}
      // Chrome 是 detached 启动的：停止服务 / 退出应用时主动优雅关闭，
      // 避免后台无头实例残留（占内存、占登录数据目录），并让 Cookie 落盘。
      try { await closeAllAccountBrowsers(3); } catch (_) {}
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; resolve(); };
        try { srv.close(finish); } catch (_) { finish(); }
        setTimeout(finish, 2000);
      });
    }
    closeLogFile();
    boundPort = 0;
    startedAt = 0;
    return { ok: true };
  }

  async function restart() {
    await stop();
    return start();
  }

  function getStatus() {
    return {
      running,
      port: boundPort,
      host: boundHost,
      baseUrl: running ? 'http://127.0.0.1:' + boundPort : '',
      dataDir: getDataDir(),
      logFile,
      configFile: runtimeConfigFile(),
      version,
      startedAt,
      error: lastError || '',
    };
  }

  function getRuntimeConfig() {
    const cfg = resolveRuntimeConfig();
    const status = getStatus();
    return { ...cfg, port: running ? boundPort : cfg.port, runningPort: status.port };
  }

  return {
    start,
    stop,
    restart,
    getStatus,
    getRuntimeConfig,
    /** 写端口到 config.json（不自动重启，调用方决定） */
    setPort: (port) => writeRuntimePort(port),
    /** 写浏览器运行方式（headless=true 后台无窗口）；对之后拉起的 Chrome 生效 */
    setBrowserHeadless: (headless) => writeRuntimeHeadless(headless),
    getDataDir,

    // ===== 管理操作（与 HTTP /api/* 同一套实现） =====
    listAccounts: () => admin.listAccounts(),
    createAccount: (data) => admin.createAccount(data, { skipChrome }),
    updateAccount: (id, patch) => admin.updateAccount(id, patch),
    deleteAccount: (id, purge) => admin.deleteAccount(id, purge),
    openAccount: (id) => admin.openAccount(id),
    checkAccount: (id) => admin.checkAccount(id),
    listProfiles: () => admin.listProfiles(),
    createProfile: (data) => admin.createProfile(data),
    updateProfile: (id, data) => admin.updateProfile(id, data),
    deleteProfile: (id) => admin.deleteProfile(id),
  };
}
