import http from 'http';
import { randomBytes } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { WebContents } from 'electron';
import { browserProfiles } from './browser-profiles';
import { BrowserDomainContext, handleBrowserCommand } from './cdp-browser-domain';
import { sendBrowserPageCommand, type BrowserPageInputState } from './cdp-input';

/** Reject rebinding names and malformed loopback authorities. */
export function isAllowedCdpHost(host: string | undefined): boolean {
  return host === undefined || /^(?:localhost|127\.0\.0\.1|\[::1\]|\[0:0:0:0:0:0:0:1\])(?::\d+)?$/i.test(host) || host === '::1';
}

/** Native clients omit Origin; an endpoint token never authorizes a web origin. */
export function isAllowedCdpOrigin(origin: string | undefined): boolean {
  return origin === undefined || origin === '';
}

/** One revocable capability for one guest; no discovery or application-wide debugger. */
export async function startBrowserProxy(guest: WebContents): Promise<{ endpoint: string; stop(): void }> {
  if (guest.isDestroyed() || guest.getType() !== 'webview' || !guest.hostWebContents) {
    throw new Error('Browser proxy requires a live embedded guest');
  }
  const path = `/devtools/browser/${randomBytes(32).toString('hex')}`;
  const targetId = `guest-${guest.id}`;
  const sessionId = `wmux-${randomBytes(16).toString('hex')}`;
  let stopped = false;
  let ownsDebugger = false;
  let active: WebSocket | undefined;
  let sessionAttached = false;
  let queue = Promise.resolve();
  const inputState: BrowserPageInputState = {};
  let rejectStart: ((error: Error) => void) | undefined;
  const server = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end('{}');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    rejectStart?.(new Error('Browser endpoint revoked'));
    rejectStart = undefined;
    guest.removeListener('destroyed', stop);
    guest.debugger.removeListener('detach', onDetach);
    guest.debugger.removeListener('message', onMessage);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    if (ownsDebugger) {
      ownsDebugger = false;
      try { if (!guest.isDestroyed() && guest.debugger.isAttached()) guest.debugger.detach(); }
      catch { /* The guest may already be tearing down. */ }
    }
  };
  const onDetach = (): void => {
    ownsDebugger = false;
    stop();
  };
  const onMessage = (_event: unknown, method: string, params: Record<string, unknown>, childSession?: string): void => {
    // Never leak child targets or events from a different debugger session.
    if (!active || active.readyState !== WebSocket.OPEN || !sessionAttached || childSession || method.startsWith('Target.')) return;
    active.send(JSON.stringify({ method, params, sessionId }));
  };
  const assertLive = (): void => {
    if (stopped || guest.isDestroyed() || !active || active.readyState !== WebSocket.OPEN || !browserProfiles.partitionForGuest(guest)) {
      throw new Error('Browser endpoint revoked');
    }
    if (!ownsDebugger || !guest.debugger.isAttached()) throw new Error('Browser debugger unavailable');
  };
  const attach = (): void => {
    if (ownsDebugger) return;
    if (stopped || guest.isDestroyed() || guest.debugger.isAttached()) {
      throw new Error('Browser debugger is already in use');
    }
    guest.debugger.attach('1.3');
    ownsDebugger = true;
  };
  const context = (): BrowserDomainContext => ({
    page: { title: guest.getTitle(), url: guest.getURL() },
    chromeVersion: process.versions.chrome ?? '0.0.0.0',
    v8Version: process.versions.v8 ?? '',
    userAgent: guest.getUserAgent(), targetId, sessionId,
  });
  guest.once('destroyed', stop);
  guest.debugger.on('detach', onDetach);
  guest.debugger.on('message', onMessage);
  server.on('upgrade', (req, socket, head) => {
    if (stopped || req.url !== path || !isAllowedCdpHost(req.headers.host) ||
        !isAllowedCdpOrigin(req.headers.origin) || active) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (ws: WebSocket) => {
    active = ws;
    sessionAttached = false;
    const reply = (msg: { id: number; sessionId?: string }, body: Record<string, unknown>): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: msg.id, ...body, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
    };
    ws.on('message', (data) => {
      let msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || !Number.isSafeInteger(msg.id) || typeof msg.method !== 'string' ||
          (msg.params !== undefined && (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params))) ||
          (msg.sessionId !== undefined && typeof msg.sessionId !== 'string')) return;
      queue = queue.then(async () => {
        if (stopped || active !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          const { events, action } = handleBrowserCommand(msg.method, msg.params, msg.sessionId, context());
          if (action.type === 'error') {
            reply(msg, { error: { code: action.code, message: action.message } });
            return;
          }
          if (action.type === 'forward') {
            attach();
            const result = await sendBrowserPageCommand(guest, msg.method, msg.params ?? {}, assertLive, inputState);
            reply(msg, { result });
            return;
          }
          for (const event of events) {
            if (event.method === 'Target.attachedToTarget') sessionAttached = true;
            if (event.method === 'Target.detachedFromTarget') sessionAttached = false;
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
          }
          reply(msg, { result: action.result });
        } catch (error) {
          reply(msg, { error: { code: -32000, message: error instanceof Error ? error.message : 'Browser command failed' } });
        }
      });
    });
    const cleanup = (): void => {
      if (active === ws) { active = undefined; sessionAttached = false; stop(); }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });
  wss.on('error', () => {});
  server.on('error', () => { if (server.listening) stop(); });
  try {
    await new Promise<void>((resolve, reject) => {
      rejectStart = reject;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        rejectStart = undefined;
        server.removeListener('error', reject);
        resolve();
      });
    });
    if (stopped) throw new Error('Browser endpoint revoked');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Browser endpoint unavailable');
    return { endpoint: `ws://127.0.0.1:${address.port}${path}`, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
