/**
 * The named pipe server (`\\.\pipe\wmux` by default): the V1 text protocol
 * the shell hooks speak, and V2 JSON-RPC for the CLI and agents. One request
 * per connection, and the server closes the connection right behind its
 * reply — see `reply` in `start()` for why that close is a `destroy()`.
 */
import net from 'net';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { tokensMatch } from '../shared/instance';

export interface V1Command {
  command: string;
  surfaceId: string;
  args: string[];
}

export interface V2Request {
  method: string;
  params: Record<string, any>;
  id?: string | number;
  token?: string;
}

// V2 methods that are safe to call without authentication. These are strictly
// read-only and don't mutate any UI/agent state. Everything else — including
// telemetry-style writes like hook.event and agent.activity, which can spoof
// agent status / notifications / diff refreshes (issue #72) — requires a valid
// per-instance token. The legitimate telemetry clients (Claude Code hooks,
// agents, shell integration) all run inside wmux-spawned shells and carry
// WMUX_PIPE_TOKEN, so nothing tokenless has a reason to write state. Keeping
// an allowlist (rather than a blocklist) means any new privileged method is
// locked down by default.
const PUBLIC_V2_METHODS = new Set<string>([
  'system.identify',
  'system.capabilities',
]);

export interface V2Response {
  result?: any;
  error?: { code: number; message: string };
  id?: string | number;
}

/** The V1 argument list for `command`, given everything after the surface id. */
function parseV1Args(command: string, argsRaw: string): string[] {
  switch (command) {
    case 'report_pwd':
    case 'report_startup_command':
    case 'report_command':
    case 'notify':
      // Single free-text argument — may contain spaces (issue #53).
      return argsRaw ? [argsRaw] : [];
    case 'report_pr': {
      // format: <number> <state> <title...>  — title may contain spaces
      const prParts = argsRaw.split(/\s+/);
      return prParts.length >= 3
        ? [prParts[0], prParts[1], prParts.slice(2).join(' ')]
        : prParts;
    }
    default:
      return argsRaw ? argsRaw.split(/\s+/) : [];
  }
}

export interface PipeServerStartOptions {
  allowStaleCleanup?: boolean;
  staleSocketDir?: string;
}

export type SocketProbeResult = 'live' | 'refused' | 'missing' | 'ambiguous';

export function classifySocketProbeError(err: NodeJS.ErrnoException): SocketProbeResult {
  if (err.code === 'ECONNREFUSED') return 'refused';
  if (err.code === 'ENOENT') return 'missing';
  return 'ambiguous';
}

function probeUnixSocket(socketPath: string): Promise<SocketProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ path: socketPath });
    const done = (result: SocketProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done('ambiguous'), 250);
    socket.once('connect', () => done('live'));
    socket.once('error', (err: NodeJS.ErrnoException) => done(classifySocketProbeError(err)));
  });
}

export class PipeServer extends EventEmitter {
  private server: net.Server | null = null;
  private pipePath: string;
  private authToken: string;
  private stopped = false;

  constructor(
    pipePath = '\\\\.\\pipe\\wmux',
    authToken = '',
    private readonly probeSocket: (socketPath: string) => Promise<SocketProbeResult> = probeUnixSocket,
  ) {
    super();
    this.pipePath = pipePath;
    this.authToken = authToken;
  }

  start(options: PipeServerStartOptions = {}): void {
    if (this.server) return;
    this.stopped = false;
    this.listen(options, 1);
  }

  private listen(options: PipeServerStartOptions, attempt: number): void {
    if (this.stopped) return;
    const server = net.createServer((socket) => {
      let buffer = '';
      // Requests read off this connection that have not been answered yet.
      // Every wmux client is one request per connection, so this is 1 for the
      // whole life of the connection and the reply that brings it to 0 is the
      // one that closes the socket — but the framing loop below can pull two
      // lines out of one chunk, and closing on the first reply would eat the
      // second. So a reply closes only when nothing is still owed AND no
      // further complete line is waiting in the buffer. The destroy below is
      // safe only because every client sends one request per connection; this
      // gate is pinned by a test in tests/unit/pipe-server.test.ts.
      let pending = 0;

      // Close the connection ourselves, right behind the reply — and with
      // destroy(), never end().
      //
      // This is a measured ~60 ms off every pipe round trip, not tidiness. The
      // clients used to finish with `socket.end()` (a half-close) against a
      // server that never closed its side, and on a Windows named pipe libuv
      // answers a half-close by arming a 50 ms `eof_timeout` (libuv
      // src/win/pipe.c) before it will report EOF, and releases the handle only
      // on the peer's EOF or on that timer's expiry: `wmux ping` measured 96 ms
      // against a pipe that answers in 1 ms, a Claude Code hook process 95 ms.
      // Replying with `socket.end()` does NOT help — then both sides arm the
      // timer (measured 93 ms, unchanged). The server has to write the reply
      // and, in the write callback (the bytes are with the OS by then, so a
      // client that is still reading gets them before it sees EOF), destroy
      // the handle: ping 36 ms, hook 37 ms. Anyone "simplifying" this back to
      // `end()` restores the timer. The clients (src/cli/wmux.ts,
      // src/cli/wmux-hook.ts) likewise `destroy()` on the first reply chunk,
      // never `end()`.
      const reply = (text: string): void => {
        pending = Math.max(0, pending - 1);
        const last = pending === 0 && !buffer.includes('\n');
        socket.write(text, last ? () => socket.destroy() : undefined);
      };

      socket.setEncoding('utf8');
      socket.on('data', (data) => {
        buffer += data;

        // Process complete lines
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          // Cwd payloads may end in literal spaces. Strip framing, not path bytes.
          const line = buffer.substring(0, newlineIdx).replace(/\r$/, '').trimStart();
          buffer = buffer.substring(newlineIdx + 1);

          if (!line) continue;
          pending++;

          // Try JSON-RPC (V2) first
          if (line.startsWith('{')) {
            try {
              const request = JSON.parse(line) as V2Request;
              this.handleV2(request, reply);
            } catch {
              reply(JSON.stringify({ error: { code: -32700, message: 'Parse error' } }) + '\n');
            }
          } else {
            // V1 text protocol
            this.handleV1(line, reply);
          }
        }
      });

      socket.on('error', () => {
        // Client disconnected, ignore
      });
    });
    this.server = server;

    server.once('listening', () => {
      console.log(`wmux pipe server listening on ${this.pipePath}`);
      this.emit('listening');
    });
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (this.server === server) this.server = null;
      if (err.code === 'EADDRINUSE' && process.platform !== 'win32') {
        void this.handleUnixCollision(options, attempt).catch((error: Error) => this.failStartup(error));
        return;
      }
      if (err.code === 'EADDRINUSE') {
        net.connect({ path: this.pipePath }, () => {}).on('error', () => {
          if (!this.stopped) setTimeout(() => this.listen(options, attempt), 500);
        });
        return;
      }
      this.failStartup(err);
    });
    server.listen(this.pipePath);
  }

  private async handleUnixCollision(options: PipeServerStartOptions, attempt: number): Promise<void> {
    const before = fs.lstatSync(this.pipePath, { throwIfNoEntry: false });
    const probe = await this.probeSocket(this.pipePath);
    if (this.stopped) return;
    if (probe === 'live') {
      this.failStartup(new Error(`wmux socket is already in use: ${this.pipePath}`));
      return;
    }
    if (probe === 'ambiguous') {
      this.failStartup(new Error(`Could not confirm whether the wmux socket is stale: ${this.pipePath}`));
      return;
    }
    if (attempt >= 2) throw new Error(`Could not bind wmux socket after bounded retry: ${this.pipePath}`);
    if (probe === 'refused') {
      if (!options.allowStaleCleanup || !options.staleSocketDir) {
        throw new Error(`Refusing to remove stale socket without the instance lock: ${this.pipePath}`);
      }
      if (!before?.isSocket() || before.uid !== process.getuid?.()) {
        throw new Error(`Refusing to remove unexpected socket-path entry: ${this.pipePath}`);
      }
      this.removeOwnedStaleSocket(options.staleSocketDir, before);
    }
    this.listen(options, attempt + 1);
  }

  private removeOwnedStaleSocket(allowedDir: string, before: fs.Stats): void {
    const socketDir = path.dirname(path.resolve(this.pipePath));
    if (!path.isAbsolute(this.pipePath) || socketDir !== path.resolve(allowedDir)) {
      throw new Error(`Refusing to remove socket outside the private wmux directory: ${this.pipePath}`);
    }
    const dirStat = fs.lstatSync(socketDir);
    if (!dirStat.isDirectory() || dirStat.uid !== process.getuid?.() || (dirStat.mode & 0o077) !== 0) {
      throw new Error(`Refusing to use unsafe wmux socket directory: ${socketDir}`);
    }
    // A refused connection says nothing about a replacement installed while we awaited it.
    const after = fs.lstatSync(this.pipePath, { throwIfNoEntry: false });
    if (!after) return;
    if (!after.isSocket() || before.dev !== after.dev || before.ino !== after.ino || before.uid !== after.uid) {
      throw new Error(`Socket path changed during stale cleanup: ${this.pipePath}`);
    }
    fs.unlinkSync(this.pipePath);
  }

  private failStartup(err: Error): void {
    console.error(`[wmux] Pipe server failed: ${err.message}`);
    this.emit('startupError', err);
  }

  stop(): void {
    this.stopped = true;
    this.server?.close();
    this.server = null;
  }

  private handleV1(rawLine: string, reply: (text: string) => void): void {
    // V1 lines from wmux-spawned clients carry an "auth <token> " prefix
    // (WMUX_PIPE_TOKEN is injected into every wmux shell). All V1 commands
    // mutate UI state (notify, report_pwd, report_pr, shell state, …), so —
    // like privileged V2 methods — they require the per-instance token; an
    // unauthenticated local process must not be able to spoof them (issue
    // #72). Only `ping` (read-only liveness probe) stays public.
    const { authed, line } = this.stripAuthPrefix(rawLine);

    // Parse command and surfaceId from fixed positions, then handle args
    // per-command to avoid breaking paths that contain spaces (e.g. OneDrive).
    const firstSpace = line.indexOf(' ');
    const command = firstSpace === -1 ? line : line.substring(0, firstSpace);
    const rest = firstSpace === -1 ? '' : line.substring(firstSpace + 1);

    const secondSpace = rest.indexOf(' ');
    const surfaceId = secondSpace === -1 ? rest : rest.substring(0, secondSpace);
    const payload = secondSpace === -1 ? '' : rest.substring(secondSpace + 1);

    if (command === 'ping') {
      reply('pong\n');
      return;
    }

    if (!authed) {
      reply('unauthorized\n');
      return;
    }

    // A prompt carries two reports in one CLI call. Preserve the literal path,
    // then deliver the same sequenced state as a standalone report.
    const prompt = command === 'report_shell_state' && /^(seq=\d+) (idle|interrupted) ([^\r\n]+)$/.exec(payload);
    if (prompt) {
      this.emit('v1', { command: 'report_pwd', surfaceId, args: [prompt[3]] } satisfies V1Command);
    }
    const args = prompt ? [prompt[1], prompt[2]] : parseV1Args(command, command === 'report_pwd' ? payload : payload.trim());
    const v1Command: V1Command = { command, surfaceId, args };
    this.emit('v1', v1Command);
    reply('ok\n');
  }

  private stripAuthPrefix(line: string): { authed: boolean; line: string } {
    if (!line.startsWith('auth ')) return { authed: false, line };
    const rest = line.substring(5);
    const tokenEnd = rest.indexOf(' ');
    const token = tokenEnd === -1 ? rest : rest.substring(0, tokenEnd);
    return {
      authed: !!this.authToken && tokensMatch(token, this.authToken),
      line: tokenEnd === -1 ? '' : rest.substring(tokenEnd + 1).trimStart(),
    };
  }

  private handleV2(request: V2Request, reply: (text: string) => void): void {
    const respond = (result: any) => {
      const response: V2Response = { result, id: request.id };
      reply(JSON.stringify(response) + '\n');
    };

    const respondError = (code: number, message: string) => {
      const response: V2Response = { error: { code, message }, id: request.id };
      reply(JSON.stringify(response) + '\n');
    };

    // Authenticate privileged methods. Only read-only discovery methods
    // (identify/capabilities) are exempt so instance detection keeps working
    // without a token. -32001 signals "unauthorized" to clients.
    if (!PUBLIC_V2_METHODS.has(request.method)) {
      if (!this.authToken) {
        respondError(-32001, 'Unauthorized: pipe auth token not initialized');
        return;
      }
      if (!tokensMatch(request.token || '', this.authToken)) {
        respondError(-32001, 'Unauthorized: missing or invalid token');
        return;
      }
    }

    // Emit the V2 request and let handlers respond
    const handled = this.emit('v2', request, respond, respondError);
    if (!handled) {
      respondError(-32601, `Method not found: ${request.method}`);
    }
  }
}
