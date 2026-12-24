/** Pure, literal argv construction for the browser driver's private session. */

/** Only native snapshot refs may reach element commands; selectors are not refs. */
export function normaliseRef(ref: string): string {
  if (!/^@e\d+$/.test(ref) || ref !== ref.trim()) {
    throw Object.assign(new Error('ref must be a native @eN snapshot ref'), { rpcCode: -32602 });
  }
  return ref;
}

function requireRef(method: string, p: any): string {
  if (typeof p.ref !== 'string') {
    throw Object.assign(new Error(`${method} requires a "ref" param`), { rpcCode: -32602 });
  }
  return normaliseRef(p.ref);
}

const DEFAULT_REF_WAIT_MS = 10000;

export function toAgentBrowserArgv(method: string, params: any, session: string, screenshotPath?: string): string[] {
  const p = params ?? {};
  const head = ['--session', session];
  const ref = p.ref === undefined ? undefined : requireRef(method, p);

  switch (method) {
    case 'browser.navigate':
      return [...head, 'open', String(p.url ?? ''), ...(p.timeout !== undefined ? ['--timeout', String(p.timeout)] : [])];
    case 'browser.snapshot': return [...head, 'snapshot'];
    case 'browser.click': return [...head, 'click', requireRef(method, p)];
    case 'browser.type': return [...head, 'type', requireRef(method, p), '--', String(p.text ?? '')];
    case 'browser.fill': return [...head, 'fill', requireRef(method, p), '--', String(p.value ?? '')];
    case 'browser.get_text': return [...head, 'get', 'text', ref ?? 'body'];
    case 'browser.screenshot':
      return [...head, 'screenshot', ...(screenshotPath === undefined ? [] : [screenshotPath]), ...(p.fullPage ? ['--full'] : [])];
    case 'browser.eval':
      // Native eval joins all remaining argv, including a literal `--`.
      // One added JS whitespace protects leading options without changing the script.
      return [...head, 'eval', ` ${String(p.js ?? '')}`];
    case 'browser.wait':
      // Ref waits have a bounded native timeout; time-only waits require an explicit duration.
      if (ref) return [...head, 'wait', ref, '--timeout', String(typeof p.timeout === 'number' ? p.timeout : DEFAULT_REF_WAIT_MS)];
      if (typeof p.timeout === 'number') return [...head, 'wait', String(p.timeout)];
      throw Object.assign(new Error(`${method} requires a "ref" or a "timeout" param`), { rpcCode: -32602 });
    case 'browser.back': return [...head, 'back'];
    case 'browser.forward': return [...head, 'forward'];
    case 'browser.reload': return [...head, 'reload'];
    default:
      throw Object.assign(new Error(`Unknown: ${method}`), { rpcCode: -32601 });
  }
}
