import type { NativeAgent, NativeEntry } from '../../../shared/native-agent';

export const answersHeader = /^WMUX answers [\w-]+\n/;
const maxInputs = 400;
const maxCharacters = 1_000_000;

/** Never shift a browsing snapshot or turn a partial prompt into resubmittable text. */
export function appendInput(provider: NativeAgent, items: string[], text: string): string[] {
  if (text.length > maxCharacters || !text.trim() || provider === 'pi' && answersHeader.test(text)) return items;
  let remaining = maxCharacters - text.length;
  let start = items.length;
  while (start > 0 && items.length - start < maxInputs - 1 && items[start - 1].length <= remaining) {
    remaining -= items[--start].length;
  }
  return [...items.slice(start), text];
}

/** Only restored Pi messages can carry expanded skill instructions instead of the typed command. */
export function resumedInputs(provider: NativeAgent, entries: NativeEntry[]): string[] {
  let items: string[] = [];
  for (const { message } of entries) {
    if (message.role !== 'user' || message.display === false || message.truncated) continue;
    const { content } = message;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.flatMap(block =>
      block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '';
    const skill = provider === 'pi' && /^<skill name="([\w.:-]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]*))?$/.exec(text);
    items = appendInput(provider, items, skill ? `/skill:${skill[1]}${skill[2] ? ' ' + skill[2] : ''}` : text);
  }
  return items;
}
