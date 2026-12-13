import path from 'node:path';
import type { ProviderId } from '../../shared/types';
import { atomicWriteJson, readJsonSafe } from './atomic-fs';

export interface StoredOAuthCredential {
  provider: ProviderId;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: string;
  email?: string;
  accountId?: string;
  organizationId?: string;
  planType?: string;
  updatedAt: string;
}

export interface StoredManualCredential {
  provider: ProviderId;
  kind: 'apiKey' | 'cookie' | 'token';
  value: string;
  updatedAt: string;
}

export interface StoredCloudCookie {
  cookie: string;
  updatedAt: string;
}

interface VaultEntryEnvelope {
  encoding: 'safeStorage' | 'plain';
  payload: string;
}

interface VaultFile {
  version: number;
  oauth: Partial<Record<ProviderId, VaultEntryEnvelope>>;
  manual: Partial<Record<ProviderId, VaultEntryEnvelope>>;
  cloudCookie?: VaultEntryEnvelope;
}

export interface EncryptionBackend {
  isAvailable(): boolean;
  encrypt(plainText: string): string;
  decrypt(cipherBase64: string): string;
}

export function createElectronSafeStorageBackend(): EncryptionBackend {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as typeof import('electron');
    const safeStorage = electron?.safeStorage;
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function') {
      return {
        isAvailable: () => {
          try {
            return safeStorage.isEncryptionAvailable();
          } catch {
            return false;
          }
        },
        encrypt: (plainText: string) => safeStorage.encryptString(plainText).toString('base64'),
        decrypt: (cipherBase64: string) =>
          safeStorage.decryptString(Buffer.from(cipherBase64, 'base64')),
      };
    }
  } catch {
    // Running outside Electron (e.g. unit tests)
  }
  return {
    isAvailable: () => false,
    encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
    decrypt: (b) => Buffer.from(b, 'base64').toString('utf8'),
  };
}

export class OAuthVaultStore {
  private readonly filePath: string;
  private readonly backend: EncryptionBackend;
  private file: VaultFile;

  constructor(dataDir: string, backend: EncryptionBackend = createElectronSafeStorageBackend()) {
    this.filePath = path.join(dataDir, 'oauth-vault.json');
    this.backend = backend;
    const saved = readJsonSafe<VaultFile>(this.filePath);
    this.file =
      saved && saved.version === 1
        ? {
            version: 1,
            oauth: saved.oauth ?? {},
            manual: saved.manual ?? {},
            cloudCookie: saved.cloudCookie,
          }
        : { version: 1, oauth: {}, manual: {} };
  }

  getOAuth(provider: ProviderId): StoredOAuthCredential | undefined {
    const env = this.file.oauth[provider];
    if (!env) return undefined;
    return this.decode<StoredOAuthCredential>(env);
  }

  setOAuth(cred: StoredOAuthCredential): void {
    this.file.oauth[cred.provider] = this.encode(cred);
    this.save();
  }

  deleteOAuth(provider: ProviderId): void {
    if (this.file.oauth[provider]) {
      delete this.file.oauth[provider];
      this.save();
    }
  }

  getManual(provider: ProviderId): StoredManualCredential | undefined {
    const env = this.file.manual[provider];
    if (!env) return undefined;
    return this.decode<StoredManualCredential>(env);
  }

  setManual(cred: StoredManualCredential): void {
    this.file.manual[cred.provider] = this.encode(cred);
    this.save();
  }

  deleteManual(provider: ProviderId): void {
    if (this.file.manual[provider]) {
      delete this.file.manual[provider];
      this.save();
    }
  }

  getCloudCookie(): StoredCloudCookie | undefined {
    if (!this.file.cloudCookie) return undefined;
    return this.decode<StoredCloudCookie>(this.file.cloudCookie);
  }

  setCloudCookie(cookie: string): void {
    this.file.cloudCookie = this.encode({
      cookie,
      updatedAt: new Date().toISOString(),
    });
    this.save();
  }

  deleteCloudCookie(): void {
    if (this.file.cloudCookie) {
      delete this.file.cloudCookie;
      this.save();
    }
  }

  private encode(data: unknown): VaultEntryEnvelope {
    const json = JSON.stringify(data);
    if (this.backend.isAvailable()) {
      return {
        encoding: 'safeStorage',
        payload: this.backend.encrypt(json),
      };
    }
    return {
      encoding: 'plain',
      payload: Buffer.from(json, 'utf8').toString('base64'),
    };
  }

  private decode<T>(env: VaultEntryEnvelope): T | undefined {
    try {
      const json =
        env.encoding === 'safeStorage'
          ? this.backend.decrypt(env.payload)
          : Buffer.from(env.payload, 'base64').toString('utf8');
      return JSON.parse(json) as T;
    } catch {
      return undefined;
    }
  }

  private save(): void {
    atomicWriteJson(this.filePath, this.file, 0o600);
  }
}
