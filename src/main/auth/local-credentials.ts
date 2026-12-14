import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthSource } from '../../shared/types';
import { decodeJwtPayload, getJwtExpMs } from './jwt';
import { decryptElectronSafeStorageBlob } from './safe-storage-decrypt';

export interface LocalEnvOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function getCtx(opts?: LocalEnvOptions) {
  return {
    homeDir: opts?.homeDir ?? os.homedir(),
    env: opts?.env ?? process.env,
    platform: opts?.platform ?? process.platform,
  };
}

export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const hasExplicitEmptyPath = Object.prototype.hasOwnProperty.call(env, 'PATH') && env.PATH === '';
  if (hasExplicitEmptyPath) return undefined;

  const pathEnv = env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(sep).filter(Boolean);

  // Common extra macOS / Linux / Windows install paths for GUI Electron apps whose PATH may be minimal
  const extraDirs =
    process.platform === 'win32'
      ? [
          path.join(os.homedir(), '.local', 'bin'),
          path.join(os.homedir(), 'AppData', 'Local', 'Programs'),
          path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
        ]
      : [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.join(os.homedir(), '.local', 'bin'),
          path.join(os.homedir(), '.npm-global', 'bin'),
          path.join(os.homedir(), '.bun', 'bin'),
          path.join(os.homedir(), '.cargo', 'bin'),
          '/usr/bin',
        ];

  const allDirs = Array.from(new Set([...dirs, ...extraDirs]));
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of allDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        if (!fs.existsSync(candidate)) continue;
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        // Avoid Windows cmd.exe when searching for Command Code `cmd` CLI (matches quotaflow.py)
        if (name === 'cmd' && path.basename(candidate).toLowerCase() === 'cmd.exe') {
          continue;
        }
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

export function sanitizeApiKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 10) return undefined;
  if (!/^[\x21-\x7E]+$/.test(trimmed)) return undefined;
  return trimmed;
}

// ============================================================================
// 1. Codex Local Credentials (~/.codex/auth.json)
// ============================================================================

export interface LocalCodexCredential {
  filePath: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  accountId?: string;
  email?: string;
  planType?: string;
  isPersonalAccessToken: boolean;
  source: AuthSource;
  sourceDetail: string;
}

export function getCodexAuthFilePath(opts?: LocalEnvOptions): string {
  const { homeDir, env } = getCtx(opts);
  const codexHome = env.CODEX_HOME?.trim();
  return codexHome ? path.join(codexHome, 'auth.json') : path.join(homeDir, '.codex', 'auth.json');
}

export function readLocalCodexCredential(opts?: LocalEnvOptions): LocalCodexCredential | undefined {
  const filePath = getCodexAuthFilePath(opts);
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const root = JSON.parse(raw) as Record<string, unknown>;
    const tokens = (root.tokens as Record<string, unknown> | undefined) ?? {};
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : '';
    const refreshToken =
      typeof tokens.refresh_token === 'string' ? tokens.refresh_token.trim() : undefined;
    const idToken = typeof tokens.id_token === 'string' ? tokens.id_token.trim() : undefined;

    if (!accessToken) {
      const pat =
        typeof root.personal_access_token === 'string' ? root.personal_access_token.trim() : '';
      if (pat) {
        return {
          filePath,
          accessToken: pat,
          isPersonalAccessToken: true,
          source: 'local-file',
          sourceDetail: 'auth.json (PAT)',
        };
      }
      return undefined;
    }

    const idClaims = idToken ? decodeJwtPayload(idToken) : undefined;
    const accessClaims = decodeJwtPayload(accessToken);
    const idAuth = idClaims?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
    const accessAuth = accessClaims?.['https://api.openai.com/auth'] as
      Record<string, unknown> | undefined;

    const email =
      (typeof idClaims?.email === 'string' ? idClaims.email : undefined) ??
      (typeof accessClaims?.email === 'string' ? accessClaims.email : undefined);
    const planType =
      (typeof idAuth?.chatgpt_plan_type === 'string' ? idAuth.chatgpt_plan_type : undefined) ??
      (typeof idClaims?.chatgpt_plan_type === 'string' ? idClaims.chatgpt_plan_type : undefined) ??
      (typeof accessAuth?.chatgpt_plan_type === 'string'
        ? accessAuth.chatgpt_plan_type
        : undefined);
    const accountId =
      (typeof tokens.account_id === 'string' && tokens.account_id.trim()
        ? tokens.account_id.trim()
        : undefined) ??
      (typeof accessAuth?.chatgpt_account_id === 'string'
        ? accessAuth.chatgpt_account_id
        : undefined) ??
      (typeof idAuth?.chatgpt_account_id === 'string' ? idAuth.chatgpt_account_id : undefined);

    return {
      filePath,
      accessToken,
      refreshToken,
      idToken,
      accountId,
      email,
      planType,
      isPersonalAccessToken: false,
      source: 'local-file',
      sourceDetail: '~/.codex/auth.json',
    };
  } catch {
    return undefined;
  }
}

// ============================================================================
// 2. Claude Local Credentials (~/.claude/.credentials.json, Keychain, Desktop)
//    STRICTLY READ-ONLY — never rotates CLI / Desktop single-use refresh_token
// ============================================================================

export interface LocalClaudeCredential {
  accessToken: string;
  expiresAtMs?: number;
  expired: boolean;
  email?: string;
  subscriptionType?: string;
  accountUuid?: string;
  organizationUuid?: string;
  source: AuthSource;
  sourceDetail: string;
}

function readClaudeConfigProfile(homeDir: string): {
  email?: string;
  accountUuid?: string;
  organizationUuid?: string;
} {
  try {
    const filePath = path.join(homeDir, '.claude.json');
    if (!fs.existsSync(filePath)) return {};
    const root = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const oauth = root.oauthAccount as Record<string, unknown> | undefined;
    if (!oauth) return {};
    return {
      email:
        typeof oauth.emailAddress === 'string' && oauth.emailAddress
          ? oauth.emailAddress
          : undefined,
      accountUuid:
        typeof oauth.accountUuid === 'string' && oauth.accountUuid ? oauth.accountUuid : undefined,
      organizationUuid:
        typeof oauth.organizationUuid === 'string' && oauth.organizationUuid
          ? oauth.organizationUuid
          : undefined,
    };
  } catch {
    return {};
  }
}

function parseClaudeCredentialsJson(
  raw: string,
  source: AuthSource,
  sourceDetail: string,
  profile: { email?: string; accountUuid?: string; organizationUuid?: string },
  nowMs = Date.now(),
): LocalClaudeCredential | undefined {
  try {
    const root = JSON.parse(raw) as Record<string, unknown>;
    const oauth = (root.claudeAiOauth as Record<string, unknown> | undefined) ?? {};
    const accessToken =
      (typeof oauth.accessToken === 'string' ? oauth.accessToken : undefined) ??
      (typeof oauth.access_token === 'string' ? oauth.access_token : undefined);
    if (!accessToken || !accessToken.trim()) return undefined;

    let expiresAtMs: number | undefined;
    const rawExp = oauth.expiresAt;
    if (typeof rawExp === 'number' && Number.isFinite(rawExp)) {
      expiresAtMs = rawExp > 1e10 ? rawExp : rawExp * 1000;
    } else if (typeof rawExp === 'string' && /^\d+(\.\d+)?$/.test(rawExp)) {
      const n = Number(rawExp);
      expiresAtMs = n > 1e10 ? n : n * 1000;
    }

    const email =
      (typeof oauth.emailAddress === 'string' && oauth.emailAddress
        ? oauth.emailAddress
        : undefined) ??
      (typeof oauth.email === 'string' && oauth.email ? oauth.email : undefined) ??
      profile.email;

    return {
      accessToken: accessToken.trim(),
      expiresAtMs,
      expired: expiresAtMs !== undefined ? expiresAtMs <= nowMs + 30_000 : false,
      email,
      subscriptionType:
        typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : undefined,
      accountUuid: profile.accountUuid,
      organizationUuid: profile.organizationUuid,
      source,
      sourceDetail,
    };
  } catch {
    return undefined;
  }
}

function readClaudeDesktopCredential(
  homeDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  expectedProfile?: { accountUuid?: string; organizationUuid?: string; email?: string },
  nowMs = Date.now(),
): LocalClaudeCredential | undefined {
  let configPath: string;
  if (platform === 'darwin') {
    configPath = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'config.json');
  } else if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    configPath = path.join(appData, 'Claude', 'config.json');
  } else {
    configPath = path.join(homeDir, '.config', 'Claude', 'config.json');
  }
  if (!fs.existsSync(configPath)) return undefined;

  try {
    const root = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const encrypted =
      (typeof root['oauth:tokenCacheV2'] === 'string' ? root['oauth:tokenCacheV2'] : undefined) ??
      (typeof root['oauth:tokenCache'] === 'string' ? root['oauth:tokenCache'] : undefined);
    if (!encrypted) return undefined;

    const decrypted = decryptElectronSafeStorageBlob(encrypted, {
      macService: 'Claude Safe Storage',
      macAccount: 'Claude Key',
      linuxApplication: 'Claude',
    });
    if (!decrypted) return undefined;

    const cache = JSON.parse(decrypted) as Record<string, unknown>;
    interface Candidate {
      token: string;
      expiresAtMs: number;
      isClaudeCodeClient: boolean;
      accountUuid?: string;
      orgUuid?: string;
    }
    const candidates: Candidate[] = [];

    for (const [key, val] of Object.entries(cache)) {
      if (!val || typeof val !== 'object') continue;
      const entry = val as Record<string, unknown>;
      const token = typeof entry.token === 'string' ? entry.token.trim() : '';
      if (!token) continue;
      if (!key.includes('user:profile')) continue;

      let expiresAtMs = 0;
      if (typeof entry.expiresAt === 'number') {
        expiresAtMs = entry.expiresAt > 1e10 ? entry.expiresAt : entry.expiresAt * 1000;
      }
      if (expiresAtMs > 0 && expiresAtMs <= nowMs + 5_000) continue;

      // Key shape: acct:<accountUuid>|<clientID>:<orgUuid>:<audience>:<scopes>:
      const acctMatch = /^acct:([^|]+)\|([^:]+):([^:]*)/.exec(key);
      const acctUuid = acctMatch?.[1];
      const clientId = acctMatch?.[2] ?? '';
      const orgUuid = acctMatch?.[3] || undefined;

      if (expectedProfile?.accountUuid && acctUuid && acctUuid !== expectedProfile.accountUuid) {
        continue;
      }
      if (
        expectedProfile?.organizationUuid &&
        orgUuid &&
        orgUuid !== expectedProfile.organizationUuid
      ) {
        continue;
      }

      candidates.push({
        token,
        expiresAtMs,
        isClaudeCodeClient: clientId.startsWith('9d1c250a-'),
        accountUuid: acctUuid,
        orgUuid,
      });
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => {
      if (a.isClaudeCodeClient !== b.isClaudeCodeClient) {
        return a.isClaudeCodeClient ? -1 : 1;
      }
      return b.expiresAtMs - a.expiresAtMs;
    });

    const best = candidates[0];
    return {
      accessToken: best.token,
      expiresAtMs: best.expiresAtMs || undefined,
      expired: false,
      email: expectedProfile?.email,
      accountUuid: best.accountUuid ?? expectedProfile?.accountUuid,
      organizationUuid: best.orgUuid ?? expectedProfile?.organizationUuid,
      source: 'local-desktop',
      sourceDetail: 'Claude Desktop',
    };
  } catch {
    return undefined;
  }
}

export function readLocalClaudeCredential(
  opts?: LocalEnvOptions & { allowKeychain?: boolean; nowMs?: number },
): LocalClaudeCredential | undefined {
  const { homeDir, env, platform } = getCtx(opts);
  const nowMs = opts?.nowMs ?? Date.now();
  const profile = readClaudeConfigProfile(homeDir);

  // 1. Plaintext CLI credentials file (~/.claude/.credentials.json)
  let cliCred: LocalClaudeCredential | undefined;
  const credFile = path.join(homeDir, '.claude', '.credentials.json');
  if (fs.existsSync(credFile)) {
    try {
      const raw = fs.readFileSync(credFile, 'utf8');
      cliCred = parseClaudeCredentialsJson(
        raw,
        'local-file',
        '~/.claude/.credentials.json',
        profile,
        nowMs,
      );
    } catch {
      // ignore
    }
  }

  // 2. OS Keychain fallback (macOS `Claude Code-credentials`)
  if (!cliCred && opts?.allowKeychain !== false && platform === 'darwin') {
    try {
      const out = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (out) {
        cliCred = parseClaudeCredentialsJson(
          out,
          'local-keychain',
          'macOS Keychain (Claude Code)',
          profile,
          nowMs,
        );
      }
    } catch {
      // ignore
    }
  }

  // If CLI credential exists and is not expired, use it immediately
  if (cliCred && !cliCred.expired) {
    return cliCred;
  }

  // 3. Claude Desktop read-only token borrow (equal first-class local source)
  if (opts?.allowKeychain !== false) {
    const desktopCred = readClaudeDesktopCredential(
      homeDir,
      platform,
      env,
      cliCred ? profile : undefined,
      nowMs,
    );
    if (desktopCred) {
      return desktopCred;
    }
  }

  // Return expired CLI cred so caller knows local existed but expired (triggering OAuth fallback!)
  return cliCred;
}

// ============================================================================
// 3. Antigravity Local Credentials (Read-only detection + agy CLI)
// ============================================================================

export interface LocalAntigravityStatus {
  cliPath?: string;
  hasLogin: boolean;
  email?: string;
  signature?: string;
  expiredWithoutRefresh?: boolean;
  sourceDetail?: string;
}

function parseAntigravityTokenBlob(raw: string):
  | {
      email?: string;
      signature: string;
      expiredWithoutRefresh: boolean;
    }
  | undefined {
  let decoded = raw.trim();
  if (decoded.startsWith('go-keyring-base64:')) {
    try {
      decoded = Buffer.from(decoded.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
    } catch {
      return undefined;
    }
  }
  try {
    const json = JSON.parse(decoded) as Record<string, unknown>;
    const accessToken =
      (typeof json.access_token === 'string' ? json.access_token : undefined) ??
      (typeof json.accessToken === 'string' ? json.accessToken : undefined);
    const refreshToken =
      (typeof json.refresh_token === 'string' ? json.refresh_token : undefined) ??
      (typeof json.refreshToken === 'string' ? json.refreshToken : undefined);
    const idToken =
      (typeof json.id_token === 'string' ? json.id_token : undefined) ??
      (typeof json.idToken === 'string' ? json.idToken : undefined);

    if (!accessToken && !refreshToken) return undefined;

    const idClaims = idToken ? decodeJwtPayload(idToken) : undefined;
    const email =
      (typeof idClaims?.email === 'string' ? idClaims.email : undefined) ??
      (typeof json.id_token_email === 'string' ? json.id_token_email : undefined) ??
      (typeof json.email === 'string' ? json.email : undefined);

    let expiryMs: number | undefined;
    const rawExp = json.expiry_date ?? json.expiry ?? json.expires_at ?? json.expiresAt;
    if (typeof rawExp === 'number' && Number.isFinite(rawExp)) {
      expiryMs = rawExp > 1e12 ? rawExp : rawExp * 1000;
    } else if (typeof rawExp === 'string') {
      const parsed = Date.parse(rawExp);
      if (Number.isFinite(parsed)) expiryMs = parsed;
    }

    const expiredWithoutRefresh =
      !refreshToken && expiryMs !== undefined && expiryMs <= Date.now() + 60_000;

    const signature = crypto
      .createHash('sha256')
      .update(refreshToken || accessToken || decoded)
      .digest('hex')
      .slice(0, 16);

    return { email, signature, expiredWithoutRefresh };
  } catch {
    return undefined;
  }
}

export function detectLocalAntigravity(
  opts?: LocalEnvOptions & { allowKeychain?: boolean },
): LocalAntigravityStatus {
  const { homeDir, env, platform } = getCtx(opts);
  const cliPath = findExecutable('agy', env);

  // 1. Keychain (macOS `gemini / antigravity`)
  if (opts?.allowKeychain !== false && platform === 'darwin') {
    try {
      const out = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (out) {
        const parsed = parseAntigravityTokenBlob(out);
        if (parsed) {
          return {
            cliPath,
            hasLogin: true,
            email: parsed.email,
            signature: parsed.signature,
            expiredWithoutRefresh: parsed.expiredWithoutRefresh,
            sourceDetail: 'agy CLI (Keychain)',
          };
        }
      }
    } catch {
      // continue to legacy files
    }
  }

  // 2. Legacy token files
  const candidates: Array<{ file: string; label: string }> = [
    { file: path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token'), label: 'jetski token' },
    {
      file: path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      label: 'agy CLI token',
    },
    { file: path.join(homeDir, '.gemini', 'oauth_creds.json'), label: 'oauth_creds.json' },
  ];

  for (const c of candidates) {
    if (!fs.existsSync(c.file)) continue;
    try {
      const parsed = parseAntigravityTokenBlob(fs.readFileSync(c.file, 'utf8'));
      if (parsed) {
        return {
          cliPath,
          hasLogin: true,
          email: parsed.email,
          signature: parsed.signature,
          expiredWithoutRefresh: parsed.expiredWithoutRefresh,
          sourceDetail: c.label,
        };
      }
    } catch {
      // continue
    }
  }

  return {
    cliPath,
    hasLogin: Boolean(cliPath),
    sourceDetail: cliPath ? 'agy CLI' : undefined,
  };
}

// ============================================================================
// 4. Cursor Local Credentials (state.vscdb read-only across macOS/Win/Linux)
// ============================================================================

export interface LocalCursorCredential {
  accessToken: string;
  userId: string;
  email?: string;
  cookieHeader: string;
  expired: boolean;
  source: AuthSource;
  sourceDetail: string;
}

export function getCursorStateDbPath(opts?: LocalEnvOptions): string {
  const { homeDir, env, platform } = getCtx(opts);
  if (platform === 'darwin') {
    return path.join(
      homeDir,
      'Library',
      'Application Support',
      'Cursor',
      'User',
      'globalStorage',
      'state.vscdb',
    );
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  return path.join(homeDir, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

export function parseCursorAccessToken(
  accessToken: string,
  source: AuthSource,
  sourceDetail: string,
  nowMs = Date.now(),
): LocalCursorCredential | undefined {
  const trimmed = accessToken.trim();
  const payload = decodeJwtPayload(trimmed);
  if (!payload) return undefined;
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const userId = sub.split('|').filter(Boolean).pop() ?? '';
  if (!userId || !/^[A-Za-z0-9._-]+$/.test(userId)) return undefined;
  const expMs = getJwtExpMs(trimmed);
  const expired = expMs !== undefined ? expMs <= nowMs + 60_000 : false;
  const email = typeof payload.email === 'string' ? payload.email : undefined;

  return {
    accessToken: trimmed,
    userId,
    email,
    cookieHeader: `WorkosCursorSessionToken=${userId}%3A%3A${trimmed}`,
    expired,
    source,
    sourceDetail,
  };
}

async function readSqliteKeyValueReadOnly(
  dbPath: string,
  key: string,
): Promise<string | undefined> {
  // 1. Try Node built-in `node:sqlite` (available in Node 22.5+ / Electron 35+)
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqliteMod = require('node:sqlite') as {
      DatabaseSync: new (
        p: string,
        opts?: { readOnly?: boolean },
      ) => {
        prepare: (sql: string) => { get: (...args: unknown[]) => { value?: string } | undefined };
        close: () => void;
      };
    };
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1').get(key);
      if (row && typeof row.value === 'string') return row.value;
    } finally {
      db.close();
    }
  } catch {
    // Fall through to sqlite3 CLI or sql.js
  }

  // 2. Try sqlite3 CLI in read-only mode (handles WAL transparently)
  try {
    const out = execFileSync(
      'sqlite3',
      [
        '-readonly',
        dbPath,
        `SELECT value FROM ItemTable WHERE key = '${key.replace(/'/g, "''")}' LIMIT 1;`,
      ],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (out) return out;
  } catch {
    // Fall through to sql.js
  }

  // 3. Universal fallback: sql.js reading buffer in memory
  try {
    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();
    const buf = fs.readFileSync(dbPath);
    const db = new SQL.Database(buf);
    try {
      const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1');
      stmt.bind([key]);
      if (stmt.step()) {
        const row = stmt.getAsObject() as { value?: unknown };
        if (typeof row.value === 'string') return row.value;
      }
      stmt.free();
    } finally {
      db.close();
    }
  } catch {
    // Unable to read SQLite
  }

  return undefined;
}

export async function readLocalCursorCredential(
  opts?: LocalEnvOptions & { allowKeychain?: boolean; nowMs?: number },
): Promise<LocalCursorCredential | undefined> {
  const dbPath = getCursorStateDbPath(opts);
  if (!fs.existsSync(dbPath)) return undefined;

  const rawValue = await readSqliteKeyValueReadOnly(dbPath, 'cursorAuth/accessToken');
  if (!rawValue) return undefined;

  let accessToken = rawValue.trim();
  if (accessToken.startsWith('cursor-safe-storage:v1:')) {
    if (opts?.allowKeychain === false) return undefined;
    const b64 = accessToken.slice('cursor-safe-storage:v1:'.length);
    const decrypted = decryptElectronSafeStorageBlob(b64, {
      macService: 'Cursor Safe Storage',
      linuxApplication: 'Cursor',
    });
    if (!decrypted) return undefined;
    accessToken = decrypted.trim();
  }

  return parseCursorAccessToken(accessToken, 'local-sqlite', 'Cursor state.vscdb', opts?.nowMs);
}

// ============================================================================
// 5. Command Code Local Credentials (4 local levels + cmd CLI check)
// ============================================================================

export interface LocalCommandCodeCredential {
  apiKey?: string;
  cliPath?: string;
  source: AuthSource;
  sourceDetail: string;
}

function readJsonProviderKey(filePath: string, providerKeys: string[]): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const json = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    for (const key of providerKeys) {
      const entry = json[key];
      if (typeof entry === 'string') {
        const sanitized = sanitizeApiKey(entry);
        if (sanitized) return sanitized;
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>;
        const candidate = obj.key ?? obj.access ?? obj.apiKey ?? obj.token ?? obj.access_token;
        const sanitized = sanitizeApiKey(candidate);
        if (sanitized) return sanitized;
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function getOpenCodeAuthPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, 'opencode', 'auth.json');
  }
  return path.join(homeDir, '.local', 'share', 'opencode', 'auth.json');
}

export function readLocalCommandCodeCredential(
  opts?: LocalEnvOptions,
): LocalCommandCodeCredential | undefined {
  const { homeDir, env } = getCtx(opts);
  const cliPath = findExecutable('cmd', env);

  // 1. ~/.commandcode/auth.json
  const ccAuthPath = path.join(homeDir, '.commandcode', 'auth.json');
  if (fs.existsSync(ccAuthPath)) {
    try {
      const json = JSON.parse(fs.readFileSync(ccAuthPath, 'utf8')) as Record<string, unknown>;
      const token = sanitizeApiKey(
        json.apiKey ??
          json.api_key ??
          json.access_token ??
          json.accessToken ??
          json.token ??
          json.key,
      );
      if (token) {
        return {
          apiKey: token,
          cliPath,
          source: 'local-file',
          sourceDetail: '~/.commandcode/auth.json',
        };
      }
    } catch {
      // continue
    }
  }

  // 2. ~/.pi/agent/auth.json
  const piKey = readJsonProviderKey(path.join(homeDir, '.pi', 'agent', 'auth.json'), [
    'commandcode',
    'command-code',
  ]);
  if (piKey) {
    return { apiKey: piKey, cliPath, source: 'local-file', sourceDetail: 'Pi auth.json' };
  }

  // 3. OpenCode auth.json
  const ocKey = readJsonProviderKey(getOpenCodeAuthPath(homeDir, env), [
    'command-code',
    'commandcode',
  ]);
  if (ocKey) {
    return { apiKey: ocKey, cliPath, source: 'local-file', sourceDetail: 'OpenCode auth.json' };
  }

  // 4. Environment variables
  const envKey = sanitizeApiKey(env.COMMAND_CODE_API_KEY ?? env.COMMANDCODE_API_KEY);
  if (envKey) {
    return { apiKey: envKey, cliPath, source: 'local-env', sourceDetail: 'COMMAND_CODE_API_KEY' };
  }

  // 5. Fallback to `cmd` CLI binary (from quotaflow.py)
  if (cliPath) {
    return { cliPath, source: 'local-cli', sourceDetail: 'cmd CLI' };
  }

  return undefined;
}

// ============================================================================
// 6. OpenCode Go Local Credentials
// ============================================================================

export interface LocalOpenCodeGoCredential {
  apiKey: string;
  source: AuthSource;
  sourceDetail: string;
}

export function readLocalOpenCodeGoCredential(
  opts?: LocalEnvOptions,
): LocalOpenCodeGoCredential | undefined {
  const { homeDir, env } = getCtx(opts);

  // 1. OpenCode auth.json
  const ocKey = readJsonProviderKey(getOpenCodeAuthPath(homeDir, env), ['opencode-go']);
  if (ocKey) {
    return { apiKey: ocKey, source: 'local-file', sourceDetail: 'OpenCode auth.json' };
  }

  // 2. ~/.pi/agent/auth.json
  const piKey = readJsonProviderKey(path.join(homeDir, '.pi', 'agent', 'auth.json'), [
    'opencode-go',
  ]);
  if (piKey) {
    return { apiKey: piKey, source: 'local-file', sourceDetail: 'Pi auth.json' };
  }

  // 3. Environment variable OPENCODE_API_KEY
  const envKey = sanitizeApiKey(env.OPENCODE_API_KEY);
  if (envKey) {
    return { apiKey: envKey, source: 'local-env', sourceDetail: 'OPENCODE_API_KEY' };
  }

  return undefined;
}

// ============================================================================
// 7. GitHub Copilot Local Credentials (gh CLI / GH_TOKEN / hosts.yml)
// ============================================================================

export interface LocalCopilotCredential {
  token?: string;
  ghCliPath?: string;
  username?: string;
  source: AuthSource;
  sourceDetail: string;
}

function parseGhHostsYaml(content: string): { token?: string; user?: string } {
  // Lightweight safe parser for github.com block in gh hosts.yml
  const lines = content.split(/\r?\n/);
  let inGithub = false;
  let token: string | undefined;
  let user: string | undefined;
  for (const line of lines) {
    if (/^github\.com\s*:/.test(line.trim())) {
      inGithub = true;
      continue;
    }
    if (inGithub && /^\S/.test(line) && line.trim().endsWith(':')) {
      break;
    }
    if (!inGithub) continue;
    const tokenMatch = /^\s+oauth_token\s*:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (tokenMatch?.[1]) token = tokenMatch[1];
    const userMatch = /^\s+user\s*:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (userMatch?.[1]) user = userMatch[1];
  }
  return { token, user };
}

export function readLocalCopilotCredential(
  opts?: LocalEnvOptions,
): LocalCopilotCredential | undefined {
  const { homeDir, env, platform } = getCtx(opts);
  const ghCliPath = findExecutable('gh', env);

  // 1. GH_TOKEN / GITHUB_TOKEN env vars
  const envToken = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
  if (envToken) {
    return {
      token: envToken,
      ghCliPath,
      source: 'local-env',
      sourceDetail: env.GH_TOKEN ? 'GH_TOKEN' : 'GITHUB_TOKEN',
    };
  }

  // 2. gh hosts.yml
  const hostsPaths =
    platform === 'win32'
      ? [
          path.join(
            env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
            'GitHub CLI',
            'hosts.yml',
          ),
        ]
      : [
          path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'gh', 'hosts.yml'),
          path.join(homeDir, '.config', 'gh', 'hosts.yml'),
        ];

  for (const hostPath of hostsPaths) {
    if (!fs.existsSync(hostPath)) continue;
    try {
      const parsed = parseGhHostsYaml(fs.readFileSync(hostPath, 'utf8'));
      if (parsed.token) {
        return {
          token: parsed.token,
          ghCliPath,
          username: parsed.user,
          source: 'local-file',
          sourceDetail: 'gh hosts.yml',
        };
      }
      if (parsed.user && ghCliPath) {
        return {
          ghCliPath,
          username: parsed.user,
          source: 'local-cli',
          sourceDetail: 'gh CLI',
        };
      }
    } catch {
      // continue
    }
  }

  // 3. gh CLI (can read from OS keyring via `gh api`)
  if (ghCliPath) {
    return {
      ghCliPath,
      source: 'local-cli',
      sourceDetail: 'gh CLI',
    };
  }

  return undefined;
}
