// Validated against Codex app-server 0.180.0's generated TypeScript protocol.
// This module translates one request only. The host owns correlation, current
// thread/turn validation, cancellation, single-use replies and stale checks.
import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { CodexAnswer, CodexQuestion, CodexRequest } from '../shared/codex-native-state';

type RecordValue = Record<string, unknown>;
type PendingRequest = { request: CodexRequest; answer: (value: CodexAnswer) => unknown };
const commonKeys = ['threadId', 'turnId', 'itemId', 'startedAtMs'];
const object = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const nullableText = (value: unknown) => value === undefined || value === null || typeof value === 'string';
const keys = (value: RecordValue, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
const optional = (value: unknown, valid: (value: unknown) => boolean) => value === undefined || value === null || valid(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const timestamp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function invalidAnswer(): never {
  throw new Error('Invalid Codex request answer');
}

function decision(value: unknown): 'allow' | 'decline' {
  if (!object(value) || !keys(value, ['decision']) || (value.decision !== 'allow' && value.decision !== 'decline')) invalidAnswer();
  return value.decision;
}

function approval(params: RecordValue, kind: 'command' | 'file' | 'permissions' | 'mcp', detail: string, canAllow: boolean,
  reply: (allow: boolean) => unknown, summary?: string): PendingRequest {
  return {
    request: { token: randomUUID(), threadId: params.threadId as string, turnId: params.turnId as string,
      kind, detail, summary, canAllow, ...(typeof params.reason === 'string' ? { reason: params.reason } : {}) },
    answer(value) {
      const allow = decision(value) === 'allow';
      if (allow && !canAllow) invalidAnswer();
      return reply(allow);
    },
  };
}

function commandAction(value: unknown): boolean {
  if (!object(value) || !text(value.command)) return false;
  switch (value.type) {
    case 'read': return keys(value, ['type', 'command', 'name', 'path']) && text(value.name) && text(value.path);
    case 'listFiles': return keys(value, ['type', 'command', 'path']) && (value.path === null || text(value.path));
    case 'search': return keys(value, ['type', 'command', 'query', 'path'])
      && (value.query === null || typeof value.query === 'string') && (value.path === null || text(value.path));
    case 'unknown': return keys(value, ['type', 'command']);
    default: return false;
  }
}

function commandRequest(params: RecordValue): PendingRequest | undefined {
  if (!keys(params, [...commonKeys, 'kind', 'approvalId', 'environmentId', 'reason', 'networkApprovalContext', 'command', 'cwd',
    'commandActions', 'proposedExecpolicyAmendment', 'proposedNetworkPolicyAmendments', 'availableDecisions'])
    || !optional(params.availableDecisions, Array.isArray)
    || !(params.kind === undefined || ['command', 'humanCommand', 'writeStdin'].includes(params.kind as string))
    || !(params.environmentId === null || text(params.environmentId)) || !nullableText(params.approvalId)
    || !nullableText(params.command) || !nullableText(params.cwd)
    || !optional(params.commandActions, value => Array.isArray(value) && value.every(commandAction))
    || !optional(params.proposedExecpolicyAmendment, strings)
    || !optional(params.networkApprovalContext, value => object(value) && keys(value, ['host', 'protocol']) && text(value.host)
      && ['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(value.protocol as string))
    || !optional(params.proposedNetworkPolicyAmendments, value => Array.isArray(value) && value.every(amendment => object(amendment)
      && keys(amendment, ['host', 'action']) && text(amendment.host) && ['allow', 'deny'].includes(amendment.action as string)))) return;
  // Parsed actions are only best-effort hints; they never replace the command.
  // Experimental builds can offer amendments but no one-time grant. Never substitute one for the other.
  const choices = params.availableDecisions;
  const canAllow = text(params.command) && text(params.cwd) && params.kind !== 'writeStdin'
    && (choices == null || Array.isArray(choices) && choices.includes('accept'));
  const summary = canAllow ? [params.environmentId, params.cwd, params.command,
    params.networkApprovalContext && JSON.stringify(params.networkApprovalContext)].filter(Boolean).join('\n') : undefined;
  return approval(params, 'command', JSON.stringify(params, null, 2), canAllow, allow => ({ decision: allow ? 'accept' : 'decline' }), summary);
}

function fileChange(value: unknown): boolean {
  if (!object(value) || !keys(value, ['path', 'kind', 'diff']) || !text(value.path) || typeof value.diff !== 'string' || !object(value.kind)) return false;
  if (value.kind.type === 'add' || value.kind.type === 'delete') return keys(value.kind, ['type']);
  return value.kind.type === 'update' && keys(value.kind, ['type', 'move_path'])
    && (value.kind.move_path === null || text(value.kind.move_path));
}

function fileRequest(params: RecordValue, fileChanges: (itemId: string) => unknown): PendingRequest | undefined {
  if (!keys(params, [...commonKeys, 'reason', 'grantRoot']) || !nullableText(params.grantRoot)) return;
  const changes = fileChanges(params.itemId as string);
  // Missing history is a valid decline-only prompt, never permission to approve
  // a patch inferred from transcript text or a different item's changes.
  if (changes !== undefined && changes !== null && (!Array.isArray(changes) || !changes.every(fileChange))) return;
  const canAllow = Array.isArray(changes) && changes.length > 0 && changes.every(change => text(change.diff)) && params.grantRoot == null;
  const detail = JSON.stringify({ ...params, changes: changes ?? null }, null, 2);
  const summary = canAllow ? changes.map(change => `${JSON.stringify(change.path)} · ${JSON.stringify(change.kind)}\n${change.diff}`).join('\n\n') : undefined;
  return approval(params, 'file', detail, canAllow, allow => ({ decision: allow ? 'accept' : 'decline' }), summary);
}

function boundedPath(value: string): boolean {
  if (/\p{Cc}|[*?[\]{}]/u.test(value) || value.split(/[\\/]/).includes('..') || /^[\\/]{2}[.?][\\/]/.test(value)) return false;
  const windows = /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value);
  const path = windows ? win32 : posix.isAbsolute(value) ? posix : undefined;
  return path !== undefined && path.normalize(value) !== path.normalize(path.parse(value).root);
}

function specialPath(value: unknown): boolean {
  if (!object(value)) return false;
  if (['root', 'minimal', 'tmpdir', 'slash_tmp'].includes(value.kind as string)) return keys(value, ['kind']);
  if (value.kind === 'project_roots') return keys(value, ['kind', 'subpath']) && (value.subpath === null || text(value.subpath));
  return value.kind === 'unknown' && keys(value, ['kind', 'path', 'subpath']) && typeof value.path === 'string'
    && (value.subpath === null || text(value.subpath));
}

function filesystem(value: unknown): value is RecordValue {
  if (!object(value) || !keys(value, ['read', 'write', 'entries', 'globScanMaxDepth'])
    || !(value.read === null || strings(value.read)) || !(value.write === null || strings(value.write))
    || (value.globScanMaxDepth !== undefined && !timestamp(value.globScanMaxDepth))) return false;
  return value.entries === undefined || (Array.isArray(value.entries) && value.entries.every(entry => {
    if (!object(entry) || !keys(entry, ['path', 'access']) || !['read', 'write', 'deny'].includes(entry.access as string) || !object(entry.path)) return false;
    switch (entry.path.type) {
      case 'path': return keys(entry.path, ['type', 'path']) && text(entry.path.path);
      case 'glob_pattern': return keys(entry.path, ['type', 'pattern']) && text(entry.path.pattern);
      case 'special': return keys(entry.path, ['type', 'value']) && specialPath(entry.path.value);
      default: return false;
    }
  }));
}

function permissionsRequest(params: RecordValue): PendingRequest | undefined {
  if (!keys(params, [...commonKeys, 'environmentId', 'reason', 'cwd', 'permissions'])
    || !(params.environmentId === null || text(params.environmentId)) || !text(params.cwd) || !object(params.permissions)
    || !keys(params.permissions, ['network', 'fileSystem'])) return;
  const { network, fileSystem } = params.permissions;
  if (!(network === null || (object(network) && keys(network, ['enabled']) && (network.enabled === null || typeof network.enabled === 'boolean')))
    || !(fileSystem === null || filesystem(fileSystem))) return;
  const paths = fileSystem ? [...((fileSystem.read as string[] | null) ?? []), ...((fileSystem.write as string[] | null) ?? [])] : [];
  const entries = fileSystem?.entries as { path: RecordValue; access: string }[] | undefined;
  const hasGrant = paths.length > 0 || !!entries?.some(entry => entry.access !== 'deny');
  const canAllow = hasGrant && !(network && network.enabled === true) && paths.every(boundedPath)
    && (entries === undefined || entries.every(entry => entry.path.type === 'path' && boundedPath(entry.path.path as string)));
  // Capture an independent wire payload: neither mutable UI state nor renderer
  // input can change what was originally requested or add a permission.
  const granted = JSON.stringify({ ...(network && network.enabled !== null ? { network } : {}), ...(fileSystem ? { fileSystem } : {}) });
  const detail = JSON.stringify(params, null, 2);
  return approval(params, 'permissions', detail, canAllow, allow => ({ permissions: allow ? JSON.parse(granted) : {}, scope: 'turn' }));
}

function questionsRequest(params: RecordValue): PendingRequest | undefined {
  if (!keys(params, ['threadId', 'turnId', 'itemId', 'questions', 'isBlocking', 'autoResolutionMs'])
    || typeof params.isBlocking !== 'boolean' || !(params.autoResolutionMs === null || timestamp(params.autoResolutionMs))
    || !Array.isArray(params.questions) || !params.questions.length) return;
  const questions: CodexQuestion[] = [];
  const allowed = new Map<string, { labels: Set<string>; free: boolean }>();
  for (const value of params.questions) {
    if (!object(value) || !keys(value, ['id', 'header', 'question', 'isOther', 'isSecret', 'options'])
      || !text(value.id) || allowed.has(value.id) || !text(value.header) || !text(value.question)
      || typeof value.isOther !== 'boolean' || typeof value.isSecret !== 'boolean'
      || !(value.options === null || Array.isArray(value.options))) return;
    const options: CodexQuestion['options'] = [];
    const labels = new Set<string>();
    for (const option of value.options ?? []) {
      if (!object(option) || !keys(option, ['label', 'description']) || !text(option.label) || typeof option.description !== 'string' || labels.has(option.label)) return;
      labels.add(option.label);
      options.push({ label: option.label, description: option.description });
    }
    const free = value.isOther || value.options === null;
    if (!labels.size && !free) return;
    allowed.set(value.id, { labels, free });
    questions.push({ id: value.id, header: value.header, question: value.question, options, other: free, secret: value.isSecret });
  }
  return {
    request: { token: randomUUID(), threadId: params.threadId as string, turnId: params.turnId as string, kind: 'questions', questions, isBlocking: params.isBlocking },
    answer(value: unknown) {
      if (!object(value) || !keys(value, ['answers']) || !Array.isArray(value.answers) || value.answers.length !== allowed.size) invalidAnswer();
      const seen = new Set<string>();
      const answers: [string, { answers: string[] }][] = [];
      for (const answer of value.answers) {
        if (!object(answer) || !keys(answer, ['id', 'value']) || !text(answer.id) || !text(answer.value) || seen.has(answer.id)) invalidAnswer();
        const original = allowed.get(answer.id);
        if (!original || (!original.free && !original.labels.has(answer.value))) invalidAnswer();
        seen.add(answer.id);
        answers.push([answer.id, { answers: [answer.value] }]);
      }
      return { answers: Object.fromEntries(answers) };
    },
  };
}

/** A server can supply the same metadata as Codex. Show the literal prompt, and never persist a grant. */
function toolApproval(params: RecordValue, matched: boolean): PendingRequest | undefined {
  const meta = params._meta, schema = params.requestedSchema;
  if (!keys(params, ['threadId', 'turnId', 'serverName', 'environmentId', 'mode', 'message', 'requestedSchema', '_meta'])
    || params.mode !== 'form' || !text(params.serverName) || !text(params.message) || !(params.environmentId === null || text(params.environmentId))
    || !object(meta) || !keys(meta, ['codex_approval_kind', 'persist', 'tool_name', 'tool_annotations', 'tool_title', 'tool_description', 'tool_params', 'tool_params_display'])
    || meta.codex_approval_kind !== 'mcp_tool_call' || !text(meta.tool_name) || meta.tool_params !== undefined && !object(meta.tool_params)
    || !object(schema) || !keys(schema, ['type', 'properties', 'required']) || schema.type !== 'object' || !object(schema.properties) || Object.keys(schema.properties).length
    || schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length)) return;
  const detail = JSON.stringify({ server: params.serverName, environment: params.environmentId, tool: meta.tool_name,
    arguments: meta.tool_params ?? null }, null, 2);
  return approval({ ...params, reason: params.message }, 'mcp', detail, matched,
    allow => ({ action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null }));
}

export function codexRequest(method: string, params: Record<string, unknown>, fileChanges: (itemId: string) => unknown, matchedTool = false): PendingRequest | undefined {
  if (!object(params) || !text(params.threadId) || !text(params.turnId)) return;
  if (method === 'mcpServer/elicitation/request') return toolApproval(params, matchedTool);
  if (!text(params.itemId) || !nullableText(params.reason)) return;
  if (method !== 'item/tool/requestUserInput' && !timestamp(params.startedAtMs)) return;
  switch (method) {
    case 'item/commandExecution/requestApproval': return commandRequest(params);
    case 'item/fileChange/requestApproval': return fileRequest(params, fileChanges);
    case 'item/permissions/requestApproval': return permissionsRequest(params);
    case 'item/tool/requestUserInput': return questionsRequest(params);
    default: return;
  }
}
