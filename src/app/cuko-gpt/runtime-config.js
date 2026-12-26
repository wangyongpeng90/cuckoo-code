/**
 * 运行时配置（端口 / 监听地址）
 *
 * 移植自 wangtunan90/cuko-api-gpt 的 bridge/runtime-config.js。
 * 优先级：内置默认 < <数据目录>/config.json < 环境变量 CUKO_HTTP_PORT。
 * 原版在模块加载时就把配置文件路径定死，整合版改为按调用时的数据目录解析，
 * 这样服务重启 / 换数据目录都能生效。
 */
import fs from 'node:fs';
import { getDataDir, ensureDataDir } from './app-paths.js';

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  port: 3001, // 与 one-chrome-ex（3000）区分
  host: '127.0.0.1',
  // [261226] 后台运行 Chrome：默认开启（--headless=new，不显示窗口）。
  // 需要人工登录时在设置页点「显示窗口登录」，或在 config.json 里改成 false 恢复始终显示窗口。
  headless: true,
});

/** 当前数据目录下的 config.json 路径 */
export function runtimeConfigFile() {
  return `${getDataDir()}/config.json`;
}

export function readRuntimeConfig() {
  const file = runtimeConfigFile();
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  } catch (e) {
    console.warn('[cuko-gpt] config.json 解析失败，忽略该文件:', e.message);
    return {};
  }
}

export function ensureRuntimeConfigFile() {
  const file = runtimeConfigFile();
  if (fs.existsSync(file)) return false;
  try {
    ensureDataDir();
    const body = {
      _说明: [
        '改完这个文件后重启内置 ChatGPT 服务才生效（也可以在 设置 → ChatGPT 本地服务 里改端口）。',
        'port：HTTP 监听端口，默认 3001。',
        'host：监听地址，默认 127.0.0.1（只有本机能访问）。本项目没有鉴权，不建议改成 0.0.0.0。',
        'headless：true = 自动拉起的 Chrome 在后台无窗口运行（默认）；false = 显示浏览器窗口。',
        '环境变量 CUKO_HTTP_PORT 优先级高于本文件。',
      ],
      port: DEFAULT_RUNTIME_CONFIG.port,
      host: DEFAULT_RUNTIME_CONFIG.host,
      headless: DEFAULT_RUNTIME_CONFIG.headless,
    };
    fs.writeFileSync(file, JSON.stringify(body, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.warn('[cuko-gpt] 写入默认配置失败:', e.message);
    return false;
  }
}

export function resolveRuntimeConfig() {
  const file = readRuntimeConfig();
  let port = DEFAULT_RUNTIME_CONFIG.port;
  let host = DEFAULT_RUNTIME_CONFIG.host;
  let headless = DEFAULT_RUNTIME_CONFIG.headless;
  let portSource = '默认值';
  if (file.port !== undefined) {
    const n = Number(file.port);
    if (Number.isInteger(n) && n > 0 && n < 65536) { port = n; portSource = 'config.json'; }
    else console.warn('[cuko-gpt] config.json 里的 port 不合法（' + JSON.stringify(file.port) + '），已忽略');
  }
  if (typeof file.host === 'string' && file.host.trim()) host = file.host.trim();
  if (typeof file.headless === 'boolean') headless = file.headless;
  const envPort = process.env.CUKO_HTTP_PORT;
  if (envPort !== undefined && envPort !== '') {
    const n = Number(envPort);
    if (Number.isInteger(n) && n > 0 && n < 65536) { port = n; portSource = '环境变量 CUKO_HTTP_PORT'; }
    else console.warn('[cuko-gpt] 环境变量 CUKO_HTTP_PORT 不合法（' + JSON.stringify(envPort) + '），已忽略');
  }
  return { port, host, headless, portSource, configFile: runtimeConfigFile() };
}

/** 把端口写回 config.json（保留文件里的其它字段） */
export function writeRuntimePort(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    return { ok: false, error: '端口必须是 1~65535 的整数' };
  }
  const file = runtimeConfigFile();
  let current = {};
  try {
    if (fs.existsSync(file)) current = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (_) { current = {}; }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
  current.port = n;
  if (current.host === undefined) current.host = DEFAULT_RUNTIME_CONFIG.host;
  try {
    ensureDataDir();
    fs.writeFileSync(file, JSON.stringify(current, null, 2), 'utf8');
    return { ok: true, port: n };
  } catch (e) {
    return { ok: false, error: '写入 config.json 失败: ' + e.message };
  }
}

/** 把 headless 写回 config.json（保留文件里的其它字段） */
export function writeRuntimeHeadless(headless) {
  const file = runtimeConfigFile();
  let current = {};
  try {
    if (fs.existsSync(file)) current = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (_) { current = {}; }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
  current.headless = headless !== false;
  if (current.port === undefined) current.port = DEFAULT_RUNTIME_CONFIG.port;
  if (current.host === undefined) current.host = DEFAULT_RUNTIME_CONFIG.host;
  try {
    ensureDataDir();
    fs.writeFileSync(file, JSON.stringify(current, null, 2), 'utf8');
    return { ok: true, headless: current.headless };
  } catch (e) {
    return { ok: false, error: '写入 config.json 失败: ' + e.message };
  }
}

export function portInUseHint(port) {
  const file = runtimeConfigFile();
  return [
    '端口 ' + port + ' 已被占用。可以：',
    '  1) 在 设置 → ChatGPT 本地服务 里换一个端口并重启服务；',
    '  2) 或编辑 ' + file + '，把 port 改成别的值后重启 Cuckoo；',
    '  3) 或关掉占用该端口的程序（Windows 下用 netstat -ano | findstr :' + port + ' 查 PID）。',
  ].join('\n');
}
