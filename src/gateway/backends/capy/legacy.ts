/**
 * [261202-cedcea] 读取旧 cuko-provider-capy 的登录态。
 *
 * P2 为了能逐条对比新旧输出，先复用旧 provider 已拿到的凭据；
 * 登录流程本身在 P3 搬，那时这里只留作迁移入口。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface LegacyPaths {
  dataDir: string;
  configFile: string;
  credentialFile: string;
  deviceFile: string;
}

/** 依次尝试：环境变量、当前目录、可执行文件同级、常见安装位置。 */
let overrideDir: string | null = null;

/** 由启动方指定：设置文件里写的旧数据目录优先。 */
export function setLegacyDataDir(dir: string | null): void {
  overrideDir = dir;
}

function candidateDirs(): string[] {
  const out: string[] = [];
  if (overrideDir) out.push(overrideDir);
  const env = process.env.CUKO_LEGACY_CAPY_DATA;
  if (env) out.push(env);
  out.push(path.join(process.cwd(), 'cuko-api-provider-capy-data'));
  out.push(path.join(path.dirname(process.execPath), 'cuko-api-provider-capy-data'));
  const local = process.env.LOCALAPPDATA;
  if (local) out.push(path.join(local, 'Programs', 'cuko-provider-capy', 'cuko-api-provider-capy-data'));
  return out;
}

export function findLegacyDataDir(): string | null {
  for (const dir of candidateDirs()) {
    if (fs.existsSync(path.join(dir, 'config.json'))) return dir;
  }
  return null;
}

export function legacyPaths(): LegacyPaths | null {
  const dataDir = findLegacyDataDir();
  if (!dataDir) return null;
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    credentialFile: path.join(dataDir, 'credential.json'),
    deviceFile: path.join(dataDir, 'device.json'),
  };
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}
