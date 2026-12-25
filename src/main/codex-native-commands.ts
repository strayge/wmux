/** Codex 0.166.0 native commands use RPCs/structured skills, never slash text as model input. */
import { posix, win32 } from 'node:path';
import type { NativeCommand, NativeTarget } from '../shared/native-agent';
import type { CodexCall } from './codex-native-threads';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
export const codexCompact: NativeCommand = { name: 'compact', description: 'Compact this conversation', source: 'Codex' };
export interface CodexSkill { name: string; path: string; description: string }

/** Only enabled, unambiguous skills advertised for the pinned folder may supply a path. */
export async function listCodexSkills(call: CodexCall, target: NativeTarget): Promise<Map<string, CodexSkill>> {
  const response = await call('skills/list', { cwds: [target.cwd], forceReload: true });
  if (!Array.isArray(response.data) || response.data.length > 100) throw new Error('Invalid Codex skills response');
  const path = target.host === 'windows' ? win32 : posix;
  const normalize = (value: string) => target.host === 'windows' ? path.normalize(value).toLowerCase() : path.normalize(value);
  const skills = new Map<string, CodexSkill>(), ambiguous = new Set<string>();
  for (const raw of response.data) {
    const group = object(raw);
    if (typeof group.cwd !== 'string' || normalize(group.cwd) !== normalize(target.cwd)) continue;
    if (!Array.isArray(group.skills) || group.skills.length > 10000) throw new Error('Invalid Codex skills response');
    for (const rawSkill of group.skills) {
      const skill = object(rawSkill);
      if (skill.enabled !== true || typeof skill.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(skill.name)
        || typeof skill.path !== 'string' || !path.isAbsolute(skill.path) || /[\0\r\n]/.test(skill.path) || skill.path.length > 32768
        || typeof skill.description !== 'string') continue;
      if (skills.has(skill.name) || ambiguous.has(skill.name)) { skills.delete(skill.name); ambiguous.add(skill.name); continue; }
      skills.set(skill.name, { name: skill.name, path: skill.path, description: skill.description.slice(0, 4096) });
    }
  }
  return skills;
}
