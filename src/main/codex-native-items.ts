/** Codex app-server 0.180.0 display projection, checked against its generated v2 schema.
 * Wire payloads are not UI records: only explicit public display fields cross this boundary.
 */
import { isDeepStrictEqual } from 'node:util';
import type { CodexEvent, CodexProjection } from '../shared/codex-native-state';
import { MAX_NATIVE_HISTORY_BYTES, type NativeEntry, type NativeMessage } from '../shared/native-agent';
import { nativeHistoryImage } from './native-image';
import { subagentGroup, timedSubagent, type NativeSubagent } from '../shared/native-subagents';
import { codexFinalReply, codexPromptDraft } from './codex-native-branch';

const MAX_ENTRIES = 400;
const MAX_TEXT = 32_768;
const MAX_PARTS = 128;
const MAX_AGENTS = 128;
const MAX_LIMITS = 32;
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown, max = MAX_TEXT): string | undefined => typeof value === 'string' ? value.slice(0, max) : undefined;
const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value.slice(0, MAX_PARTS) : [];
const sensitiveTool = (value: unknown): boolean => typeof value === 'string' && /(?:^|[./:])(?:request_user_input|requestUserInput|ask_user|AskUserQuestion)$/.test(value);
function join(parts: Iterable<string>): string {
  let result = '';
  for (const part of parts) {
    if (!part) continue;
    if (result.length >= MAX_TEXT) break;
    result += (result ? '\n' : '') + part.slice(0, MAX_TEXT - result.length);
  }
  return result.slice(0, MAX_TEXT);
}
function output(value: unknown, types: readonly string[]): string {
  return join(array(value).flatMap(part => {
    const block = object(part);
    return block && types.includes(String(block.type)) && typeof block.text === 'string' ? [block.text] : [];
  }));
}
function mediaOutput(value: unknown, types: readonly string[], allowImages: boolean): NativeMessage['content'] {
  const prose = output(value, types);
  if (!allowImages) return prose;
  const budget = { count: 0, bytes: 0 };
  const images = array(value).flatMap(value => {
    const part = object(value);
    if (!part || !['image', 'localImage', 'inputImage', 'input_image'].includes(String(part.type))) return [];
    const source = part.type === 'image' ? (typeof part.url === 'string' ? part.url : part)
      : part.type === 'inputImage' ? part.imageUrl : part.type === 'input_image' ? part.image_url : undefined;
    return [nativeHistoryImage(source, budget)];
  });
  return images.length ? [...(prose ? [{ type: 'text', text: prose }] : []), ...images] : prose;
}
function toolStatus(value: unknown, historical: boolean): string | undefined {
  if (value === 'inProgress') return historical ? 'unknown' : value;
  return typeof value === 'string' && ['completed', 'failed', 'declined', 'interrupted'].includes(value) ? value : undefined;
}
function agentStatus(value: unknown, historical: boolean): NativeSubagent['status'] | undefined {
  switch (value) {
    case 'pendingInit': return historical ? 'unknown' : 'accepted';
    case 'running': return historical ? 'unknown' : 'active';
    case 'completed': return 'completed';
    case 'errored': return 'failed';
    case 'interrupted': case 'shutdown': return 'stopped';
    case 'notFound': return 'unknown';
    default: return undefined;
  }
}
interface Item {
  type: string;
  turnId?: string;
  entry: NativeEntry;
  summaries?: Map<number, string>;
  tool?: Record<string, unknown>;
}
type Limit = NonNullable<CodexProjection['limits']>[number];
interface Bucket { name: string; primary?: Limit; secondary?: Limit }

export class CodexItems {
  private items = new Map<string, Item>();
  private sizes = new Map<string, number>();
  private bytes = 0;
  private rawChanges = new Map<string, unknown>();
  private activeTurn?: string;
  private agents = new Map<string, NativeSubagent>();
  private liveChildren = new Map<string, string>();
  private childTurns = new Map<string, { id: string; status: NativeSubagent['status'] }>();
  private closedTurns = new Set<string>();
  private evictedItems = new Set<string>();
  private limits = new Map<string, Bucket>();
  private branchTurns = new Map<string, { firstUser?: string; prompt?: string; last?: string; reply?: string; seen: Set<string> }>();

  constructor(private readonly emit: (event: CodexEvent) => void, private readonly maxEntries = MAX_ENTRIES,
    private readonly allowImages = false, private readonly maxBytes = MAX_NATIVE_HISTORY_BYTES) {}

  /** Approval callers get the unabridged provider changes, never the truncated display diff. */
  fileChanges(itemId: string): unknown {
    const item = this.items.get(itemId);
    return this.activeTurn && item?.turnId === this.activeTurn && item.type === 'fileChange' && !item.entry.complete
      ? this.rawChanges.get(itemId) : undefined;
  }

  /** Elicitation has no item ID. Ambiguous calls and expired history cannot authorize an action. */
  matchingTool(params: Record<string, unknown>): unknown {
    const meta = object(params._meta);
    if (!meta || meta.codex_approval_kind !== 'mcp_tool_call') return;
    let match;
    for (const { tool, turnId } of this.items.values()) {
      if (!tool || turnId !== this.activeTurn || turnId !== params.turnId || tool.server !== params.serverName
        || tool.environmentId !== params.environmentId || tool.tool !== meta.tool_name || !isDeepStrictEqual(tool.arguments, meta.tool_params ?? null)) continue;
      if (match) return;
      match = tool;
    }
    return match;
  }

  knowsChild(threadId: string): boolean { return this.agents.has(threadId); }

  /** Saved rows and arbitrary wait/send receivers cannot mint a child capability. */
  knowsLiveChild(threadId: string, parentThreadId: string): boolean {
    return this.agents.has(threadId) && this.liveChildren.get(threadId) === parentThreadId;
  }

  /** Only the already-observed, bounded display projection is inspectable. */
  transcript(): NativeEntry[] { return this.entries(); }

  /** A child may finish without its parent ever issuing a wait call. */
  childTurn(threadId: string, turnId: unknown, status: NativeSubagent['status']): void {
    if (!id(threadId) || typeof turnId !== 'string' || !id(turnId)) return;
    if (status !== 'active' && this.childTurns.get(threadId)?.id !== turnId) return;
    const agent = this.agents.get(threadId);
    if (agent && status !== 'active') this.childTurns.delete(threadId);
    else {
      this.childTurns.set(threadId, { id: turnId, status });
      while (this.childTurns.size > MAX_AGENTS) this.childTurns.delete(this.childTurns.keys().next().value!);
    }
    if (!agent || agent.status === status) return;
    this.confirmChild(threadId, { ...agent, status,
      ...(status === 'active' ? { result: undefined, error: undefined, activity: undefined } : {}) }, subagentGroup(this.agents.values()));
    this.emit({ type: 'state', patch: { subagents: [...this.agents.values()] } });
  }

  /** History is replacement display state, not a replay of requests or notification effects. */
  history(turns: unknown[]): void {
    this.items.clear(); this.sizes.clear(); this.bytes = 0; this.rawChanges.clear(); this.agents.clear(); this.liveChildren.clear(); this.childTurns.clear(); this.closedTurns.clear(); this.evictedItems.clear(); this.branchTurns.clear(); this.activeTurn = undefined;
    for (const value of turns) {
      const turn = object(value);
      if (!turn) continue;
      const turnId = id(turn.id);
      for (const item of Array.isArray(turn.items) ? turn.items : []) this.accept(item, turnId, true, true, false);
      if (turnId && turn.status !== 'inProgress') { this.markBranch(turnId, turn.error ? 'failed' : turn.status, false); this.closeTurn(turnId); }
    }
    this.emit({ type: 'history', entries: this.entries() });
    this.emit({ type: 'state', patch: { subagents: [...this.agents.values()], plan: [], usage: undefined } });
  }

  /** Main owns thread/turn correlation and live requests before forwarding notifications here. */
  notify(method: string, params: Record<string, unknown>): void {
    if (method === 'account/rateLimits/updated') { this.rateLimits(params); return; }
    if (method === 'thread/tokenUsage/updated') {
      const usage = object(params.tokenUsage), last = object(usage?.last);
      const tokens = number(last?.totalTokens), contextWindow = number(usage?.modelContextWindow);
      if (tokens !== undefined) this.emit({ type: 'state', patch: { usage: { tokens, ...(contextWindow !== undefined ? { contextWindow } : {}) } } });
      return;
    }
    const turnId = id(params.turnId) ?? id(object(params.turn)?.id);
    if (method === 'turn/completed') {
      if (!turnId) return;
      this.rawChanges.clear();
      if (this.activeTurn === turnId) this.activeTurn = undefined;
      const turn = object(params.turn);
      for (const item of Array.isArray(turn?.items) ? turn.items : []) this.accept(item, turnId, true);
      for (const current of this.items.values()) {
        if (!current.entry.complete && current.turnId === turnId) {
          current.summaries = undefined;
          current.tool = undefined;
          current.entry = { ...current.entry, complete: true, message: { ...current.entry.message, status: current.entry.message.status === 'inProgress' ? 'unknown' : current.entry.message.status } };
          this.emit({ type: 'entry', entry: current.entry });
        }
      }
      this.markBranch(turnId, turn?.error ? 'failed' : turn?.status);
      this.closeTurn(turnId);
      if (this.activeTurn === turnId) this.activeTurn = undefined;
      return;
    }
    if (turnId && this.closedTurns.has(turnId)) return;
    if (method === 'item/started' || method === 'item/completed') {
      this.accept(params.item, turnId, method === 'item/completed'); return;
    }
    if (method === 'turn/started') {
      if (turnId && turnId !== this.activeTurn) this.rawChanges.clear();
      this.activeTurn = turnId;
      this.emit({ type: 'state', patch: { plan: [] } }); return;
    }
    if (method === 'turn/plan/updated') {
      const plan = array(params.plan).flatMap(value => {
        const step = object(value), status = step?.status;
        return typeof step?.step === 'string' && ['pending', 'inProgress', 'completed'].includes(String(status))
          ? [{ step: step.step.slice(0, 2048), status: String(status) }] : [];
      });
      this.emit({ type: 'state', patch: { plan } });
      if (turnId && typeof params.explanation === 'string') this.synthetic(`codex:turn-plan:${turnId}`, turnId, 'plan', { role: 'assistant', content: text(params.explanation) ?? '' }, false);
      return;
    }
    if (method === 'turn/diff/updated') {
      if (turnId && typeof params.diff === 'string') this.synthetic(`codex:turn-diff:${turnId}`, turnId, 'diff', { role: 'toolResult', toolName: 'fileChange', content: text(params.diff) ?? '' }, true);
      return;
    }
    // Raw reasoning, terminal stdin, raw responses and arbitrary extension messages are excluded.
    const types: Record<string, string> = {
      'item/agentMessage/delta': 'agentMessage', 'item/plan/delta': 'plan',
      'item/commandExecution/outputDelta': 'commandExecution',
      'item/reasoning/summaryTextDelta': 'reasoning', 'item/reasoning/summaryPartAdded': 'reasoning',
      'item/fileChange/patchUpdated': 'fileChange', 'item/mcpToolCall/progress': 'mcpToolCall',
    };
    const type = types[method], itemId = id(params.itemId);
    if (!type || !itemId || this.evictedItems.has(itemId)) return;
    let current = this.items.get(itemId);
    if (current?.entry.complete || current && (current.type !== type || turnId && current.turnId && turnId !== current.turnId)) return;
    if (type === 'fileChange') {
      if (!Array.isArray(params.changes)) return;
      const entry = this.project({ id: itemId, type, changes: params.changes, status: 'inProgress' }, false, false);
      if (entry) {
        this.activeTurn ??= turnId;
        if (turnId && turnId === this.activeTurn) this.rawChanges.set(itemId, params.changes);
        this.put(itemId, { type, turnId: turnId ?? current?.turnId, ...entry });
      }
      return;
    }
    const summaryIndex = params.summaryIndex;
    if (type === 'reasoning' && (typeof summaryIndex !== 'number' || !Number.isSafeInteger(summaryIndex) || summaryIndex < 0 || summaryIndex >= MAX_PARTS)) return;
    const delta = text(type === 'mcpToolCall' ? params.message : params.delta);
    if (delta === undefined && method !== 'item/reasoning/summaryPartAdded') return;
    if (!current) {
      const projected = this.project({ id: itemId, type }, false, false);
      if (!projected) return;
      current = { type, turnId, ...projected };
    }
    let message: NativeMessage;
    if (type === 'reasoning') {
      const summaries = new Map(current.summaries);
      const index = summaryIndex as number;
      const otherLength = [...summaries].reduce((length, [part, value]) => length + (part === index ? 0 : value.length), 0);
      if (delta !== undefined) summaries.set(index, ((summaries.get(index) ?? '') + delta).slice(0, Math.max(0, MAX_TEXT - otherLength)));
      else if (!summaries.has(index)) summaries.set(index, '');
      current.summaries = summaries;
      message = { ...current.entry.message, content: [{ type: 'thinking', thinking: join([...summaries].sort(([a], [b]) => a - b).map(([, part]) => part)) }] };
    } else {
      const previous = typeof current.entry.message.content === 'string' ? current.entry.message.content : '';
      message = { ...current.entry.message, content: (previous + (type === 'mcpToolCall' && previous ? '\n' : '') + (delta ?? '')).slice(0, MAX_TEXT) };
    }
    this.put(itemId, { ...current, entry: { ...current.entry, message } });
  }

  private accept(value: unknown, turnId: string | undefined, complete: boolean, historical = false, publish = true): void {
    const raw = object(value), itemId = id(raw?.id);
    if (!raw || !itemId || typeof raw.type !== 'string') return;
    const old = this.items.get(itemId);
    if (turnId && !this.closedTurns.has(turnId)) this.trackBranch(turnId, raw);
    if (!historical && (old?.entry.complete || this.evictedItems.has(itemId)) || old && (old.type !== raw.type || old.turnId && turnId && old.turnId !== turnId)) return;
    if (old && !complete || !historical && turnId && this.closedTurns.has(turnId)) return;
    const projected = this.project(raw, complete, historical);
    if (!projected) {
      // Do not synthesize a later progress card for a deliberately excluded question tool.
      if (sensitiveTool(raw.tool) || sensitiveTool(raw.name)) {
        this.evictedItems.add(itemId);
        while (this.evictedItems.size > MAX_ENTRIES * 4) this.evictedItems.delete(this.evictedItems.values().next().value!);
      }
      return;
    }
    if (!historical) this.activeTurn ??= turnId;
    if (raw.type === 'fileChange') {
      if (!historical && !complete && turnId && turnId === this.activeTurn && Array.isArray(raw.changes)) this.rawChanges.set(itemId, raw.changes);
      else this.rawChanges.delete(itemId);
    }
    this.observeAgents(raw, historical, publish, turnId);
    const tool = !historical && !complete && raw.type === 'mcpToolCall' && raw.status === 'inProgress'
      ? { server: raw.server, environmentId: raw.environmentId, tool: raw.tool, arguments: raw.arguments } : undefined;
    this.put(itemId, { type: raw.type, turnId: turnId ?? old?.turnId, tool, ...projected }, publish);
  }

  private project(raw: Record<string, unknown>, complete: boolean, historical: boolean): Pick<Item, 'entry' | 'summaries'> | undefined {
    const itemId = id(raw.id);
    if (!itemId) return;
    let message: NativeMessage;
    let summaries: Map<number, string> | undefined;
    const status = toolStatus(raw.status, historical);
    const tool = (name: string, content: NativeMessage['content'] = '', args?: Record<string, unknown>): NativeMessage => ({
      role: 'toolResult', toolCallId: itemId, toolName: name, content, status,
      isError: status === 'failed' || status === 'declined' || raw.success === false,
      ...(args ? { args } : {}),
    });
    switch (raw.type) {
      case 'userMessage': {
        // A screenshot-only turn must stay visible without exposing provider URLs or local paths.
        const imageCount = array(raw.content).filter(part => object(part)?.type === 'image' || object(part)?.type === 'localImage').length;
        let textLength = 0;
        const truncated = Array.isArray(raw.content) && raw.content.some((value, index) => {
          const part = object(value);
          if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text) return false;
          textLength += part.text.length + (textLength ? 1 : 0);
          return index >= MAX_PARTS || textLength > MAX_TEXT;
        });
        const media = mediaOutput(raw.content, ['text'], this.allowImages);
        const previews = Array.isArray(media) && media.some(part => part.type === 'image' && typeof part.data === 'string');
        message = { role: 'user', content: previews ? media : output(raw.content, ['text']), ...(imageCount && { imageCount }), ...(truncated && { truncated: true }) }; break;
      }
      case 'agentMessage': case 'plan':
        message = { role: 'assistant', content: text(raw.text) ?? '', ...(typeof raw.text === 'string' && raw.text.length > MAX_TEXT && { truncated: true }) }; break;
      case 'reasoning':
        summaries = new Map();
        for (const [index, part] of array(raw.summary).entries()) {
          if (typeof part !== 'string') continue;
          const remaining = MAX_TEXT - [...summaries.values()].reduce((length, value) => length + value.length, 0);
          summaries.set(index, part.slice(0, remaining));
        }
        message = { role: 'assistant', content: [{ type: 'thinking', thinking: join(summaries.values()) }] };
        if (complete) summaries = undefined;
        break;
      case 'commandExecution':
        message = { ...tool('commandExecution', text(raw.aggregatedOutput) ?? '', { command: text(raw.command) ?? '', cwd: text(raw.cwd, 4096) ?? '' }),
          exitCode: typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? raw.exitCode : undefined,
          durationMs: number(raw.durationMs), isError: status === 'failed' || status === 'declined' || typeof raw.exitCode === 'number' && raw.exitCode !== 0,
        }; break;
      case 'fileChange': {
        const changes = array(raw.changes).flatMap(value => {
          const change = object(value), kind = object(change?.kind);
          if (typeof change?.path !== 'string') return [];
          return [{ path: change.path.slice(0, 4096), diff: text(change.diff) ?? '', movePath: text(kind?.move_path, 4096) }];
        });
        message = tool('fileChange', join(changes.map(change => join([change.path, ...(change.movePath ? [change.movePath] : []), change.diff]))), { paths: join(changes.map(change => change.path)) });
        break;
      }
      case 'mcpToolCall': {
        if (sensitiveTool(raw.tool)) return;
        const result = object(raw.result), error = object(raw.error);
        const content = mediaOutput(result?.content, ['text'], this.allowImages);
        message = tool(text(raw.tool, 256) ?? 'mcpToolCall', Array.isArray(content)
          ? [...content, ...(typeof error?.message === 'string' ? [{ type: 'text', text: text(error.message) }] : [])]
          : join([content, text(error?.message) ?? '']), { server: text(raw.server, 256) ?? '' });
        if (error) message.isError = true;
        break;
      }
      case 'dynamicToolCall':
        if (sensitiveTool(raw.tool)) return;
        message = tool(text(raw.tool, 256) ?? 'dynamicToolCall', mediaOutput(raw.contentItems, ['inputText'], this.allowImages)); break;
      case 'functionCallOutput':
        if (sensitiveTool(raw.name)) return;
        message = tool(text(raw.name, 256) ?? 'functionCallOutput', typeof raw.output === 'string' ? text(raw.output) ?? '' : mediaOutput(raw.output, ['input_text'], this.allowImages)); break;
      case 'collabAgentToolCall':
        message = tool(text(raw.tool, 256) ?? 'collabAgentToolCall', '', { threadIds: array(raw.receiverThreadIds).flatMap(value => id(value) ? [value] : []) }); break;
      case 'subAgentActivity':
        message = tool('subAgentActivity', text(raw.agentPath, 4096) ?? '', { kind: text(raw.kind, 128) ?? '' }); break;
      case 'contextCompaction':
        message = { role: 'compactionSummary', content: '', summary: '' }; break;
      case 'webSearch':
        message = tool('webSearch', text(raw.query) ?? ''); break;
      case 'imageView':
        message = tool('imageView', [{ type: 'image' }], { path: text(raw.path, 4096) ?? '' }); break;
      case 'sleep':
        message = tool('sleep', '', { durationMs: number(raw.durationMs) }); break;
      case 'imageGeneration':
        message = tool('imageGeneration', complete && !raw.failure && (!status || status === 'completed') ? [{ type: 'image' }]
          : text(object(raw.failure)?.message) ?? '', { savedPath: text(raw.savedPath, 4096) ?? '' }); break;
      case 'enteredReviewMode': case 'exitedReviewMode':
        message = tool(raw.type, text(raw.review) ?? ''); break;
      default: return;
    }
    const timestamp = number(raw.startedAtMs);
    if (timestamp !== undefined) message.timestamp = timestamp;
    return { entry: { id: itemId, complete, message }, summaries };
  }

  private confirmChild(threadId: string, agent: NativeSubagent, group: number | undefined): void {
    const early = this.agents.has(threadId) ? undefined : this.childTurns.get(threadId);
    if (early && early.status !== 'active') this.childTurns.delete(threadId);
    if (early && (agent.status === 'accepted' || agent.status === 'active')) {
      agent.status = early.status;
      if (early.status !== 'active') agent.activity = undefined;
    }
    this.agents.set(threadId, group === undefined ? agent : timedSubagent(agent, group, Date.now()));
  }

  private observeAgents(raw: Record<string, unknown>, historical: boolean, publish: boolean, turnId?: string): void {
    if (raw.type !== 'collabAgentToolCall' && raw.type !== 'subAgentActivity') return;
    const group = historical ? undefined : subagentGroup(this.agents.values());
    if (raw.type === 'collabAgentToolCall') {
      const states = object(raw.agentsStates);
      for (const child of array(raw.receiverThreadIds)) {
        const childId = id(child);
        if (!childId || childId === raw.senderThreadId) continue;
        if (!historical && turnId && turnId === this.activeTurn && raw.tool === 'spawnAgent' && raw.status === 'completed' && id(raw.senderThreadId)) {
          this.liveChildren.set(childId, String(raw.senderThreadId));
        }
        const old = this.agents.get(childId);
        const state = states && Object.hasOwn(states, childId) ? object(states[childId]) : undefined;
        const observed = agentStatus(state?.status, historical);
        const terminal = old && ['completed', 'failed', 'stopped'].includes(old.status);
        const restarting = ['resumeAgent', 'sendInput', 'followupTask'].includes(String(raw.tool)) && old?.toolCallId !== raw.id;
        // A delayed spawn/wait snapshot cannot undo a child's separately observed completion.
        const status = terminal && !restarting && (observed === 'accepted' || observed === 'active') ? old.status
          : observed ?? (restarting ? historical ? 'unknown' : 'accepted' : old?.status) ?? (historical ? 'unknown' : 'accepted');
        const activity = terminal && !restarting && (observed === 'accepted' || observed === 'active') ? undefined : text(state?.message);
        this.confirmChild(childId, {
          ...old, ...(restarting ? { result: undefined, error: undefined, activity: undefined } : {}), id: `codex-child:${childId}`, agentId: childId, toolCallId: id(raw.id), status,
          prompt: text(raw.prompt, 4096) ?? old?.prompt, model: text(raw.model, 256) ?? old?.model,
          ...(activity !== undefined ? status === 'completed' ? { result: activity } : status === 'failed' ? { error: activity } : { activity } : {}),
        }, group);
      }
    } else {
      const childId = id(raw.agentThreadId);
      if (!childId) return;
      const old = this.agents.get(childId);
      // Completing the same start item can arrive after the child's own turn ended.
      const repeatedStart = old && this.items.has(String(raw.id));
      const status = raw.kind === 'completed' ? 'completed' : raw.kind === 'interrupted' ? 'stopped'
        : raw.kind === 'started' && !repeatedStart ? historical ? 'unknown' : 'active' : old?.status ?? 'unknown';
      this.confirmChild(childId, {
        ...old, id: `codex-child:${childId}`, agentId: childId, status,
        name: text(raw.agentPath, 1024) ?? old?.name, model: text(raw.model, 256) ?? old?.model,
      }, group);
    }
    while (this.agents.size > MAX_AGENTS) {
      const oldest = this.agents.keys().next().value!;
      this.agents.delete(oldest); this.liveChildren.delete(oldest);
    }
    if (publish) this.emit({ type: 'state', patch: { subagents: [...this.agents.values()] } });
  }

  private synthetic(itemId: string, turnId: string, type: string, message: NativeMessage, complete: boolean): void {
    this.put(itemId, { type, turnId, entry: { id: itemId, message, complete } });
  }

  private entries(): NativeEntry[] { return [...this.items.values()].map(item => item.entry); }

  private put(itemId: string, item: Item, publish = true): void {
    const size = Buffer.byteLength(JSON.stringify(item.entry));
    this.bytes += size - (this.sizes.get(itemId) ?? 0);
    this.sizes.set(itemId, size);
    this.items.set(itemId, item);
    const removed: string[] = [];
    while (this.items.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.items.keys().next().value!;
      this.bytes -= this.sizes.get(oldest) ?? 0;
      this.sizes.delete(oldest);
      this.items.delete(oldest); this.rawChanges.delete(oldest); removed.push(oldest);
      this.evictedItems.add(oldest);
      while (this.evictedItems.size > MAX_ENTRIES * 4) this.evictedItems.delete(this.evictedItems.values().next().value!);
    }
    if (publish) this.emit({ type: 'entry', entry: item.entry, ...(removed.length ? { removed } : {}) });
  }

  /** Display hints mirror whole-turn boundaries; actions still reload authoritative history. */
  private trackBranch(turnId: string, raw: Record<string, unknown>): void {
    let boundary = this.branchTurns.get(turnId);
    if (!boundary) {
      boundary = { seen: new Set() }; this.branchTurns.set(turnId, boundary);
      while (this.branchTurns.size > MAX_ENTRIES) this.branchTurns.delete(this.branchTurns.keys().next().value!);
    }
    const itemId = String(raw.id);
    if (!boundary.seen.has(itemId)) {
      if (boundary.seen.size >= this.maxEntries) { boundary.prompt = undefined; boundary.reply = undefined; return; }
      boundary.seen.add(itemId); boundary.last = itemId; boundary.reply = undefined;
      if (raw.type === 'userMessage' && !boundary.firstUser) boundary.firstUser = itemId;
    }
    if (boundary.firstUser === itemId && raw.type === 'userMessage') {
      try { codexPromptDraft(raw); boundary.prompt = itemId; } catch { boundary.prompt = undefined; }
    }
    if (boundary.last === itemId) boundary.reply = codexFinalReply(raw) ? itemId : undefined;
  }
  private markBranch(turnId: string, status: unknown, publish = true): void {
    const boundary = this.branchTurns.get(turnId);
    this.branchTurns.delete(turnId);
    if (!boundary || !['completed', 'interrupted', 'failed'].includes(String(status))) return;
    for (const [itemId, branch] of [[boundary.prompt, 'prompt'], [status === 'completed' ? boundary.reply : undefined, 'reply']] as const) {
      if (!itemId) continue;
      const item = this.items.get(itemId);
      if (!item || item.turnId !== turnId || !item.entry.complete || item.entry.message.truncated) continue;
      item.entry = { ...item.entry, branch };
      this.put(itemId, item, publish);
    }
  }

  private closeTurn(turnId: string): void {
    this.closedTurns.add(turnId);
    while (this.closedTurns.size > MAX_ENTRIES) this.closedTurns.delete(this.closedTurns.values().next().value!);
  }

  private rateLimits(params: Record<string, unknown>): void {
    const byId = object(params.rateLimitsByLimitId);
    const snapshots: [string | undefined, unknown][] = [[undefined, params.rateLimits], ...Object.entries(byId ?? {}).slice(0, MAX_LIMITS)];
    for (const [fallback, value] of snapshots) {
      const snapshot = object(value);
      if (!snapshot) continue;
      const key = id(snapshot.limitId) ?? id(fallback) ?? 'codex';
      const old = this.limits.get(key);
      const name = text(snapshot.limitName, 256) ?? old?.name ?? key;
      const next: Bucket = { ...old, name };
      for (const kind of ['primary', 'secondary'] as const) {
        const window = object(snapshot[kind]), usedPercent = number(window?.usedPercent);
        if (usedPercent === undefined) continue;
        const windowMinutes = number(window?.windowDurationMins), resetsAt = number(window?.resetsAt);
        next[kind] = { ...old?.[kind], name, usedPercent, ...(windowMinutes !== undefined ? { windowMinutes } : {}), ...(resetsAt !== undefined ? { resetsAt } : {}) };
      }
      this.limits.set(key, next);
    }
    while (this.limits.size > MAX_LIMITS) this.limits.delete(this.limits.keys().next().value!);
    this.emit({ type: 'state', patch: { limits: [...this.limits.values()].flatMap(bucket => [bucket.primary, bucket.secondary].filter((value): value is Limit => value !== undefined).map(value => ({ ...value, name: bucket.name }))) } });
  }
}
