// Launch-local Native Pi 1.10 side conversations. Session replacement reloads
// extensions, so bootstrap metadata belongs to the in-memory session, not a closure.
import { statSync } from 'node:fs';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
export const isBtw = () => uuid.test(process.env.WMUX_NATIVE_BTW ?? '');

export function installBtw(pi) {
  if (!isBtw()) return;
  const nonce = process.env.WMUX_NATIVE_BTW;
  const key = `wmux:btw:${nonce}`;
  const metadata = ctx => ctx.sessionManager.getBranch().find(entry => entry.type === 'custom' && entry.customType === key);
  let busy = false;

  pi.on('before_provider_request', (event, ctx) => {
    const parentId = metadata(ctx)?.data?.parentId;
    if (ctx.model?.provider === 'openai-codex' && typeof parentId === 'string' && uuid.test(parentId)
      && event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) {
      return { ...event.payload, prompt_cache_key: parentId };
    }
  });

  pi.registerCommand(`wmux-btw-${nonce}`, {
    description: 'Private WMUX side conversation control',
    async handler(args, ctx) {
      const op = args.trim() === 'save' ? 'save' : 'init';
      // Keep a UI sink for failures during replacement; never access the stale
      // command context after newSession. withSession supplies the fresh sink.
      let ui = ctx.ui;
      let ownsBusy = false;
      const report = result => ui.setStatus(key, JSON.stringify({ op, ...result }));
      try {
        if (!['init', 'save'].includes(args.trim())) throw new Error('Expected init or save');
        if (ctx.mode !== 'rpc' || !ctx.isIdle() || ctx.hasPendingMessages() || busy) throw new Error('BTW requires an idle RPC conversation');
        if (ctx.sessionManager.getSessionFile()) throw new Error('BTW requires an in-memory session');
        busy = true;
        ownsBusy = true;
        // Loaded by Pi's extension resolver only when the private command runs.
        // Ordinary wmux-ask imports need no locally installed Pi SDK.
        const { buildSessionContext, SessionManager } = await import('@earendil-works/pi-coding-agent');
        if (op === 'init') {
          if (metadata(ctx)) throw new Error('BTW is already initialized');
          const seed = JSON.parse(await ctx.ui.input(key, 'init'));
          if (!seed || !Array.isArray(seed.messages) || typeof seed.parentId !== 'string' || !uuid.test(seed.parentId)
            || seed.guidance !== undefined && typeof seed.guidance !== 'string') throw new Error('Invalid BTW seed');
          const { messages } = seed;
          const model = ctx.model;
          const thinking = ctx.thinkingLevel;
          let setupError;
          const result = await ctx.newSession({
            async setup(sm) {
              try {
                for (const message of messages) sm.appendMessage(message);
                if (model) sm.appendModelChange(model.provider, model.id);
                if (thinking) sm.appendThinkingLevelChange(thinking);
                sm.appendCustomEntry(key, { parentId: seed.parentId, guidance: seed.guidance });
              } catch (error) { setupError = error; }
            },
            async withSession(next) {
              ui = next.ui;
              if (setupError) throw setupError;
              report({ id: next.sessionManager.getSessionId() });
            },
          });
          if (result.cancelled) throw new Error('BTW initialization was cancelled');
          return;
        }
        const marker = metadata(ctx);
        if (!marker) throw new Error('BTW is not initialized');
        const branch = ctx.sessionManager.getBranch();
        const side = new Set(branch.slice(branch.indexOf(marker) + 1).map(entry => entry.id));
        const guidance = marker.data?.guidance;
        const entries = ctx.sessionManager.getEntries().map(entry => {
          if (!guidance || !side.has(entry.id) || entry.type !== 'message' || entry.message.role !== 'user') return entry;
          const content = entry.message.content;
          // Remove only the exact main-supplied prefix on side user messages.
          // Frozen history, images, assistant text and tool results stay intact.
          const strip = text => typeof text === 'string' && text.startsWith(guidance) ? text.slice(guidance.length) : text;
          const clean = Array.isArray(content) ? content.map((part, index) => index === 0 && part.type === 'text' ? { ...part, text: strip(part.text) } : part) : strip(content);
          return { ...entry, message: { ...entry.message, content: clean } };
        });
        const { messages } = buildSessionContext(entries, ctx.sessionManager.getLeafId());
        if (!messages.some(message => message.role === 'user') || !messages.some(message => message.role === 'assistant')) {
          throw new Error('BTW has no user/assistant history to save');
        }
        // Pi chooses its normal session directory and a fresh UUID filename;
        // its first conversation write uses exclusive creation, never overwrite.
        const saved = SessionManager.create(ctx.cwd);
        for (const message of messages) saved.appendMessage(message);
        if (ctx.model) saved.appendModelChange(ctx.model.provider, ctx.model.id);
        if (ctx.thinkingLevel) saved.appendThinkingLevelChange(ctx.thinkingLevel);
        const file = saved.getSessionFile();
        report({ file, id: saved.getSessionId(), updatedAt: statSync(file).mtimeMs });
      } catch (error) {
        report({ error: error instanceof Error ? error.message : String(error) });
      } finally { if (ownsBusy) busy = false; }
    },
  });
}
