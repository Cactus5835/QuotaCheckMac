import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DiagnosticLogEntry } from '../../shared/types';
import { ensureDir } from './atomic-fs';

const MAX_MEMORY_ENTRIES = 500;
const MAX_LOG_FILE_BYTES = 4 * 1024 * 1024;

function hashToken(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
}

export function redactSensitiveText(input: string): string {
  let text = input;
  // Redact JWTs
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
    '[REDACTED_JWT]',
  );
  // Redact Authorization Bearer headers
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED_TOKEN]');
  // Redact Cursor session cookie
  text = text.replace(/(WorkosCursorSessionToken=)[^\s;,"']+/gi, '$1[REDACTED_COOKIE]');
  // Redact Cookie / Set-Cookie headers and common session cookies (e.g. ChatGPT / NextAuth / CF)
  text = text.replace(/((?:^|[\r\n])\s*(?:Set-)?Cookie:\s*)[^\r\n]+/gi, '$1[REDACTED_COOKIE]');
  text = text.replace(
    /((?:__Secure-next-auth\.session-token|__Host-[A-Za-z0-9_.-]+|oai-[A-Za-z0-9_.-]+|cf_clearance|_puid|session_token)=)[^\s;,"']+/gi,
    '$1[REDACTED_COOKIE]',
  );
  // Redact common API key prefixes
  text = text.replace(
    /\b(sk-[A-Za-z0-9_-]{10,}|gh[pou]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|at-[A-Za-z0-9._-]{10,})\b/g,
    '[REDACTED_KEY]',
  );
  // Redact email addresses with deterministic short hash
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    (match) => `[email:${hashToken(match.toLowerCase())}]`,
  );
  return text;
}

export class DiagnosticLogger {
  private entries: DiagnosticLogEntry[] = [];
  private logFilePath?: string;

  constructor(dataDir?: string) {
    if (dataDir) {
      const logsDir = path.join(dataDir, 'logs');
      ensureDir(logsDir);
      this.logFilePath = path.join(logsDir, 'quotacheck.log');
    }
  }

  info(scope: string, message: string): void {
    this.log('info', scope, message);
  }

  warn(scope: string, message: string): void {
    this.log('warn', scope, message);
  }

  error(scope: string, message: string): void {
    this.log('error', scope, message);
  }

  private log(level: DiagnosticLogEntry['level'], scope: string, message: string): void {
    const entry: DiagnosticLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      scope,
      message: redactSensitiveText(message),
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_MEMORY_ENTRIES) {
      this.entries.shift();
    }
    this.appendToDisk(entry);
  }

  getEntries(): DiagnosticLogEntry[] {
    return [...this.entries];
  }

  formatReport(headerLines: string[] = []): string {
    const lines = [
      '=== QuotaCheck Redacted Diagnostic Log ===',
      `ExportedAt: ${new Date().toISOString()}`,
      `Platform: ${process.platform} (${process.arch})`,
      ...headerLines.map((line) => redactSensitiveText(line)),
      '',
      ...this.entries.map(
        (e) => `[${e.timestamp}] [${e.level.toUpperCase()}] [${e.scope}] ${e.message}`,
      ),
      '',
    ];
    return lines.join('\n');
  }

  private appendToDisk(entry: DiagnosticLogEntry): void {
    if (!this.logFilePath) return;
    try {
      if (fs.existsSync(this.logFilePath)) {
        const stat = fs.statSync(this.logFilePath);
        if (stat.size > MAX_LOG_FILE_BYTES) {
          const rotated = `${this.logFilePath}.1`;
          if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
          fs.renameSync(this.logFilePath, rotated);
        }
      }
      const line = `[${entry.timestamp}] [${entry.level.toUpperCase()}] [${entry.scope}] ${entry.message}\n`;
      fs.appendFileSync(this.logFilePath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Never throw on diagnostic logging failure
    }
  }
}
