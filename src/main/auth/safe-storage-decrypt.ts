import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const derivedKeyCache = new Map<string, Buffer>();
const SALT = Buffer.from('saltysalt', 'utf8');
const IV = Buffer.from(' '.repeat(16), 'utf8');

function lookupMacKeychainPassword(service: string, account?: string): string | undefined {
  try {
    const args = ['find-generic-password', '-s', service];
    if (account) args.push('-a', account);
    args.push('-w');
    const out = execFileSync('/usr/bin/security', args, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function lookupLinuxSecret(application: string): string | undefined {
  try {
    const out = execFileSync('secret-tool', ['lookup', 'application', application], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function unprotectWindowsDpapi(cipherBuf: Buffer): Buffer | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const b64 = cipherBuf.toString('base64');
    const script = [
      'Add-Type -AssemblyName System.Security;',
      `$b = [Convert]::FromBase64String('${b64}');`,
      '$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[Convert]::ToBase64String($u)',
    ].join(' ');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    return out ? Buffer.from(out, 'base64') : undefined;
  } catch {
    return undefined;
  }
}

function getDerivedKey(service: string, account?: string, linuxApp?: string): Buffer | undefined {
  const cacheKey = `${process.platform}:${service}:${account ?? ''}:${linuxApp ?? ''}`;
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) return cached;

  if (process.platform === 'darwin') {
    const password = lookupMacKeychainPassword(service, account);
    if (!password) return undefined;
    const key = crypto.pbkdf2Sync(password, SALT, 1003, 16, 'sha1');
    derivedKeyCache.set(cacheKey, key);
    return key;
  }

  if (process.platform === 'linux') {
    const password = (linuxApp ? lookupLinuxSecret(linuxApp) : undefined) ?? 'peanuts';
    const key = crypto.pbkdf2Sync(password, SALT, 1, 16, 'sha1');
    derivedKeyCache.set(cacheKey, key);
    return key;
  }

  return undefined;
}

export function clearSafeStorageKeyCache(service?: string): void {
  if (!service) {
    derivedKeyCache.clear();
    return;
  }
  for (const key of derivedKeyCache.keys()) {
    if (key.includes(`:${service}:`)) {
      derivedKeyCache.delete(key);
    }
  }
}

/**
 * Decrypts Electron safeStorage encrypted payloads produced by Claude Desktop or Cursor
 * across macOS (v10 + Keychain PBKDF2-SHA1), Linux (v10/v11 + secret-tool/peanuts),
 * and Windows (DPAPI). Read-only; never modifies third-party storage.
 */
export function decryptElectronSafeStorageBlob(
  base64Payload: string,
  options: {
    macService: string;
    macAccount?: string;
    linuxApplication?: string;
  },
): string | undefined {
  let raw: Buffer;
  try {
    raw = Buffer.from(base64Payload, 'base64');
  } catch {
    return undefined;
  }
  if (raw.length < 16) return undefined;

  const prefix = raw.subarray(0, 3).toString('utf8');
  if (prefix === 'v10' || prefix === 'v11') {
    const cipherText = raw.subarray(3);
    const attemptDecrypt = (key: Buffer): string | undefined => {
      try {
        const decipher = crypto.createDecipheriv('aes-128-cbc', key, IV);
        const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()]);
        return decrypted.toString('utf8');
      } catch {
        return undefined;
      }
    };

    const key = getDerivedKey(options.macService, options.macAccount, options.linuxApplication);
    if (!key) return undefined;
    const firstTry = attemptDecrypt(key);
    if (firstTry !== undefined) return firstTry;

    // Retry once after evicting stale cached key (e.g., app reinstalled)
    clearSafeStorageKeyCache(options.macService);
    const refreshedKey = getDerivedKey(
      options.macService,
      options.macAccount,
      options.linuxApplication,
    );
    return refreshedKey ? attemptDecrypt(refreshedKey) : undefined;
  }

  if (process.platform === 'win32') {
    const unprotected = unprotectWindowsDpapi(raw);
    return unprotected?.toString('utf8');
  }

  return undefined;
}
