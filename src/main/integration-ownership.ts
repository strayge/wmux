/** Ownership receipts protect explicit integration actions from overwriting edits. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { loadSettings, saveSetting } from './settings-store';
import type { IntegrationEntry } from '../shared/agent-integrations';
import { isWmuxHookCommand } from './claude-context';
import { readIntegrationFile, writeIntegrationFile } from './integration-file';
import { integrationT } from './agent-integration-i18n';

export interface IntegrationArtifact {
  path: string;
  logicalPath?: string;
  owner?: string;
  kind?: 'block' | 'hooks';
  expected?: string;
  root?: string;
  legacy?: (payload: string) => boolean;
  legacyOnly?: boolean;
}
const KEY = 'integrationOwnership';
// A redirected folder keeps its logical receipt slot, but a copy at a new destination isn't ours.
const receiptKey = (artifact: IntegrationArtifact) => `${artifact.owner ?? 'wsl'}:${artifact.logicalPath ?? artifact.path}`;
const receiptDigest = (artifact: IntegrationArtifact, payload: string) =>
  digest(artifact.logicalPath ? JSON.stringify([artifact.path, payload]) : payload);
function canonical(value: any): string {
  const sort = (item: any): any => {
    if (Array.isArray(item)) return item.map(sort);
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])]));
  };
  return JSON.stringify(sort(value));
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function receiptMap(): Record<string, string> {
  const raw = loadSettings()[KEY];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, string> : {};
}
function validateIntegrationPath(artifact: IntegrationArtifact): void {
  if (!path.isAbsolute(artifact.path)) throw new Error('Agent configuration directory must be absolute.');
  let cursor = artifact.path;
  while (true) {
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing symlink integration path: ${cursor}`);
    if (cursor === (artifact.root ?? path.dirname(artifact.path))) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}
function readArtifact(artifact: IntegrationArtifact): string | null {
  validateIntegrationPath(artifact);
  return readIntegrationFile(artifact.path);
}

export function artifactPayload(artifact: IntegrationArtifact, raw = readArtifact(artifact)): string | null {
  if (raw === null) return null;
  if (artifact.kind === 'block') {
    const blocks = raw.match(/<!-- wmux:start[^\n]*-->[\s\S]*?<!-- wmux:end -->/g);
    if (!blocks) {
      if (raw.includes('wmux:start') || raw.includes('wmux:end')) throw new Error(`Incomplete wmux markers in ${artifact.path}`);
      if (/^#\s+[ws]mux\s*$/m.test(raw)) throw new Error(`Unmarked wmux instructions require manual review: ${artifact.path}`);
      return null;
    }
    if (blocks.length !== 1 || raw.split('wmux:start').length !== 2 || raw.split('wmux:end').length !== 2) {
      throw new Error(`Ambiguous wmux blocks in ${artifact.path}; review manually`);
    }
    return blocks[0];
  }
  if (artifact.kind === 'hooks') {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Invalid settings object in ${artifact.path}`);
    if (parsed.hooks !== undefined && (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks))) throw new Error(`Invalid hooks in ${artifact.path}`);
    const owned: Record<string, unknown[]> = {};
    for (const [event, groups] of Object.entries(parsed.hooks ?? {})) {
      if (!Array.isArray(groups)) throw new Error(`Invalid ${event} hooks in ${artifact.path}`);
      const matches = groups.filter(group => Array.isArray(group?.hooks) && group.hooks.some((handler: any) =>
        handler?.type === 'command' && isWmuxHookCommand(handler.command)));
      if (matches.length) owned[event] = matches;
    }
    return Object.keys(owned).length ? canonical(owned) : null;
  }
  return raw;
}
function expectedPayload(artifact: IntegrationArtifact): string | undefined {
  if (artifact.expected === undefined) return undefined;
  if (artifact.kind === 'block') return artifact.expected.trim();
  if (artifact.kind === 'hooks') return canonical(JSON.parse(artifact.expected).hooks);
  return artifact.expected;
}
/** An immutable snapshot binds single-file consent to the content being transformed. */
export function inspectArtifacts(artifacts: IntegrationArtifact[], snapshot?: string | null): IntegrationEntry {
  const paths: string[] = [];
  const revision = createHash('sha256');
  const receipts = receiptMap();
  let state: IntegrationEntry['state'] = 'absent';
  try {
    if (snapshot !== undefined && artifacts.length !== 1) throw new Error('An integration snapshot requires exactly one artifact');
    for (const artifact of artifacts) {
      validateIntegrationPath(artifact);
      const raw = snapshot === undefined ? readIntegrationFile(artifact.path) : snapshot;
      revision.update(JSON.stringify([artifact.path, raw]));
      const payload = artifactPayload(artifact, raw);
      if (!artifact.legacyOnly || payload !== null) paths.push(artifact.path);
      if (payload === null) continue;
      const conflict = (reason: 'otherOwner' | 'edited' | 'unverified' | 'notOwned'): IntegrationEntry => ({
        paths, state: 'conflict', detail: integrationT()(`settings.agents.detail.${reason}`).replace('{file}', () => artifact.path),
      });
      const receipt = receipts[receiptKey(artifact)];
      if (!receipt && Object.keys(receipts).some(key => key.endsWith(`:${artifact.path}`) && receipts[key] === digest(payload))) {
        return conflict('otherOwner');
      }
      if (receipt) {
        if (receipt !== receiptDigest(artifact, payload)) return conflict('edited');
        if (state === 'absent') state = 'installed';
      } else {
        const expected = expectedPayload(artifact);
        if ((expected !== undefined && payload === expected) || artifact.legacy?.(payload)) state = 'legacy';
        else return conflict(/wmux[: -]|wmux-hook|wmux-qwen-hook/.test(payload) ? 'unverified' : 'notOwned');
      }
    }
    return { paths, state, revision: revision.digest('hex') };
  } catch (error: any) { return { paths, state: 'conflict', detail: error.message }; }
}
export function assertArtifactsSafe(artifacts: IntegrationArtifact[]): void {
  const entry = inspectArtifacts(artifacts);
  if (entry.state === 'conflict') throw new Error(entry.detail);
}
export function verifyArtifactsInstalled(artifacts: IntegrationArtifact[]): void {
  for (const artifact of artifacts) {
    const payload = artifactPayload(artifact);
    const expected = expectedPayload(artifact);
    if (payload === null || (expected !== undefined && payload !== expected)) {
      throw new Error(`Could not verify installed integration content: ${artifact.path}`);
    }
  }
}
function updateReceipt(receipts: Record<string, string>, artifact: IntegrationArtifact, payload: string | null): void {
  if (payload === null) delete receipts[receiptKey(artifact)];
  else receipts[receiptKey(artifact)] = receiptDigest(artifact, payload);
}
function saveReceipts(receipts: Record<string, string>): void {
  if (!saveSetting(KEY, receipts)) throw new Error('Integration changed, but wmux could not save its ownership receipt');
}
/** Never grant ownership to contents that arrived after a verified write. */
export function rememberArtifact(artifact: IntegrationArtifact, verified: string | null): void {
  const receipts = receiptMap();
  updateReceipt(receipts, artifact, artifactPayload(artifact, verified));
  saveReceipts(receipts);
}
export function rememberArtifacts(artifacts: IntegrationArtifact[]): void {
  const receipts = receiptMap();
  for (const artifact of artifacts) updateReceipt(receipts, artifact, artifactPayload(artifact));
  saveReceipts(receipts);
}
export function removeArtifacts(artifacts: IntegrationArtifact[]): void {
  assertArtifactsSafe(artifacts);
  for (const artifact of artifacts) {
    const raw = readArtifact(artifact);
    if (raw === null) continue;
    const payload = artifactPayload(artifact, raw);
    if (payload === null) continue;
    if (artifact.kind === 'block') {
      const next = raw.endsWith(`\n\n${payload}`) ? raw.slice(0, -payload.length - 1) : raw.replace(payload, '');
      if (next.trim()) writeIntegrationFile(artifact.path, next);
      else fs.unlinkSync(artifact.path);
    } else if (artifact.kind === 'hooks') {
      const parsed = JSON.parse(raw);
      const owned = JSON.parse(payload);
      for (const [event, groups] of Object.entries(owned)) {
        parsed.hooks[event] = parsed.hooks[event].filter((group: unknown) => !(groups as unknown[]).some(ours => canonical(ours) === canonical(group)));
        if (!parsed.hooks[event].length) delete parsed.hooks[event];
      }
      if (!Object.keys(parsed.hooks).length) delete parsed.hooks;
      writeIntegrationFile(artifact.path, JSON.stringify(parsed, null, 2) + '\n');
    } else fs.unlinkSync(artifact.path);
  }
  rememberArtifacts(artifacts);
}
