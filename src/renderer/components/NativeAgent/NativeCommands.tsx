import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { NativeCommand } from '../../../shared/native-agent';
import { useT } from '../../i18n';
import './native-commands.css';

/** Prefer a complete name, then prefixes, word starts and substrings over scattered letters. */
function commandRank(name: string, query: string): number {
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.startsWith('skill:') && name.slice(6).startsWith(query)) return 2;
  const start = name.indexOf(query);
  if (start >= 0) return /[-_.:]/.test(name[start - 1]) ? 3 : 4;
  let next = 0;
  for (const letter of query) {
    const index = name.indexOf(letter, next);
    if (index < 0) return Infinity;
    next = index + 1;
  }
  return 5 + next;
}

/** A catalog belongs to one opening and conversation, never to an outstanding provider request. */
export function useNativeCommands({ draft, enabled, commands, context, insert, local }: {
  draft: string; enabled: boolean; commands?: () => Promise<NativeCommand[]>; context?: string; local?: NativeCommand[];
  insert: (text: string) => void;
}) {
  const t = useT();
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const loader = useRef(commands);
  const [catalog, setCatalog] = useState<{ context?: string; items: NativeCommand[] }>();
  const [dismissed, setDismissed] = useState<{ draft: string; context?: string }>();
  const [selection, setSelection] = useState<{ draft: string; context?: string; index: number }>();
  const open = !!commands && enabled && /^\/\S*$/.test(draft)
    && !(dismissed?.draft === draft && dismissed.context === context);

  // Streaming renders can replace a caller's closure without changing its conversation.
  useLayoutEffect(() => { loader.current = commands; }, [commands]);
  useEffect(() => { setDismissed(undefined); }, [draft, context]);
  useEffect(() => {
    setCatalog(undefined);
    const load = loader.current;
    if (!open || !load) return;
    let stale = false;
    void Promise.resolve().then(load).then(items => {
      if (!stale) setCatalog({ context, items });
    }, () => {
      // Suggestions are optional. A failed catalog must not take ownership of normal input.
      if (!stale) setCatalog(undefined);
    });
    return () => { stale = true; };
  }, [open, context]);

  const query = draft.slice(1).toLowerCase();
  const items = useMemo(() => {
    if (!open) return [];
    const remote = catalog && catalog.context === context ? catalog.items : [];
    const available = [...local ?? [], ...remote.filter(item => !local?.some(command => command.name === item.name))];
    if (!query) return available;
    return available.map(item => ({ item, rank: commandRank(item.name.toLowerCase(), query) }))
      .filter(match => Number.isFinite(match.rank)).sort((a, b) => a.rank - b.rank).map(match => match.item);
  }, [open, catalog, context, query, local]);
  const selected = selection?.draft === draft && selection.context === context
    ? Math.min(selection.index, items.length - 1) : 0;
  const visible = items.length > 0;
  useLayoutEffect(() => {
    if (visible) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [visible, selected]);

  const choose = (index: number) => {
    const command = items[index];
    if (command) insert(`/${command.name} `);
  };
  const select = (index: number) => setSelection({ draft, context, index });
  return {
    aria: {
      'aria-autocomplete': commands ? 'list' as const : undefined,
      'aria-haspopup': commands ? 'listbox' as const : undefined,
      'aria-controls': visible ? id : undefined,
      'aria-activedescendant': visible ? `${id}-${selected}` : undefined,
    },
    onKeyDown(event: KeyboardEvent): boolean {
      // A hand-typed command can submit before its optional catalog arrives.
      if (open && !visible && event.key === 'Enter' && !event.shiftKey && !event.altKey) setDismissed({ draft, context });
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      if (event.key === 'Escape' && open) {
        // Dismissing even a pending menu must not also interrupt the active turn.
        setDismissed({ draft, context });
      } else {
        if (!visible) return false;
        if (event.key === 'ArrowDown') select((selected + 1) % items.length);
        else if (event.key === 'ArrowUp') select((selected - 1 + items.length) % items.length);
        else if (event.key === 'Tab' || event.key === 'Enter') choose(selected);
        else return false;
      }
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    popup: visible && <div ref={list} id={id} role="listbox" aria-label={t('palette.category.commands')}
      className="native-commands">
      {items.map((command, index) => <button key={`${command.name}-${command.source}-${index}`} type="button"
        id={`${id}-${index}`} role="option" aria-selected={index === selected} tabIndex={-1}
        onMouseDown={event => event.preventDefault()} onMouseEnter={() => select(index)} onClick={() => choose(index)}
        title={[`/${command.name}`, command.description, command.source].filter(Boolean).join(' · ')}>
        <strong className="native-commands__name">/{command.name}</strong>
        <span className="native-commands__description">{command.description}</span>
        <span className="native-commands__source">{command.source}</span>
      </button>)}
    </div>,
  };
}
