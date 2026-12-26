/**
 * [261226-cuko-gpt-embedded] 后台运行 Chrome（headless）测试
 * 覆盖：启动参数拼装（默认无头 / 显示窗口 / 配置覆盖）、config.json 的 headless 持久化、
 *      /api/info 返回 headless、关闭未运行的浏览器为安全 no-op。
 * 不真正拉起 Chrome：只验证参数与配置。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCukoGptService } from '../src/app/cuko-gpt/index.js';
import {
  buildChromeArgs, closeAccountBrowser, closeAllAccountBrowsers, getLaunchMode, resolveProfile,
} from '../src/app/cuko-gpt/core.js';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cuko-gpt-bg-test-'));
let svc;
let base = '';

beforeAll(async () => {
  svc = createCukoGptService({ dataDir: DATA_DIR, version: '9.9.9-test', port: 0, skipChrome: true });
  const r = await svc.start();
  expect(r.ok).toBe(true);
  base = 'http://127.0.0.1:' + r.port;
});

afterAll(async () => {
  if (svc) await svc.stop();
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

describe('Chrome 启动参数（后台运行）', () => {
  const account = { modelId: 'gpt-main', debugPort: 9399 };
  const cfg = resolveProfile(account).values;

  it('默认以无头模式启动，不显示窗口', () => {
    const { args, headless } = buildChromeArgs(account, 'https://chatgpt.com/', cfg);
    expect(headless).toBe(true);
    expect(args).toContain('--headless=new');
    expect(args).toContain('--remote-debugging-port=9399');
    expect(args).toContain('--user-data-dir=' + path.join(DATA_DIR, 'profiles', 'gpt-main'));
    expect(args[args.length - 1]).toBe('https://chatgpt.com/');
  });

  it('visible=true（显示窗口登录）不带 --headless', () => {
    const { args, headless } = buildChromeArgs(account, 'https://chatgpt.com/', cfg, { visible: true });
    expect(headless).toBe(false);
    expect(args).not.toContain('--headless=new');
    expect(args).toContain('--remote-debugging-port=9399');
  });

  it('显式 headless:false 不带 --headless', () => {
    const { args, headless } = buildChromeArgs(account, 'https://chatgpt.com/', cfg, { headless: false });
    expect(headless).toBe(false);
    expect(args).not.toContain('--headless=new');
  });

  it('无头模式用普通 Chrome UA，不带 HeadlessChrome 标识', () => {
    const { args } = buildChromeArgs(account, 'https://chatgpt.com/', cfg);
    const uaArg = args.find((a) => a.startsWith('--user-agent='));
    expect(uaArg).toBeTruthy();
    expect(uaArg).toContain('Chrome/');
    expect(uaArg).not.toContain('Headless');
    const visible = buildChromeArgs(account, 'https://chatgpt.com/', cfg, { visible: true });
    expect(visible.args.find((a) => a.startsWith('--user-agent='))).toBeFalsy();
  });

  it('extraArgs 里自己指定 UA 时不覆盖', () => {
    const { args } = buildChromeArgs(account, 'https://chatgpt.com/', { ...cfg, extraArgs: '--user-agent=CustomUA' });
    const uas = args.filter((a) => a.startsWith('--user-agent='));
    expect(uas).toEqual(['--user-agent=CustomUA']);
  });

  it('extraArgs 仍会拼进参数', () => {
    const { args } = buildChromeArgs(account, 'https://chatgpt.com/', { ...cfg, extraArgs: '--lang=zh-CN --foo' });
    expect(args).toContain('--lang=zh-CN');
    expect(args).toContain('--foo');
  });

  it('配置 headless=false 后默认改为显示窗口', () => {
    svc.setBrowserHeadless(false);
    try {
      const { args, headless } = buildChromeArgs(account, 'https://chatgpt.com/', cfg);
      expect(headless).toBe(false);
      expect(args).not.toContain('--headless=new');
    } finally {
      svc.setBrowserHeadless(true);
    }
  });
});

describe('headless 配置持久化与状态', () => {
  it('默认开启，写入 config.json 后能读回', () => {
    expect(svc.getRuntimeConfig().headless).toBe(true);
    const w = svc.setBrowserHeadless(false);
    expect(w.ok).toBe(true);
    expect(w.headless).toBe(false);
    const file = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
    expect(file.headless).toBe(false);
    expect(svc.getRuntimeConfig().headless).toBe(false);
    expect(svc.setBrowserHeadless(true).ok).toBe(true);
    expect(svc.getRuntimeConfig().headless).toBe(true);
  });

  it('GET /api/info 返回 headless', async () => {
    const res = await fetch(base + '/api/info');
    const j = await res.json();
    expect(j.headless).toBe(true);
  });
});

describe('关闭浏览器', () => {
  it('端口未监听时返回 false 且不抛异常', async () => {
    const ok = await closeAccountBrowser({ modelId: 'not-running', debugPort: 1 }, 1);
    expect(ok).toBe(false);
    expect(getLaunchMode('not-running')).toBe('');
  });

  it('显示窗口登录：不存在的账号返回 404', async () => {
    const r = await svc.openAccount('no-such-account');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
  });

  it('批量关闭：没有账号或账号离线时安全返回 0', async () => {
    expect(await closeAllAccountBrowsers(1, 200)).toBe(0);
    const a = await svc.createAccount({ modelId: 'offline-acc' });
    expect(a.ok).toBe(true);
    try {
      expect(await closeAllAccountBrowsers(1, 200)).toBe(0);
    } finally {
      await svc.deleteAccount('offline-acc', true);
    }
  });
});
