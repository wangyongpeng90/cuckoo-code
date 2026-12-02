#!/usr/bin/env node
/**
 * [261201-m7x2qd-cuko-cli-provider] cuko 命令行客户端。
 * 只做三件事：解析参数 -> 连本地通道（连不上就拉起应用）-> 打印结果与退出码。
 * 真正的写库逻辑在主进程（src/app/cli-server.ts），这里不碰数据库。
 */
'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const EXIT = { ok: 0, usage: 2, unavailable: 3, modelsFailed: 4, auth: 5 };
const SESSION_DIR = process.env.CUCKOO_SESSION_DIR || 'cuckoo-ai-pro-session';

function print(line) { try { fs.writeSync(1, line + '\n'); } catch { /* ignore */ } }
function printErr(line) { try { fs.writeSync(2, line + '\n'); } catch { /* ignore */ } }
function fail(message, code) { printErr(message); process.exit(code); }

function userDataDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || '', SESSION_DIR);
  if (process.platform === 'darwin') return path.join(process.env.HOME || '', 'Library', 'Application Support', SESSION_DIR);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), SESSION_DIR);
}

/** 与主进程 cliPaths() 保持一致的通道位置 */
function socketPath(dir) {
  if (process.platform === 'win32') {
    const safe = String(dir).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
    return '\\\\.\\pipe\\cukocode-' + safe;
  }
  return path.join(dir, 'cuko-cli.sock');
}

function readToken(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function parseArgs(argv) {
  const out = { args: [], flags: {} };
  const bare = { json: true, help: true, 'key-stdin': true, 'no-start': true };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (item.startsWith('--')) {
      const key = item.slice(2);
      if (bare[key]) { out.flags[key] = true; continue; }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { out.flags[key] = true; continue; }
      out.flags[key] = next;
      i++;
    } else {
      out.args.push(item);
    }
  }
  return out;
}

function readStdinLine() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      if (buf.indexOf('\n') >= 0) {
        process.stdin.pause();
        resolve(buf.split('\n')[0].trim());
      }
    });
    process.stdin.on('end', () => resolve(buf.trim()));
    process.stdin.on('error', () => resolve(buf.trim()));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryConnect(target) {
  return new Promise((resolve) => {
    const socket = net.connect(target);
    const onError = () => { socket.destroy(); resolve(null); };
    socket.once('error', onError);
    socket.once('connect', () => { socket.removeListener('error', onError); resolve(socket); });
  });
}

function sendRequest(socket, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('等待应用响应超时')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf.slice(0, idx)));
      } catch {
        reject(new Error('应用返回的不是合法 JSON'));
      }
      socket.destroy();
    });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
    try { socket.write(JSON.stringify(payload) + '\n'); } catch (err) { clearTimeout(timer); reject(err); }
  });
}

/** 从 resources/cli 往上两层就是安装根目录 */
function spawnApp() {
  const root = path.resolve(__dirname, '..', '..');
  const candidates = process.platform === 'win32'
    ? [path.join(root, 'Cuckoo-Code.exe'), path.join(root, 'cuckoo-code.exe')]
    : [path.join(root, 'Cuckoo-Code'), path.join(root, 'cuckoo-code')];
  for (const exe of candidates) {
    if (!fs.existsSync(exe)) continue;
    try {
      const child = childProcess.spawn(exe, [], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    } catch { /* 试下一个 */ }
  }
  return false;
}

function usage() {
  print('用法：');
  print('  cuko provider add --url <地址> [--name 名称] [--protocol openai|cuko] [--id 标识] [--key-stdin] [--json]');
  print('');
  print('退出码：0 成功 / 2 参数错误 / 3 应用不可用 / 4 已保存但拉模型失败 / 5 鉴权失败');
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const command = parsed.args[0];
  const sub = parsed.args[1];
  if (parsed.flags.help) {
    usage();
    process.exit(EXIT.ok);
    return;
  }
  if (!command) {
    usage();
    process.exit(EXIT.usage);
    return;
  }
  if (command !== 'provider' || sub !== 'add') {
    fail('未知命令：' + parsed.args.join(' '), EXIT.usage);
    return;
  }
  const url = typeof parsed.flags.url === 'string' ? parsed.flags.url : '';
  if (!url) {
    fail('缺少 --url', EXIT.usage);
    return;
  }
  const dir = userDataDir();
  const target = socketPath(dir);
  const tokenPath = path.join(dir, 'cuko-cli.token');

  let apiKey = null;
  if (parsed.flags['key-stdin']) apiKey = await readStdinLine();

  let socket = await tryConnect(target);
  if (!socket) {
    if (parsed.flags['no-start']) {
      fail('Cuckoo Code 没有运行（--no-start 已关闭自动启动）', EXIT.unavailable);
      return;
    }
    if (!spawnApp()) {
      fail('找不到 Cuckoo-Code 可执行文件，请先启动应用', EXIT.unavailable);
      return;
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await sleep(250);
      socket = await tryConnect(target);
      if (socket) break;
    }
    if (!socket) {
      fail('等待 Cuckoo Code 启动超时（15 秒）', EXIT.unavailable);
      return;
    }
  }

  const payload = {
    id: '1',
    token: readToken(tokenPath),
    cmd: 'provider.add',
    args: {
      url,
      name: typeof parsed.flags.name === 'string' ? parsed.flags.name : '',
      protocol: typeof parsed.flags.protocol === 'string' ? parsed.flags.protocol : '',
      id: typeof parsed.flags.id === 'string' ? parsed.flags.id : '',
      apiKey,
    },
  };

  let response;
  try {
    response = await sendRequest(socket, payload, 30000);
  } catch (err) {
    fail(String((err && err.message) || err), EXIT.unavailable);
    return;
  }

  if (parsed.flags.json) {
    print(JSON.stringify(response));
  } else if (response && response.ok) {
    const data = response.data || {};
    let line = '已配置 Provider「' + (data.name || '') + '」：' + (data.modelCount || 0) + ' 个模型';
    if (data.activeSet) line += '，已设为默认模型';
    print(line);
  } else if (response && response.error) {
    printErr(response.error);
  }

  const code = response && response.ok ? EXIT.ok : (response && response.code) || EXIT.usage;
  process.exit(code);
}

main().catch((err) => {
  printErr(String((err && err.stack) || err));
  process.exit(1);
});
