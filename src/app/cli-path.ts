/**
 * [261201-m7x2qd-cuko-cli-provider] 把 cuko 命令注册进 PATH。
 * Windows 交给 resources/cli/path-add.ps1（写 HKCU\\Environment 并广播 WM_SETTINGCHANGE）；
 * macOS/Linux 在已在 PATH 里的目录建软链；便携版跳过。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface PathResult {
  ok: boolean;
  action: 'added' | 'removed' | 'exists' | 'skipped' | 'failed';
  target?: string;
  reason?: string;
}

/** 启动时调用一次：缺了才补，已有就不动（用户手动删掉也能恢复） */
export function ensureCukoOnPath(opts: { cliDir: string; portable?: boolean }): PathResult {
  const cliDir = String((opts && opts.cliDir) || '');
  if (!cliDir || !fs.existsSync(cliDir)) return { ok: false, action: 'skipped', reason: '找不到 cli 目录' };
  if (opts && opts.portable) return { ok: true, action: 'skipped', reason: '便携版不写 PATH' };
  if (process.platform === 'win32') return ensureOnWindows(cliDir);
  return ensureOnPosix(cliDir);
}

function ensureOnWindows(cliDir: string): PathResult {
  const script = path.join(cliDir, 'path-add.ps1');
  if (!fs.existsSync(script)) return { ok: false, action: 'failed', reason: '缺少 path-add.ps1' };
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Dir', cliDir], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const text = String(out || '').trim().toLowerCase();
    if (text.indexOf('added') >= 0) return { ok: true, action: 'added', target: cliDir };
    if (text.indexOf('exists') >= 0) return { ok: true, action: 'exists', target: cliDir };
    return { ok: false, action: 'failed', target: cliDir, reason: text.slice(0, 200) };
  } catch (err: any) {
    return { ok: false, action: 'failed', target: cliDir, reason: String((err && err.message) || err) };
  }
}

function ensureOnPosix(cliDir: string): PathResult {
  const home = process.env.HOME || '';
  const source = path.join(cliDir, 'cuko');
  const candidates = [path.join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const target = path.join(dir, 'cuko');
      let linked = false;
      try {
        const existing = fs.lstatSync(target);
        if (!existing.isSymbolicLink()) continue;
        if (fs.readlinkSync(target) === source) return { ok: true, action: 'exists', target };
        fs.unlinkSync(target);
        linked = true;
      } catch { /* 不存在，继续建 */ }
      fs.symlinkSync(source, target);
      return { ok: true, action: 'added', target };
    } catch { /* 权限不足就试下一个 */ }
  }
  return { ok: false, action: 'failed', reason: '没有可写的 PATH 目录' };
}

/** 从 PATH 里摘掉 cuko（设置页关掉开关时用） */
export function removeCukoFromPath(opts: { cliDir: string }): PathResult {
  const cliDir = String((opts && opts.cliDir) || '');
  if (!cliDir) return { ok: false, action: 'skipped', reason: '缺少 cli 目录' };
  if (process.platform === 'win32') return removeOnWindows(cliDir);
  return removeOnPosix(cliDir);
}

/** cuko 是否已经在 PATH 里 */
export function cliPathRegistered(opts: { cliDir: string }): boolean {
  const cliDir = String((opts && opts.cliDir) || '');
  if (!cliDir) return false;
  if (process.platform === 'win32') return windowsHasDir(cliDir);
  const source = path.join(cliDir, 'cuko');
  const home = process.env.HOME || '';
  const candidates = [path.join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];
  for (const dir of candidates) {
    try {
      const target = path.join(dir, 'cuko');
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() && fs.readlinkSync(target) === source) return true;
    } catch { /* ignore */ }
  }
  return false;
}

function removeOnWindows(cliDir: string): PathResult {
  const script = path.join(cliDir, 'path-remove.ps1');
  if (!fs.existsSync(script)) return { ok: false, action: 'failed', reason: '缺少 path-remove.ps1' };
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Dir', cliDir], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const text = String(out || '').trim().toLowerCase();
    if (text.indexOf('removed') >= 0) return { ok: true, action: 'removed', target: cliDir };
    return { ok: true, action: 'exists', target: cliDir };
  } catch (err: any) {
    return { ok: false, action: 'failed', target: cliDir, reason: String((err && err.message) || err) };
  }
}

function removeOnPosix(cliDir: string): PathResult {
  const source = path.join(cliDir, 'cuko');
  const home = process.env.HOME || '';
  const candidates = [path.join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];
  let removed = false;
  for (const dir of candidates) {
    try {
      const target = path.join(dir, 'cuko');
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() && fs.readlinkSync(target) === source) {
        fs.unlinkSync(target);
        removed = true;
      }
    } catch { /* ignore */ }
  }
  return { ok: true, action: removed ? 'removed' : 'exists', reason: removed ? undefined : '本来就不在 PATH 里' };
}

function windowsHasDir(dir: string): boolean {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8', windowsHide: true });
    const line = String(out || '').split('\n').find((l) => /Path\s+REG_/i.test(l) || '');
    const value = String(line).replace(/.*REG_(EXPAND_)?SZ\s+/i, '').trim();
    const norm = (s: string) => s.trim().replace(/[\\/]+$/, '').toLowerCase();
    const target = norm(dir);
    return value.split(';').some((p) => norm(p) === target);
  } catch {
    return false;
  }
}
