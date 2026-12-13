import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

export function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpName = `${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

export function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

export function readJsonSafe<T>(filePath: string): T | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function cleanupLeftoverTempFiles(dirPath: string, maxAgeMs = 24 * 60 * 60 * 1000): number {
  let removed = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const now = Date.now();
    for (const name of fs.readdirSync(dirPath)) {
      if (!name.includes('.tmp-')) continue;
      const fullPath = path.join(dirPath, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore individual cleanup errors
      }
    }
  } catch {
    // Ignore directory read errors
  }
  return removed;
}
