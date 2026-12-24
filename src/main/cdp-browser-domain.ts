/**
 * A private connection exposes exactly one embedded page. Answer browser and
 * target commands here: Electron only supports the page-level debugger. In
 * particular, a page-session auto-attach must never re-announce its own target.
 */
/** What the page looks like right now. Read fresh per command — it navigates. */
export interface PageSnapshot {
  title: string;
  url: string;
}

export interface BrowserDomainContext {
  page: PageSnapshot;
  /** Chromium version of the running Electron, e.g. `150.0.7871.46`. */
  chromeVersion: string;
  v8Version: string;
  userAgent: string;
  /** The only target this endpoint exposes. */
  targetId: string;
  /** The single flattened session id wmux hands out for that target. */
  sessionId: string;
}

/** A protocol event to push at the client, before the command's own response. */
export interface BrowserDomainEvent {
  method: string;
  params: Record<string, unknown>;
  /** Present for events belonging to the page session (flattened protocol). */
  sessionId?: string;
}

export type BrowserDomainAction =
  /** Answer locally with this result. */
  | {
      type: 'result';
      result: Record<string, unknown>;
    }
  /** Not ours — hand it to the page debugger unchanged. */
  | { type: 'forward' }
  /** Answer with a protocol error. */
  | { type: 'error'; code: number; message: string };

export interface BrowserDomainReply {
  events: BrowserDomainEvent[];
  action: BrowserDomainAction;
}

/** The `Target.TargetInfo` for wmux's single page. */
export function targetInfo(ctx: BrowserDomainContext): Record<string, unknown> {
  return {
    targetId: ctx.targetId,
    type: 'page',
    title: ctx.page.title,
    url: ctx.page.url,
    attached: true,
    canAccessOpener: false,
    // No `browserContextId`: clients read its absence as "the default context",
    // which is the only one there is. Inventing an id would mean answering
    // `Target.getBrowserContexts` with it too, and then honouring it on every
    // command that takes one.
    browserContextId: undefined,
  };
}

const ok = (result: Record<string, unknown> = {}): BrowserDomainReply => ({
  events: [],
  action: { type: 'result', result },
});

const forward = (): BrowserDomainReply => ({ events: [], action: { type: 'forward' } });

const fail = (message: string, code = -32000): BrowserDomainReply => ({
  events: [],
  action: { type: 'error', code, message },
});

/** `Browser.*`, which is browser-level wherever it arrives. */
function handleBrowserDomain(method: string, ctx: BrowserDomainContext): BrowserDomainReply | null {
  switch (method) {
    case 'Browser.getVersion':
      return ok({
        protocolVersion: '1.3',
        product: `Chrome/${ctx.chromeVersion}`,
        revision: '',
        userAgent: ctx.userAgent,
        jsVersion: ctx.v8Version,
      });
    case 'Browser.setDownloadBehavior':
    case 'Browser.setPermission':
    case 'Browser.grantPermissions':
    case 'Browser.resetPermissions':
      // Accepted and ignored. A client sets these to make a run deterministic;
      // refusing aborts the run, while accepting costs it nothing it can see —
      // the panel is a webview with the app's own download and permission
      // behaviour, which is not wmux's to hand over to an automation client.
      return ok();
    case 'Browser.getWindowForTarget':
      return ok({ windowId: 1, bounds: { windowState: 'normal' } });
    case 'Browser.close':
      // Never. The "browser" is the user's wmux window, and a stray
      // `browser.close()` in an agent's script must not take it down.
      return ok();
    default:
      return null;
  }
}

/**
 * `Target.*` arriving ON THE PAGE SESSION — puppeteer sends these down every
 * attached session to discover out-of-process iframes.
 *
 * The answer is always "nothing here", and the part that matters is that it
 * emits NO EVENTS. This is not tidiness, it is the difference between working
 * and hanging the machine: when the page session answered `setAutoAttach` the
 * way the browser connection does — with an `attachedToTarget` for the page —
 * puppeteer treated it as a newly discovered child, attached to it, sent
 * `setAutoAttach` down the session it got back, and received another
 * attachment for the same target. Real puppeteer 24 went from `connect()` to
 * a 4 GB heap and `Ineffective mark-compacts near heap limit` inside
 * `browser.pages()`. A single webContents has no child targets, and saying so
 * is what terminates the recursion. A unit test asserting only the return
 * value passes either way: the bug is in the events.
 */
function handleSessionTargetDomain(
  method: string,
  params: Record<string, any>,
  ctx: BrowserDomainContext,
): BrowserDomainReply {
  switch (method) {
    case 'Target.setAutoAttach':
    case 'Target.setDiscoverTargets':
    case 'Target.setRemoteLocations':
      return ok();
    case 'Target.getTargetInfo':
      return params?.targetId && params.targetId !== ctx.targetId
        ? fail(`No target with given id found: ${params.targetId}`)
        : ok({ targetInfo: targetInfo(ctx) });
    case 'Target.getTargets':
      // The page itself, and nothing below it.
      return ok({ targetInfos: [targetInfo(ctx)] });
    default:
      // Including `attachToTarget`: there is nothing under this page to attach
      // to, and inventing a second session is how the loop above started.
      return fail(`'${method}' is not available on a wmux page session`, -32601);
  }
}

/** `Target.*` as asked by a client attached to `/devtools/browser/…`. */
function handleTargetDomain(
  method: string,
  params: Record<string, any>,
  ctx: BrowserDomainContext,
): BrowserDomainReply | null {
  const info = targetInfo(ctx);
  switch (method) {
    case 'Target.getBrowserContexts':
      // The exact call #237 died on. Empty means "only the default context",
      // which is the truth for a single webview.
      return ok({ browserContextIds: [] });

    case 'Target.setDiscoverTargets':
      // Chrome emits the existing targets before answering, and a client that
      // waits for `targetCreated` before doing anything else would otherwise
      // wait forever.
      return params?.discover === false
        ? ok()
        : { events: [{ method: 'Target.targetCreated', params: { targetInfo: info } }], action: { type: 'result', result: {} } };

    case 'Target.getTargets':
      return ok({ targetInfos: [info] });

    case 'Target.getTargetInfo':
      // A client may ask about the browser target itself (no targetId, or one
      // that is not the page). Only the page is describable here.
      if (params?.targetId && params.targetId !== ctx.targetId) {
        return fail(`No target with given id found: ${params.targetId}`);
      }
      return ok({ targetInfo: info });

    case 'Target.setAutoAttach':
      if (params?.autoAttach === false) return ok();
      return {
        events: [{
          method: 'Target.attachedToTarget',
          params: { sessionId: ctx.sessionId, targetInfo: info, waitingForDebugger: false },
        }],
        action: { type: 'result', result: {} },
      };

    case 'Target.attachToTarget':
      if (params?.targetId && params.targetId !== ctx.targetId) {
        return fail(`No target with given id found: ${params.targetId}`);
      }
      return {
        events: [{
          method: 'Target.attachedToTarget',
          params: { sessionId: ctx.sessionId, targetInfo: info, waitingForDebugger: false },
        }],
        action: { type: 'result', result: { sessionId: ctx.sessionId } },
      };

    case 'Target.detachFromTarget':
      return {
        events: [{
          method: 'Target.detachedFromTarget',
          params: { sessionId: ctx.sessionId, targetId: ctx.targetId },
        }],
        action: { type: 'result', result: {} },
      };

    case 'Target.activateTarget':
    case 'Target.setRemoteLocations':
    case 'Target.disposeBrowserContext':
      return ok();

    case 'Target.createTarget':
      return fail('wmux exposes only the existing browser guest', -32601);

    case 'Target.closeTarget':
      // `success: false` rather than a lie or a silent no-op: the page is the
      // user's browser panel and does not close on an automation client's say-so,
      // and a client told `true` would go on to wait for a target that never
      // goes away.
      return ok({ success: false });

    case 'Target.createBrowserContext':
      // Incognito. There is one webview with its own partition; pretending
      // otherwise would hand a client a context that silently shares cookies
      // with the default one.
      return fail('wmux exposes a single browser context', -32601);

    default:
      return null;
  }
}

/**
 * Decide what to do with one message from a client attached to the browser
 * endpoint.
 *
 * `sessionId` is the message's own field: absent for a browser-level command,
 * `ctx.sessionId` for one aimed at the page through the flattened protocol.
 * Anything else names a session wmux never handed out.
 */
export function handleBrowserCommand(
  method: string,
  params: Record<string, any> | undefined,
  sessionId: string | undefined,
  ctx: BrowserDomainContext,
): BrowserDomainReply {
  if (sessionId !== undefined && sessionId !== ctx.sessionId) {
    return fail(`Session with given id not found: ${sessionId}`, -32001);
  }

  const p = params ?? {};
  if (p.targetId !== undefined && p.targetId !== ctx.targetId) {
    return fail(`No target with given id found: ${p.targetId}`);
  }
  if (p.sessionId !== undefined && p.sessionId !== ctx.sessionId) {
    return fail(`Session with given id not found: ${p.sessionId}`, -32001);
  }
  if (p.browserContextId !== undefined && p.browserContextId !== '') {
    return fail('wmux exposes only this guest browser context');
  }

  const browserDomain = handleBrowserDomain(method, ctx);
  if (browserDomain) return browserDomain;

  if (method.startsWith('Target.')) {
    // Scope decides, and it decides more than politeness — see
    // `handleSessionTargetDomain`.
    if (sessionId !== undefined) return handleSessionTargetDomain(method, p, ctx);
    const handled = handleTargetDomain(method, p, ctx);
    if (handled) return handled;
    // An unknown `Target.*` is still browser-level, and forwarding it to the page
    // debugger yields Electron's "Not allowed" — which reads to the client as
    // wmux's page being broken rather than as a command wmux does not implement.
    return fail(`'${method}' wasn't found`, -32601);
  }

  // The guest transport handles input and reload before forwarding page commands.
  return forward();
}
