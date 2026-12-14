import { describe, expect, it } from 'vitest';
import { looksLikeInterceptedHtml } from '../src/main/network';
import { redactSensitiveText } from '../src/main/storage/diagnostics';

describe('Network & Diagnostics Redaction', () => {
  it('detects HTML gateway interception pages', () => {
    expect(looksLikeInterceptedHtml('<!DOCTYPE html><html><body>Login</body></html>')).toBe(true);
    expect(looksLikeInterceptedHtml('{"error":"unauthorized"}')).toBe(false);
  });

  it('redacts tokens, JWTs, API keys, cookies, and emails in diagnostic logs', () => {
    const raw =
      'Authorization: Bearer secret_token_123456 user=alice@example.com key=sk-ant-abcdef1234567890 cookie=WorkosCursorSessionToken=user1%3A%3AeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef12345';
    const clean = redactSensitiveText(raw);
    expect(clean).not.toContain('secret_token_123456');
    expect(clean).not.toContain('alice@example.com');
    expect(clean).not.toContain('sk-ant-abcdef1234567890');
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(clean).toContain('[REDACTED_TOKEN]');
    expect(clean).toContain('[REDACTED_KEY]');
    expect(clean).toContain('[REDACTED_COOKIE]');
    expect(clean).toContain('[email:');
  });
});
