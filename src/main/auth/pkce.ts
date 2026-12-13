import crypto from 'node:crypto';
import http from 'node:http';

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

export function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(
    crypto.createHash('sha256').update(codeVerifier).digest()
  );
  const state = base64UrlEncode(crypto.randomBytes(16));
  return { codeVerifier, codeChallenge, state };
}

export interface LoopbackCallbackServer {
  redirectUri: string;
  port: number;
  waitForCode: () => Promise<{ code: string; state: string }>;
  close: () => void;
}

const SUCCESS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>QuotaCheck Sign-In Complete</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; background:#f5f5f7; color:#1d1d1f; }
    .card { background:#fff; padding:28px 32px; border-radius:14px; box-shadow:0 8px 30px rgba(0,0,0,0.08); text-align:center; max-width:360px; }
    h1 { font-size:17px; margin:0 0 8px; }
    p { font-size:13px; color:#6e6e73; margin:0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>QuotaCheck 授权成功 / Sign-In Complete</h1>
    <p>您可以关闭此标签页并返回 QuotaCheck。<br/>You can close this tab and return to QuotaCheck.</p>
  </div>
</body>
</html>`;

export async function startLoopbackCallbackServer(options: {
  callbackPath: string;
  expectedState: string;
  preferredPorts?: number[];
  timeoutMs?: number;
}): Promise<LoopbackCallbackServer> {
  const preferred = options.preferredPorts ?? [1455, 0];
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  let resolveResult!: (value: { code: string; state: string }) => void;
  let rejectResult!: (reason: Error) => void;
  const resultPromise = new Promise<{ code: string; state: string }>((res, rej) => {
    resolveResult = res;
    rejectResult = rej;
  });

  let closed = false;
  let timeoutHandle: NodeJS.Timeout | null = null;

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== options.callbackPath) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const error = reqUrl.searchParams.get('error');
      const errorDesc = reqUrl.searchParams.get('error_description');
      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Authorization failed: ${errorDesc || error}`);
        cleanup();
        rejectResult(new Error(errorDesc || error));
        return;
      }
      const code = reqUrl.searchParams.get('code');
      const state = reqUrl.searchParams.get('state') ?? '';
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Missing authorization code');
        return;
      }
      if (options.expectedState && state !== options.expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('State mismatch');
        cleanup();
        rejectResult(new Error('OAuth state mismatch'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SUCCESS_HTML);
      cleanup();
      resolveResult({ code, state });
    } catch (err) {
      res.writeHead(500);
      res.end('Internal Error');
      cleanup();
      rejectResult(err instanceof Error ? err : new Error(String(err)));
    }
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    try {
      server.close();
    } catch {
      // ignore
    }
  };

  const listenOnPort = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          resolve(addr.port);
        } else {
          reject(new Error('Failed to bind callback server'));
        }
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  let boundPort = 0;
  let lastErr: Error | undefined;
  for (const port of preferred) {
    try {
      boundPort = await listenOnPort(port);
      break;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (!boundPort) {
    throw lastErr ?? new Error('Unable to start OAuth callback server');
  }

  timeoutHandle = setTimeout(() => {
    cleanup();
    rejectResult(new Error('OAuth sign-in timed out'));
  }, timeoutMs);

  return {
    port: boundPort,
    redirectUri: `http://localhost:${boundPort}${options.callbackPath}`,
    waitForCode: () => resultPromise,
    close: () => {
      const wasOpen = !closed;
      cleanup();
      if (wasOpen) {
        rejectResult(new Error('OAuth sign-in cancelled'));
      }
    },
  };
}
