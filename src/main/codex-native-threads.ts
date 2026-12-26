/** Metadata/continuations never start a turn or override CLI permissions; bounded forks verified against 0.166.0 v2. */
import { realpath } from 'fs/promises';
import { posix, win32 } from 'path';
import { MAX_NATIVE_HISTORY_BYTES, type NativeTarget, type NativeHistoryItem } from '../shared/native-agent';
import type { CodexModel, CodexProjection, CodexThread } from '../shared/codex-native-state';
import { codexBranchPlan, sameCodexHistory, type CodexBranchPlan } from './codex-native-branch';

export type CodexCall = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
export const isCodexThreadId = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
const terminal = (value: unknown): boolean => ['completed', 'interrupted', 'failed'].includes(String(value));
const sameUpdatedAt = (thread: RecordValue, ms: number): boolean => typeof thread.updatedAt === 'number' && thread.updatedAt * 1000 === ms;

async function folder(target: NativeTarget, value: unknown): Promise<string> {
  if (!text(value) || /[\0\r\n]/.test(value)) throw new Error('Invalid Codex folder');
  const windows = target.host === 'windows';
  const path = windows ? win32 : posix;
  // Resolving '..' lexically can cross a symlink into an entirely different folder.
  if (!path.isAbsolute(value) || value.split(windows ? /[\\/]/ : '/').includes('..')
    || windows && (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value)
      || /^[\\/]{2}(?:[?.][\\/]|wsl(?:\$|\.localhost)[\\/])/i.test(value))
    || !windows && value.startsWith('//')) throw new Error('Invalid Codex folder');
  const local = target.host === 'darwin' && process.platform === 'darwin' || windows && process.platform === 'win32';
  const canonical = path.normalize(local ? await realpath(value) : value);
  const normalized = windows ? canonical.toLowerCase() : canonical;
  return normalized === path.parse(normalized).root ? normalized : normalized.replace(windows ? /[\\/]+$/ : /\/+$/, '');
}
export { folder as codexThreadFolder };

function usable(thread: RecordValue, persisted: boolean): boolean {
  return isCodexThreadId(thread.id) && thread.ephemeral === false && thread.parentThreadId == null
    && record(thread.source).subAgent === undefined && thread.attachedToThreadId == null && thread.canAcceptDirectInput !== false
    && ['idle', 'notLoaded'].includes(String(record(thread.status).type))
    && ['legacy', 'paginated'].includes(String(thread.historyMode))
    && (!persisted || text(thread.path));
}

async function checkedThread(response: RecordValue, target: NativeTarget, cwd: string, id?: string): Promise<RecordValue> {
  const thread = record(response.thread);
  if (!usable(thread, false) || id !== undefined && thread.id !== id) throw new Error('Codex thread is unavailable or active');
  if (await folder(target, thread.cwd) !== cwd || response.cwd !== undefined && await folder(target, response.cwd) !== cwd) {
    throw new Error('Codex thread belongs to a different folder');
  }
  return thread;
}

interface Budget { pages: number; records: number; bytes: number; imageBytes: number }
async function* pages(call: CodexCall, method: string, params: RecordValue, budget: Budget, maxPages = 200): AsyncGenerator<RecordValue[]> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < maxPages; page++) {
    if (++budget.pages > 200) throw new Error('Codex history exceeds the page limit');
    const response = await call(method, { ...params, limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(response.data)) throw new Error('Invalid Codex page');
    budget.records += response.data.length;
    // Keep the existing text budget. Only inline image bytes get the extra history allowance.
    budget.bytes += Buffer.byteLength(JSON.stringify(response.data, function (key, value) {
      if (key === 'url' && this.type === 'image' && typeof value === 'string' && value.startsWith('data:image/')) {
        budget.imageBytes += Buffer.byteLength(value);
        return '';
      }
      return value;
    }));
    if (budget.records > 50_000 || budget.bytes > 32 * 1024 * 1024 || budget.bytes + budget.imageBytes > MAX_NATIVE_HISTORY_BYTES) {
      throw new Error('Codex history exceeds the size limit');
    }
    yield response.data.map(record);
    if (response.nextCursor === null) return;
    if (!text(response.nextCursor) || seen.has(response.nextCursor)) throw new Error('Invalid Codex pagination cursor');
    cursor = response.nextCursor;
    seen.add(cursor);
  }
  throw new Error('Codex history exceeds the page limit');
}
const budget = (): Budget => ({ pages: 0, records: 0, bytes: 0, imageBytes: 0 });

async function history(call: CodexCall, id: string): Promise<unknown[]> {
  const limits = budget();
  const turns: RecordValue[] = [];
  const ids = new Set<string>();
  for await (const page of pages(call, 'thread/turns/list', { threadId: id, sortDirection: 'asc', itemsView: 'full' }, limits)) {
    for (const turn of page) {
      if (!text(turn.id) || ids.has(turn.id) || !terminal(turn.status) || !Array.isArray(turn.items)) {
        throw new Error('Codex history is active or inconsistent');
      }
      ids.add(turn.id);
      if (turn.itemsView !== 'full') {
        if (!['summary', 'notLoaded'].includes(String(turn.itemsView))) throw new Error('Invalid Codex items view');
        const items: RecordValue[] = [];
        for await (const itemPage of pages(call, 'thread/items/list', { threadId: id, turnId: turn.id, sortDirection: 'asc' }, limits)) {
          for (const entry of itemPage) {
            if (entry.turnId !== turn.id) throw new Error('Invalid Codex item ownership');
            items.push({ ...record(entry.item),
              ...(typeof entry.startedAtMs === 'number' ? { startedAtMs: entry.startedAtMs } : {}),
              ...(typeof entry.completedAtMs === 'number' ? { completedAtMs: entry.completedAtMs } : {}) });
          }
        }
        turn.items = items;
        turn.itemsView = 'full';
      }
      const itemIds = new Set<string>();
      for (const raw of turn.items as unknown[]) {
        const item = record(raw);
        if (!text(item.id) || !text(item.type) || itemIds.has(item.id)) throw new Error('Invalid Codex history item');
        itemIds.add(item.id);
      }
      turns.push(turn);
    }
  }
  if (!turns.length) throw new Error('Codex thread has no recorded turns');
  return turns;
}

function settings(response: RecordValue): Partial<CodexProjection> {
  const sandbox = record(response.sandbox);
  // Whitelist only displayable effective settings, never return config/auth blobs.
  const policy: RecordValue = {};
  if (['readOnly', 'workspaceWrite', 'externalSandbox', 'dangerFullAccess'].includes(String(sandbox.type))) policy.type = sandbox.type;
  if (typeof sandbox.networkAccess === 'boolean' || ['restricted', 'enabled'].includes(String(sandbox.networkAccess))) policy.networkAccess = sandbox.networkAccess;
  if (Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.every(text)) policy.writableRoots = sandbox.writableRoots;
  for (const key of ['excludeTmpdirEnvVar', 'excludeSlashTmp']) {
    if (typeof sandbox[key] === 'boolean') policy[key] = sandbox[key];
  }
  const profile = record(response.activePermissionProfile);
  if (text(profile.id)) policy.activePermissionProfile = { id: profile.id, extends: text(profile.extends) ? profile.extends : null };
  const approval = response.approvalPolicy;
  const granular = record(record(approval).granular);
  const flags: RecordValue = {};
  for (const key of ['sandbox_approval', 'rules', 'skill_approval', 'request_permissions', 'mcp_elicitations']) {
    if (typeof granular[key] === 'boolean') flags[key] = granular[key];
  }
  return {
    model: text(response.model) ? response.model : undefined,
    effort: text(response.reasoningEffort) ? response.reasoningEffort : undefined,
    sandbox: policy.type ? JSON.stringify(policy) : undefined,
    approvalPolicy: typeof approval === 'string' && ['untrusted', 'on-request', 'never'].includes(approval) ? approval
      : Object.keys(flags).length ? JSON.stringify({ granular: flags }) : undefined,
    reviewer: ['user', 'auto_review', 'guardian_subagent'].includes(String(response.approvalsReviewer)) ? response.approvalsReviewer as string : undefined,
  };
}

export async function openCodexThread(
  call: CodexCall, target: NativeTarget, action: 'new' | 'resume' | 'fork', id?: string, expected?: Pick<NativeHistoryItem, 'cwd' | 'updatedAt'>,
): Promise<{ threadId: string; turns: unknown[]; persisted: boolean; settings: Partial<CodexProjection> }> {
  if (!['new', 'resume', 'fork'].includes(action) || action === 'new' && id !== undefined
    || action !== 'new' && !isCodexThreadId(id)) throw new Error('An exact Codex thread ID is required');
  const cwd = await folder(target, target.cwd);
  if (expected && cwd !== expected.cwd) throw new Error('Codex history folder changed');
  if (action !== 'new') {
    const source = await checkedThread(await call('thread/read', { threadId: id, includeTurns: false }), target, cwd, id);
    if (!usable(source, true)) throw new Error('Codex thread is not persisted');
    if (expected && !sameUpdatedAt(source, expected.updatedAt)) throw new Error('Codex history changed since listing');
    // Loaded-but-unused threads have a path before the rollout actually exists.
    if (record(source.status).type === 'idle') {
      const last = await call('thread/turns/list', { threadId: id, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 });
      if (!Array.isArray(last.data) || !last.data.length || !terminal(record(last.data[0]).status)) {
        throw new Error('Codex thread has no recorded turns or is active');
      }
    }
  }
  // In particular, never supply cwd on resume/fork: doing so can disguise a wrong-folder source.
  const response = await call(`thread/${action === 'new' ? 'start' : action}`, action === 'new'
    ? { cwd: target.cwd } : { threadId: id, excludeTurns: true });
  const thread = await checkedThread(response, target, cwd, action === 'resume' ? id : undefined);
  if (action === 'fork' && (thread.id === id || thread.forkedFromId !== id)) throw new Error('Invalid Codex fork identity');
  const openedId = thread.id as string;
  if (action === 'new') return { threadId: openedId, turns: [], persisted: false, settings: settings(response) };
  if (!usable(thread, true)) throw new Error('Codex thread is not persisted');
  const turns = await history(call, openedId);
  await checkedThread(await call('thread/read', { threadId: openedId, includeTurns: false }), target, cwd, openedId);
  return { threadId: openedId, turns, persisted: true, settings: settings(response) };
}

/** Read exact persisted source history, including item ownership, before choosing a stable turn. */
export async function readCodexBranch(call: CodexCall, target: NativeTarget, id: string, entryId: string): Promise<CodexBranchPlan> {
  if (!isCodexThreadId(id) || typeof entryId !== 'string' || !entryId || entryId.length > 512) throw new Error('Invalid Codex branch selection');
  const cwd = await folder(target, target.cwd);
  const source = await checkedThread(await call('thread/read', { threadId: id, includeTurns: false }), target, cwd, id);
  if (!usable(source, true)) throw new Error('Codex thread is not persisted');
  const turns = await history(call, id);
  await checkedThread(await call('thread/read', { threadId: id, includeTurns: false }), target, cwd, id);
  return codexBranchPlan(id, turns, entryId);
}

/** Stage a new thread before the caller relinquishes the original conversation. */
export async function openCodexBranch(call: CodexCall, target: NativeTarget, plan: CodexBranchPlan): ReturnType<typeof openCodexThread> {
  const cwd = await folder(target, target.cwd);
  await checkedThread(await call('thread/read', { threadId: plan.source, includeTurns: false }), target, cwd, plan.source);
  if (!sameCodexHistory(plan.turns, await history(call, plan.source))) throw new Error('Codex source history changed');
  const response = await call(plan.lastTurnId ? 'thread/fork' : 'thread/start', plan.lastTurnId
    ? { threadId: plan.source, lastTurnId: plan.lastTurnId, excludeTurns: true } : { cwd: target.cwd });
  const thread = await checkedThread(response, target, cwd);
  if (thread.id === plan.source || plan.lastTurnId && thread.forkedFromId !== plan.source) throw new Error('Invalid Codex fork identity');
  if (!plan.lastTurnId) {
    if (thread.forkedFromId != null || !Array.isArray(thread.turns) || thread.turns.length) throw new Error('Codex new branch is not empty or independent');
    return { threadId: thread.id as string, turns: [], persisted: false, settings: settings(response) };
  }
  if (!usable(thread, true)) throw new Error('Codex fork is not persisted');
  const turns = await history(call, thread.id as string);
  if (record(turns.at(-1)).id !== plan.lastTurnId || !sameCodexHistory(plan.retained, turns)) {
    throw new Error('Codex did not preserve the requested branch boundary; this version may not support lastTurnId');
  }
  await checkedThread(await call('thread/read', { threadId: thread.id, includeTurns: false }), target, cwd, thread.id as string);
  return { threadId: thread.id as string, turns, persisted: true, settings: settings(response) };
}

/** Recheck the listed folder and recorded history without acquiring the thread's writer. */
export async function checkCodexRecent(call: CodexCall, target: NativeTarget, id: string, updatedAt: number): Promise<number> {
  if (!isCodexThreadId(id)) throw new Error('An exact Codex thread ID is required');
  const cwd = await folder(target, target.cwd);
  if (cwd !== target.cwd) throw new Error('Codex history folder changed');
  const source = await checkedThread(await call('thread/read', { threadId: id, includeTurns: false }), target, cwd, id);
  if (!usable(source, true)) throw new Error('Codex thread is not persisted');
  // On Windows thread/list truncates fractional seconds but thread/read can round up.
  // Allow that discrepancy only with matching recency, then pin the exact read timestamp.
  if (!sameUpdatedAt(source, updatedAt) && !(sameUpdatedAt(source, updatedAt + 1000)
    && source.recencyAt === updatedAt / 1000)) throw new Error('Codex history changed since listing');
  const last = await call('thread/turns/list', { threadId: id, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 });
  if (!Array.isArray(last.data) || !last.data.length || !terminal(record(last.data[0]).status)) {
    throw new Error('Codex thread has no recorded turns or is active');
  }
  const current = await checkedThread(await call('thread/read', { threadId: id, includeTurns: false }), target, cwd, id);
  if (current.updatedAt !== source.updatedAt || !usable(current, true)) throw new Error('Codex history changed since listing');
  return (source.updatedAt as number) * 1000;
}

export async function listCodexThreads(call: CodexCall, target: NativeTarget): Promise<CodexThread[]> {
  return (await listCodexHistory(call, target, false, 50)).map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
}

/** A bounded recent-first metadata scan supports client-side search without reading transcripts. */
export async function listCodexHistory(call: CodexCall, target: NativeTarget, allFolders = false, limit = 500): Promise<NativeHistoryItem[]> {
  const cwd = await folder(target, target.cwd);
  const result: NativeHistoryItem[] = [];
  const seen = new Set<string>();
  let scannedPages = 0;
  // Filter locally as well: server equality filters miss symlink aliases such as macOS /tmp.
  for await (const page of pages(call, 'thread/list', { archived: false, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [] }, budget())) {
    for (const thread of page) {
      if (!usable(thread, true) || seen.has(thread.id as string) || typeof thread.updatedAt !== 'number' || !Number.isFinite(thread.updatedAt)) continue;
      let originalFolder: string;
      try {
        originalFolder = await folder(target, thread.cwd);
        if (!allFolders && originalFolder !== cwd) continue;
      } catch { continue; }
      seen.add(thread.id as string);
      if (record(thread.status).type === 'idle') {
        try {
          const last = await call('thread/turns/list', { threadId: thread.id, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 });
          if (!Array.isArray(last.data) || !last.data.length || !terminal(record(last.data[0]).status)) continue;
        } catch { continue; }
      }
      const updatedAt = thread.updatedAt * 1000;
      if (!Number.isFinite(updatedAt)) continue;
      result.push({ id: thread.id as string, title: (text(thread.name) && thread.name.trim()) || (text(thread.preview) && thread.preview.trim()) || 'Untitled thread', cwd: originalFolder, updatedAt });
      if (result.length === limit) return result;
    }
    if (++scannedPages === 10) return result;
  }
  return result;
}

export async function listCodexModels(call: CodexCall): Promise<CodexModel[]> {
  const models = new Map<string, CodexModel>();
  for await (const page of pages(call, 'model/list', { includeHidden: false }, budget(), 10)) {
    for (const model of page) {
      // `model`, not the catalog entry ID, is accepted by thread/start and turn/start.
      if (!text(model.model) || model.hidden === true || !Array.isArray(model.supportedReasoningEfforts)) continue;
      const efforts = [...new Set(model.supportedReasoningEfforts.map(value => record(value).reasoningEffort).filter(text))];
      models.set(model.model, { id: model.model, name: text(model.displayName) ? model.displayName : model.model, efforts,
        ...(text(model.defaultReasoningEffort) && efforts.includes(model.defaultReasoningEffort) ? { defaultEffort: model.defaultReasoningEffort } : {}) });
    }
  }
  return [...models.values()];
}
