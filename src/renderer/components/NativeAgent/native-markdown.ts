/** Native conversation Markdown never fetches resources or changes shared pane rendering. */
import { Marked } from 'marked';
import hljs from 'highlight.js/lib/core';
import typescript from 'highlight.js/lib/languages/typescript';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import powershell from 'highlight.js/lib/languages/powershell';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import sql from 'highlight.js/lib/languages/sql';
import { sanitizeMarkdownHtml, taskListExtension } from '../Markdown/markdown-utils';
import { isHttpUrl } from '../../utils/open-link';

for (const [name, grammar] of Object.entries({ typescript, javascript, json, bash, python, powershell, css, xml, sql })) {
  hljs.registerLanguage(name, grammar);
}
const plain = new Marked({ gfm: true, breaks: true });
const md = new Marked({ gfm: true, breaks: true });
for (const parser of [plain, md]) parser.use(taskListExtension, {
  renderer: {
    paragraph({ raw, tokens }) {
      // A single newline belongs to the paragraph; a blank line is a separate space token.
      if (!raw.endsWith('\n')) return false;
      return `<p data-single-break>${this.parser.parseInline(tokens)}</p>\n`;
    },
  },
  walkTokens(token) {
    if (token.type !== 'link') return;
    // Encode drive colons before DOMPurify (which correctly rejects unknown protocols).
    // These destinations become inert relative paths, never navigable file URLs.
    if (!isHttpUrl(token.href)) {
      token.href = token.href.replace(/^file:\/\/\/(?!\/)/i, '/').replace(/^\/?([a-z]):(?=[\\/])/i, '$1%3A')
        .replace(/(:\d+){1,2}(?=[?#]|$)/, '');
    }
  },
});
function highlightCode(text: string, language?: string) {
  if (!language || text.length > 32_000 || !hljs.getLanguage(language)) return;
  try {
    return hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch {
    return;
  }
}

/** File contents are literal, even when they contain Markdown fences or HTML. */
export function highlightNativeSource(text: string, path: string) {
  const extension = /\.([\w-]+)$/.exec(path)?.[1].toLowerCase();
  const html = highlightCode(text, extension);
  return html === undefined ? undefined : sanitizeMarkdownHtml(`<code>${html}</code>`);
}

md.use({ renderer: {
  code({ text, lang }) {
    const html = highlightCode(text, lang?.trim().split(/\s+/)[0].toLowerCase());
    return html === undefined ? false : `<pre><code>${html}\n</code></pre>\n`;
  },
} });

/** Display only. Main independently resolves the relative path under the live agent's root on click. */
function projectLink(href: string, cwd: string) {
  let path: string;
  try { path = decodeURIComponent(href.split(/[?#]/, 1)[0]).replaceAll('\\', '/'); } catch { return; }
  if (!path || path.startsWith('//') || /[\p{Cc}]/u.test(path)) return;
  const windows = /^[a-z]:[\\/]/i.test(cwd);
  const root = cwd.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  if (windows ? path.toLowerCase().startsWith(root.toLowerCase()) : path.startsWith(root)) path = path.slice(root.length);
  if (path.startsWith('/') || path.includes(':')) return;
  const parts = path.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.includes('..')) return;
  const relative = parts.join('/');
  const full = root + relative;
  return { relative, full: windows ? full.replaceAll('/', '\\') : full };
}

/** Highlight only bounded, completed prose, then apply the same security boundary to every path. */
export function renderNativeMarkdown(text: string, highlight = true, cwd?: string): string {
  const template = document.createElement('template');
  const parser = highlight && text.length <= 128_000 ? md : plain;
  template.innerHTML = sanitizeMarkdownHtml(parser.parse(text) as string);
  // RPC images have a separate restricted path. Never fetch Markdown/local images.
  template.content.querySelectorAll('img,svg,video,audio,source,iframe,object').forEach(el => el.remove());
  template.content.querySelectorAll('*').forEach(el => {
    for (const attr of ['src', 'srcset', 'poster', 'background', 'ping']) el.removeAttribute(attr);
  });
  template.content.querySelectorAll('a').forEach(el => {
    const href = el.getAttribute('href');
    el.removeAttribute('data-native-path');
    if (isHttpUrl(href)) el.setAttribute('title', href);
    else {
      el.removeAttribute('href'); el.removeAttribute('title');
      const file = cwd && projectLink(href ?? '', cwd);
      if (file) {
        el.dataset.nativePath = file.relative;
        el.title = file.full;
        el.tabIndex = 0;
        el.setAttribute('role', 'link');
      }
    }
    el.removeAttribute('download');
    el.removeAttribute('ping');
    el.removeAttribute('target');
  });
  template.content.querySelectorAll('ol').forEach(list => {
    // Outside markers need room for the widest number, the period and a space.
    const last = list.start + list.childElementCount - 1;
    list.dataset.markerWidth = String(Math.max(String(list.start).length, String(last).length) + 2);
  });
  template.content.querySelectorAll('table').forEach(table => {
    const wrapper = document.createElement('div');
    wrapper.className = 'native-agent__table-scroll';
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', 'Markdown table');
    table.replaceWith(wrapper);
    wrapper.append(table);
  });
  template.content.querySelectorAll('pre').forEach(pre => { pre.tabIndex = 0; });
  return template.innerHTML;
}
