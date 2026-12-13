import { describe, expect, it } from 'vitest';
import {
  buildSubprocessProxyEnv,
  looksLikeInterceptedHtml,
  resolveGlobalProxy,
} from '../src/main/network';
import { redactSensitiveText } from '../src/main/storage/diagnostics';

describe('Unified Global Proxy & Diagnostics Redaction', () => {
  it('resolves system and valid manual HTTP/SOCKS5 proxies', () => {
    expect(
      resolveGlobalProxy({ mode: 'system', type: 'http', host: '', port: 0 })
    ).toEqual({ kind: 'system' });

    const httpProxy = resolveGlobalProxy({
      mode: 'manual',
      type: 'http',
      host: '127.0.0.1',
      port: 7890,
    });
    expect(httpProxy).toEqual({
      kind: 'proxy',
      type: 'http',
      host: '127.0.0.1',
      port: 7890,
      address: '127.0.0.1:7890',
      url: 'http://127.0.0.1:7890',
    });

    const socksIpv6 = resolveGlobalProxy({
      mode: 'manual',
      type: 'socks5',
      host: '::1',
      port: 1080,
    });
    expect(socksIpv6).toEqual({
      kind: 'proxy',
      type: 'socks5',
      host: '::1',
      port: 1080,
      address: '[::1]:1080',
      url: 'socks5://[::1]:1080',
    });
  });

  it('rejects incomplete or malformed manual proxy settings', () => {
    expect(
      resolveGlobalProxy({ mode: 'manual', type: 'http', host: '', port: 7890 })
    ).toEqual({ kind: 'unavailable', reason: 'manualIncomplete' });

    expect(
      resolveGlobalProxy({ mode: 'manual', type: 'http', host: 'http://127.0.0.1', port: 7890 })
    ).toEqual({ kind: 'unavailable', reason: 'invalidHost' });

    expect(
      resolveGlobalProxy({ mode: 'manual', type: 'http', host: '127.0.0.1', port: 70000 })
    ).toEqual({ kind: 'unavailable', reason: 'invalidPort' });
  });

  it('builds subprocess proxy environment variables cleanly', () => {
    const res = resolveGlobalProxy({ mode: 'manual', type: 'socks5', host: '127.0.0.1', port: 1080 });
    const env = buildSubprocessProxyEnv({ PATH: '/usr/bin', ALL_PROXY: 'old' }, res);
    expect(env?.HTTPS_PROXY).toBe('socks5://127.0.0.1:1080');
    expect(env?.HTTP_PROXY).toBe('socks5://127.0.0.1:1080');
    expect(env?.ALL_PROXY).toBeUndefined();

    const invalid = resolveGlobalProxy({ mode: 'manual', type: 'http', host: '', port: 0 });
    expect(buildSubprocessProxyEnv({}, invalid)).toBeNull();
  });

  it('detects HTML proxy/gateway interception pages', () => {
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
