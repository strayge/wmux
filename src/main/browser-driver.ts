/**
 * A private agent-browser session drives exactly one embedded guest. Its CDP
 * capability, home, configuration and daemon files never overlap legacy sessions.
 * Commands are not retried: a failed action may already have reached the page.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentBrowserPath, runAgentBrowser, unwrapAgentData, type RunResult } from './agent-browser-cli';
import { toAgentBrowserArgv } from './agent-browser-verbs';
import { startBrowserProxy } from './cdp-proxy';
import { browserViews } from './browser-views';

const IDLE_MS = 60_000;
const COMMAND_MS = 35_000;
const drivers = new Map<number, Driver>();
const invalid = (message: string): Error => Object.assign(new Error(message), { rpcCode: -32602 });
const stale = (): Error => new Error('Stale browser ref; take a new snapshot of this guest');

/** An allowlist, not a deletion list: future native configuration stays isolated. */
function environment(home: string, endpoint: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMPDIR: home, TMP: home, TEMP: home, XDG_CONFIG_HOME: home,
    AGENT_BROWSER_CONFIG: path.join(home, 'config.json'), AGENT_BROWSER_CDP: endpoint,
    AGENT_BROWSER_EXECUTABLE_PATH: path.join(home, 'launch-disabled'),
    AGENT_BROWSER_DEFAULT_TIMEOUT: '10000', AGENT_BROWSER_IDLE_TIMEOUT_MS: String(IDLE_MS + 10_000),
    AGENT_BROWSER_NO_VERSION_CHECK: '1', NO_PROXY: '127.0.0.1,localhost',
  };
}

class Driver {
  readonly session = `d_${randomBytes(8).toString('hex')}`;
  readonly refs = new Map<string, string>();
  tail: Promise<unknown> = Promise.resolve();
  stopped = false;
  private home?: string;
  private binary?: string;
  private env?: NodeJS.ProcessEnv;
  private proxy?: Awaited<ReturnType<typeof startBrowserProxy>>;
  private daemon?: string;
  private generation = 0;
  private idle?: NodeJS.Timeout;
  private stopping?: Promise<void>;
  private readonly wcId: number;

  constructor(readonly guest: Electron.WebContents) {
    this.wcId = guest.id;
    guest.on('did-start-navigation', this.navigation);
    guest.on('did-navigate', this.committed);
    guest.on('did-navigate-in-page', this.inPage);
    guest.on('render-process-gone', this.gone);
    guest.once('destroyed', this.gone);
  }

  private navigation = (event: any, _url: string, _inPlace: boolean, mainFrame: boolean): void => {
    if (event?.isMainFrame ?? mainFrame) this.committed();
  };
  private committed = (): void => { this.generation++; this.refs.clear(); };
  private inPage = (_event: unknown, _url: string, mainFrame: boolean): void => { if (mainFrame) this.committed(); };
  private gone = (): void => { void this.stop(); };

  enqueue(method: string, params: any, started: number): Promise<any> {
    const requested = method === 'browser.wait' || method === 'browser.navigate' ? params?.timeout : 0;
    const budget = Math.max(COMMAND_MS, Number.isSafeInteger(requested) && requested <= 300_000 ? requested : 0);
    const deadline = started + 5000 + budget;
    const busy = new Error('Browser tab busy; command expired before dispatch');
    let timer: NodeJS.Timeout;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(busy), Math.max(0, deadline - Date.now()));
    });
    clearTimeout(this.idle);
    const result = this.tail.then(async () => {
      clearTimeout(timer);
      if (Date.now() >= deadline) throw busy;
      if (this.stopped || this.guest.isDestroyed()) throw new Error('Browser guest is no longer available');
      try { return await this.execute(method, params ?? {}, deadline); }
      catch (error) {
        // Invalid parameters/ref tokens never dispatched native work and do not
        // needlessly retire an otherwise healthy session.
        if (!(error as any)?.localValidation) void this.stop();
        throw error;
      }
    });
    const tail = result.catch(() => {});
    this.tail = tail;
    void tail.then(() => {
      if (!this.stopped && this.tail === tail) {
        this.idle = setTimeout(() => { void this.stop(); }, IDLE_MS);
        this.idle.unref();
      }
    });
    // Expiry answers the caller promptly; the queue still waits for the previous command.
    return Promise.race([result, expiry]);
  }

  private validate(method: string, params: any, screenshot?: string): string[] {
    try {
      const p = { ...params };
      if (p.ref !== undefined) {
        if (typeof p.ref !== 'string' || !p.ref) throw invalid('ref must be a non-empty string');
        const token = p.ref.replace(/^@/, '');
        const native = this.refs.get(token);
        if (native) p.ref = native;
        else throw stale();
      }
      if (p.timeout !== undefined && (typeof p.timeout !== 'number' || !Number.isSafeInteger(p.timeout) || p.timeout < 0 || p.timeout > 300_000)) {
        throw invalid('timeout must be an integer between 0 and 300000ms');
      }
      if (method === 'browser.navigate' && (typeof p.url !== 'string' || !p.url || p.url.startsWith('-'))) {
        throw invalid('browser.navigate requires a URL');
      }
      return toAgentBrowserArgv(method, p, this.session, screenshot);
    } catch (error) {
      throw Object.assign(error as Error, { localValidation: true });
    }
  }

  private async initialize(deadline: number): Promise<void> {
    if (this.proxy) return;
    this.binary = agentBrowserPath() ?? undefined;
    if (!this.binary) throw new Error('agent-browser is not installed. Install it for automation: npm install -g agent-browser@0.45.1');
    // macOS's usual temp directory exceeds the Unix socket path limit.
    this.home = await fs.promises.mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'wbd-'));
    await fs.promises.chmod(this.home, 0o700);
    await fs.promises.writeFile(path.join(this.home, 'config.json'), '{}', { mode: 0o600 });
    if (this.stopped || this.guest.isDestroyed()) throw new Error('Browser driver stopped during initialization');
    this.proxy = await startBrowserProxy(this.guest);
    this.env = environment(this.home, this.proxy.endpoint);
    if (this.stopped) throw new Error('Browser driver stopped during initialization');
    await this.native(['--session', this.session, 'get', 'url'], Math.min(COMMAND_MS, deadline - Date.now()));
    this.daemon = await this.identity();
    if (!this.daemon) throw new Error('Cannot establish browser daemon ownership');
  }

  /** File identity fences refs and cleanup without starting a replacement daemon. */
  private async identity(): Promise<string | undefined> {
    if (!this.home) return undefined;
    try {
      const base = path.join(this.home, '.agent-browser', this.session);
      const pid = await fs.promises.readFile(`${base}.pid`, 'utf8');
      if (!/^\s*[1-9]\d*\s*$/.test(pid)) return undefined;
      const files = process.platform === 'win32' ? [`${base}.pid`, `${base}.port`] : [`${base}.pid`, `${base}.sock`];
      const stats = await Promise.all(files.map((file) => fs.promises.stat(file)));
      return JSON.stringify([pid.trim(), ...stats.map((s) => [s.dev, s.ino, s.birthtimeMs, s.mtimeMs, s.size])]);
    } catch { return undefined; }
  }

  private async native(argv: string[], budget = COMMAND_MS, close = false): Promise<any> {
    if (budget <= 0) throw new Error('Browser command expired before dispatch');
    const env = { ...this.env };
    // A close must not attach/relaunch if its daemon disappeared after the
    // ownership check. No executable exists at the launch-disabled path.
    if (close) delete env.AGENT_BROWSER_CDP;
    const command = [...argv];
    const boundary = command.indexOf('--');
    command.splice(boundary < 0 ? command.length : boundary, 0, '--json');
    const result: RunResult = await runAgentBrowser(this.binary!, command, budget, env, { replaceEnv: true, cwd: this.home });
    if (result.timedOut) throw new Error('Browser command timed out; its outcome is unknown. Check the page before retrying.');
    const envelope = result.data as { success?: unknown; error?: unknown } | null;
    if (!result.ok || envelope?.success !== true) {
      const raw = typeof envelope?.error === 'string' ? envelope.error : result.stderr.trim() || result.stdout.trim();
      const detail = this.proxy ? raw.split(this.proxy.endpoint).join('[embedded browser]') : raw;
      throw new Error(detail || 'agent-browser returned an invalid response');
    }
    return unwrapAgentData(result) as any;
  }

  private async execute(method: string, params: any, deadline: number): Promise<any> {
    // Invalid requests must not start a daemon. Only a snapshot can establish refs.
    if (!this.proxy && method !== 'browser.screenshot') this.validate(method, params);
    await this.initialize(deadline);
    if (await this.identity() !== this.daemon) throw new Error('Browser daemon changed; take a new snapshot');
    if (this.stopped || this.guest.isDestroyed()) throw new Error('Browser driver is stopped');
    const screenshot = method === 'browser.screenshot' ? path.join(this.home!, 'screenshot.png') : undefined;
    const argv = this.validate(method, params, screenshot);
    const generation = this.generation;
    if (method === 'browser.snapshot') this.refs.clear();
    const budget = method === 'browser.wait' || method === 'browser.navigate'
      ? Math.max(COMMAND_MS, (params.timeout ?? 10_000) + 3000) : COMMAND_MS;
    const restore = method === 'browser.click' || method === 'browser.screenshot' ? browserViews.beginPaint(this.guest) : undefined;
    try {
      const data = await this.native(argv, Math.min(budget, deadline - Date.now()));
      if (this.stopped || this.guest.isDestroyed()) throw new Error('Browser guest closed during command');
      if (await this.identity() !== this.daemon || data?.lifecycle?.launched === true || data?.lifecycle?.restartedBackground === true || data?.lifecycle?.relaunchedBrowser === true) {
        throw new Error('Browser daemon changed during command; outcome is unknown');
      }
      switch (method) {
        case 'browser.snapshot': {
          if (generation !== this.generation) throw new Error('Browser navigated during snapshot; take a new snapshot');
          if (typeof data?.snapshot !== 'string' || !data.refs || typeof data.refs !== 'object') throw new Error('Invalid browser snapshot response');
          const nonce = randomBytes(12).toString('base64url');
          for (const ref of Object.keys(data.refs)) {
            if (/^e\d+$/.test(ref)) this.refs.set(`${ref}-${nonce}`, `@${ref}`);
          }
          // Page text and URLs can also contain literal strings such as “ref=e1”.
          const tree = data.snapshot.replace(/(\[|, )ref=(e\d+)(?=, |\])/g, (all: string, prefix: string, ref: string) => {
            const token = `${ref}-${nonce}`;
            return this.refs.has(token) ? `${prefix}ref=${token}` : all;
          });
          return { tree, refCount: this.refs.size };
        }
        case 'browser.get_text': {
          const text = data?.text ?? data?.content;
          if (typeof text !== 'string') throw new Error('Invalid browser text response');
          return { text };
        }
        case 'browser.eval':
          if (!data || !Object.prototype.hasOwnProperty.call(data, 'result')) throw new Error('Invalid browser evaluation response');
          return { result: data.result };
        case 'browser.screenshot':
          return { data: (await fs.promises.readFile(screenshot!)).toString('base64') };
        default: return { ok: true };
      }
    } finally {
      restore?.();
      if (screenshot) await fs.promises.unlink(screenshot).catch(() => {});
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.refs.clear();
    clearTimeout(this.idle);
    this.guest.removeListener('did-start-navigation', this.navigation);
    this.guest.removeListener('did-navigate', this.committed);
    this.guest.removeListener('did-navigate-in-page', this.inPage);
    this.guest.removeListener('render-process-gone', this.gone);
    this.guest.removeListener('destroyed', this.gone);
    // Revocation is immediate, even while the CLI still has pending work.
    this.proxy?.stop();
    this.stopping = this.tail.then(async () => {
      this.proxy?.stop();
      const owned = this.daemon && await this.identity() === this.daemon;
      if (owned) await this.native(['--session', this.session, 'close'], 3000, true).catch(() => {});
      // Do not unlink live/replaced daemon files. Its own explicit idle timeout
      // is the fallback when a bounded close cannot finish.
      if (this.home && !(await this.identity())) await fs.promises.rm(this.home, { recursive: true, force: true }).catch(() => {});
    }).finally(() => { if (drivers.get(this.wcId) === this) drivers.delete(this.wcId); });
    return this.stopping;
  }
}

export function runBrowserCommand(guest: Electron.WebContents, method: string, params: any, started = Date.now()): Promise<any> {
  if (guest.isDestroyed()) return Promise.reject(new Error('Browser guest is no longer available'));
  let driver = drivers.get(guest.id);
  if (driver?.stopped) return driver.stop().then(() => runBrowserCommand(guest, method, params, started));
  if (!driver) { driver = new Driver(guest); drivers.set(guest.id, driver); }
  return driver.enqueue(method, params, started);
}

export async function stopBrowserDriver(wcId: number): Promise<void> {
  await drivers.get(wcId)?.stop();
}

export async function stopBrowserDrivers(): Promise<void> {
  await Promise.all([...drivers.values()].map((driver) => driver.stop()));
}

export function browserDriversPending(): boolean {
  return drivers.size > 0;
}
