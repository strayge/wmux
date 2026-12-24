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
import { renderMarkdown, sanitizeMarkdownHtml, taskListExtension } from '../Markdown/markdown-utils';
import { isHttpUrl } from '../../utils/open-link';

for (const [name, grammar] of Object.entries({ typescript, javascript, json, bash, python, powershell, css, xml, sql })) {
  hljs.registerLanguage(name, grammar);
}
const md = new Marked({ gfm: true, breaks: true });
md.use(taskListExtension, { renderer: {
  code({ text, lang }) {
    const language = lang?.trim().split(/\s+/)[0].toLowerCase();
    if (!language || text.length > 32_000 || !hljs.getLanguage(language)) return false;
    try {
      return `<pre><code>${hljs.highlight(text, { language, ignoreIllegals: true }).value}\n</code></pre>\n`;
    } catch {
      return false;
    }
  },
} });

/** Highlight only bounded, completed prose, then apply the same security boundary to every path. */
export function renderPiMarkdown(text: string, highlight = true): string {
  const template = document.createElement('template');
  template.innerHTML = highlight && text.length <= 128_000
    ? sanitizeMarkdownHtml(md.parse(text) as string) : renderMarkdown(text);
  // RPC images have a separate restricted path. Never fetch Markdown/local images.
  template.content.querySelectorAll('img,svg,video,audio,source,iframe,object').forEach(el => el.remove());
  template.content.querySelectorAll('*').forEach(el => {
    for (const attr of ['src', 'srcset', 'poster', 'background', 'ping']) el.removeAttribute(attr);
  });
  template.content.querySelectorAll('a').forEach(el => {
    const href = el.getAttribute('href');
    if (isHttpUrl(href)) el.setAttribute('title', href!);
    else { el.removeAttribute('href'); el.removeAttribute('title'); }
    el.removeAttribute('ping');
    el.removeAttribute('target');
  });
  template.content.querySelectorAll('table').forEach(table => {
    const wrapper = document.createElement('div');
    wrapper.className = 'pi-native__table-scroll';
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', 'Markdown table');
    table.replaceWith(wrapper);
    wrapper.append(table);
  });
  template.content.querySelectorAll('pre').forEach(pre => { pre.tabIndex = 0; });
  return template.innerHTML;
}
