/** Codex uses independent one-shot action references; inspection stays read-only. */
import type { CodexBridge, CodexSubagent } from '../../../shared/codex-native-state';
import type { NativeContext } from '../../../shared/native-agent';
import { ChildActions } from '../PiNative/PiSubagents';

export function CodexChildActions({ agent, bridge, surface, context }: {
  agent: CodexSubagent; bridge: CodexBridge; surface: string; context: NativeContext;
}) {
  return <ChildActions agent={{ ...agent, token: agent.actionToken }} surface={surface} generation={context.generation} conversation={context.conversation}
    bridge={{ childAction: (id, _context, token, op, message) => op === 'resume' ? Promise.resolve(false) : bridge.childAction(id, context, token, op, message) }} />;
}
