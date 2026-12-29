import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { NativeAgent, NativeContext, NativeFileLinkAction, NativeFileLinkResult, NativeTarget } from '../../../shared/native-agent';
import { useT } from '../../i18n';
import { openInNewBrowserTab, openInWmuxBrowser } from '../../utils/open-in-browser';
import { isHttpUrl } from '../../utils/open-link';
import { codeErrorKey } from '../Explorer/explorer-errors';
import { ImageDialog } from './NativeImage';
import NativePreviewDialog from './NativePreviewDialog';
import NativePopup from './NativePopup';
import { renderNativeMarkdown } from './native-markdown';

type Link = { owner: HTMLElement; address: string; path?: string };
type Preview = { title: string; result: Exclude<NativeFileLinkResult, { kind: 'revealed' }> };

export function NativeTargetPath({ target, resolving, live }: { target?: NativeTarget; resolving: string; live: boolean }) {
  const t = useT();
  if (!target) return <span className="native-agent__target"><span>{resolving}</span></span>;
  const host = target.host === 'wsl' ? `WSL ${target.distro}${target.user ? ` · ${target.user}` : ''}` : target.host === 'darwin' ? 'macOS' : 'Windows';
  return <span className="native-agent__target">
    <span>{host} · </span>
    <button type="button" title={target.cwd} aria-disabled={!live || undefined}
      aria-label={live ? `${t('shortcutAction.openFolder')}: ${target.cwd}` : target.cwd}>{target.cwd}</button>
  </span>;
}

function linkAt(target: EventTarget): Link | undefined {
  const folder = (target as Element).closest<HTMLButtonElement>('.native-agent__controls .native-agent__target > button');
  if (folder) return { owner: folder, address: folder.title, path: '' };
  const owner = (target as Element).closest<HTMLAnchorElement>('.native-agent__markdown a');
  if (!owner) return;
  const href = owner.getAttribute('href');
  if (isHttpUrl(href)) return { owner, address: href };
  if (owner.dataset.nativePath) return { owner, address: owner.title, path: owner.dataset.nativePath };
}

function FilePreview({ preview: { title, result }, close }: { preview: Preview; close: () => void }) {
  const t = useT();
  const html = useMemo(() => result.kind === 'markdown' && result.content.length <= 128_000 ? renderNativeMarkdown(result.content) : undefined, [result]);
  if (result.kind === 'image') return <ImageDialog src={result.src} label={title} close={close} />;
  return <NativePreviewDialog kind="file" label={title} close={close}>
    <div>{result.kind === 'error' ? <p role="alert">{t(codeErrorKey(result.code))}</p>
      : html !== undefined ? <div className="native-agent__markdown" dangerouslySetInnerHTML={{ __html: html }} /> : <pre>{result.content}</pre>}</div>
  </NativePreviewDialog>;
}

/** A selected link is part of the text being copied or quoted, not a navigation target. */
export function useNativeLinks(id: string, provider: NativeAgent, context: NativeContext | undefined, visible: boolean, focused = true) {
  const t = useT();
  const [menu, setMenu] = useState<Link & { x: number; y: number }>();
  const [preview, setPreview] = useState<Preview>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const request = useRef(0);
  useLayoutEffect(() => {
    setMenu(undefined);
    setPreview(undefined);
    return () => { request.current++; };
  }, [id, provider, context?.generation, context?.conversation, visible]);

  // Split panes stay visible when focus moves. A late modal would interrupt typing in the new pane.
  useLayoutEffect(() => { if (!focused) request.current++; }, [focused]);

  const file = async (link: Link, action: NativeFileLinkAction) => {
    if (!context || !visible || link.path === undefined) return;
    const current = ++request.current;
    let result: NativeFileLinkResult;
    try { result = await window.wmux.explorer.nativeFileLink(id, provider, context, link.path, action); }
    catch { result = { kind: 'error', code: 'read_failed' }; }
    if (request.current === current && result.kind !== 'revealed') setPreview({ title: link.address, result });
  };
  const activate = (e: MouseEvent | KeyboardEvent, link: Link) => {
    e.preventDefault();
    if ('repeat' in e && e.repeat) return;
    if (link.path === '' && (e.detail > 1 || link.owner.getAttribute('aria-disabled') === 'true')) return;
    if (link.path !== undefined) void file(link, link.path === '' ? 'open-root' : 'open');
    else {
      setPreview(undefined);
      openInWmuxBrowser(link.address, { invert: e.ctrlKey || e.metaKey });
    }
  };
  const popup = (e: MouseEvent | KeyboardEvent, link: Link) => {
    const selection = window.getSelection();
    if (link.owner.closest('.native-agent__entry') && selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(link.owner)) return;
    e.preventDefault(); e.stopPropagation();
    const rect = link.owner.getBoundingClientRect();
    setMenu({ ...link, x: 'clientX' in e ? e.clientX : rect.left, y: 'clientY' in e ? e.clientY : rect.bottom });
  };
  const handlers = {
    onClick(e: MouseEvent) {
      const link = linkAt(e.target);
      if (link) activate(e, link);
    },
    onContextMenuCapture(e: MouseEvent) {
      if ((e.target as Element).closest('dialog')) return;
      const link = linkAt(e.target);
      if (link) popup(e, link);
    },
    onKeyDownCapture(e: KeyboardEvent) {
      if (e.key !== 'Enter' && e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
      const link = linkAt(e.target);
      if (!link) return;
      if (e.key === 'Enter') activate(e, link);
      else if (!link.owner.closest('dialog')) popup(e, link);
    },
  };
  const overlays = <>
    {menu && <NativePopup anchor={menu} close={closeMenu} label={menu.address}>
      <div className="native-agent__link-target" dir="ltr">{menu.address}</div>
      {menu.path === '' ? null : menu.path ? <>
        <button role="menuitem" onClick={() => { closeMenu(); void file(menu, 'open'); }}>{t('pi.subagents.open')}</button>
        <button role="menuitem" onClick={() => { closeMenu(); void file(menu, 'reveal'); }}>{t('explorer.reveal')}</button>
      </> : <>
        <button role="menuitem" onClick={() => { closeMenu(); openInNewBrowserTab(menu.address); }}>{t('browser.menu.openLinkInNewTab')}</button>
        <button role="menuitem" onClick={() => { closeMenu(); window.wmux.system.openExternal(menu.address); }}>{t('browser.menu.openLinkExternal')}</button>
      </>}
      <button role="menuitem" onClick={() => { closeMenu(); void navigator.clipboard.writeText(menu.address).catch(() => {}); menu.owner.focus({ preventScroll: true }); }}>{t(menu.path === '' ? 'explorer.copyPath' : menu.path ? 'markdown.copyPath' : 'browser.menu.copyLink')}</button>
    </NativePopup>}
    {preview && <FilePreview key={preview.title} preview={preview} close={() => setPreview(undefined)} />}
  </>;
  return { handlers, overlays };
}
