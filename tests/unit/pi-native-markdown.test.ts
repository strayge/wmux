// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import hljs from 'highlight.js/lib/core';
import { renderNativeMarkdown } from '../../src/renderer/components/NativeAgent/native-markdown';
import { renderMarkdown } from '../../src/renderer/components/Markdown/markdown-utils';

function render(text: string, highlight = true) {
  const el = document.createElement('div');
  el.innerHTML = renderNativeMarkdown(text, highlight);
  return el;
}
const fence = (language: string, text: string) => `\`\`\`${language}\n${text}\n\`\`\``;

describe('native Pi Markdown', () => {
  it('renders incomplete streamed Markdown safely without highlighting or fetching resources', () => {
    const highlight = vi.spyOn(hljs, 'highlight');
    try {
      const prose = render('## Streaming\n\n**Readable** [safe](https://example.com) [shell](file:///tmp/script)\n\n<img src="https://tracker.test">', false);
      expect(prose.querySelector('h2')?.textContent).toBe('Streaming');
      expect(prose.querySelector('strong')?.textContent).toBe('Readable');
      expect(prose.querySelectorAll('a[href]')).toHaveLength(1);
      expect(prose.querySelector('img,[src]')).toBeNull();
      const partial = render('```ts\nconst text = "<script>not executable</script>";', false);
      expect(partial.querySelector('code')?.textContent).toContain('<script>not executable</script>');
      expect(partial.querySelector('script')).toBeNull();
      expect(highlight).not.toHaveBeenCalled();
    } finally { highlight.mockRestore(); }
  });
  it.each([true, false])('keeps in-project destinations inert until activated (highlight=%s)', highlight => {
    const el = document.createElement('div');
    const paths = ['C:/repo/src/a.ts:42', 'C:\\repo\\src\\a.ts', '/C:/repo/src/a.ts', 'file:///C:/repo/src/a.ts', './src/a.ts#L42'];
    el.innerHTML = renderNativeMarkdown(paths.map(path => `[file](${path})`).join(' ') + ' [doc](README.md:12:3) [web](https://example.com:9999)', highlight, 'C:\\repo');
    const links = [...el.querySelectorAll<HTMLAnchorElement>('a[data-native-path]')];
    expect(links.map(a => a.dataset.nativePath)).toEqual([...paths.map(() => 'src/a.ts'), 'README.md']);
    expect(links[0].title).toBe('C:\\repo\\src\\a.ts');
    expect(el.querySelectorAll('a[href]')).toHaveLength(1);
    expect(el.querySelector('a[href]')?.getAttribute('href')).toBe('https://example.com:9999');
    el.innerHTML = renderNativeMarkdown('[in](/work/a%20b.md:4) [outside](/workshop/name) [escape](%2e%2e/a) [UNC](//host/path) [remote](file://host/a) [bad](javascript:alert(1)) <a data-native-path="fake">bad</a>', highlight, '/work');
    expect(el.querySelectorAll('a[data-native-path],a[href]')).toHaveLength(1);
    expect(el.querySelector('a')?.title).toBe('/work/a b.md');
  });
  it('uses actual grammar tokens and standard aliases without code headers', () => {
    for (const language of ['typescript', 'ts', 'javascript', 'js']) {
      const el = render(fence(language, 'function greet(name) { return "hello"; } // note'));
      expect(el.querySelector('.hljs-keyword')?.textContent).toBe('function');
      expect(el.querySelector('.hljs-title.function_')?.textContent).toBe('greet');
      expect(el.querySelector('.hljs-string')?.textContent).toBe('"hello"');
      expect(el.querySelector('.hljs-comment')?.textContent).toBe('// note');
      expect(el.querySelector('figcaption,button,header')).toBeNull();
      expect(el.querySelector('pre')?.tabIndex).toBe(0);
    }
    const typed = render(fence('ts', 'class Example {}\nconst count: number = 42;'));
    expect(typed.querySelector('.hljs-title.class_')?.textContent).toBe('Example');
    expect(typed.querySelector('.hljs-number')?.textContent).toBe('42');
  });
  it('classifies JSON and shell tokens rather than guessing from prose', () => {
    const json = render(fence('json', '{"ok": true, "count": 42}'));
    expect(json.querySelector('.hljs-attr')?.textContent).toBe('"ok"');
    expect(json.querySelector('.hljs-literal')?.textContent).toBe('true');
    expect(json.querySelector('.hljs-number')?.textContent).toBe('42');
    for (const language of ['bash', 'sh']) {
      const shell = render(fence(language, 'echo "hello" # note'));
      expect(shell.querySelector('.hljs-built_in')?.textContent).toBe('echo');
      expect(shell.querySelector('.hljs-string')?.textContent).toBe('"hello"');
    }
  });
  it('registers only the bounded initial language set, including grammar aliases', () => {
    for (const [language, code] of [['py', 'return True'], ['ps1', 'Write-Host "hello"'], ['css', 'body { color: red; }'], ['html', '<div>hello</div>'], ['sql', 'SELECT * FROM users']]) {
      expect(render(fence(language, code)).querySelector('[class*="hljs-"]')).not.toBeNull();
    }
    expect(hljs.listLanguages()).toHaveLength(9);
  });
  it('escapes malicious fence contents for known and unknown languages', () => {
    const payload = '</code></pre><script>alert(1)</script><img src="https://tracker.test">';
    for (const language of ['js', 'unknown', '']) {
      const el = render(fence(language, payload));
      expect(el.querySelector('script,img')).toBeNull();
      expect(el.querySelector('code')?.textContent?.trim()).toBe(payload);
    }
  });
  it('preserves unknown, missing and oversized fence text without highlighting', () => {
    for (const [language, code] of [['unknown', 'const x = "a";'], ['', 'const x = "a";'], ['js', 'a'.repeat(32_001)]]) {
      const el = render(fence(language, code));
      expect(el.querySelector('[class*="hljs-"]')).toBeNull();
      expect(el.querySelector('code')?.textContent).toBe(`${code}\n`);
    }
    const large = render('a'.repeat(128_001) + '\n\n' + fence('js', 'const x = 1;'));
    expect(large.querySelector('[class*="hljs-"]')).toBeNull();
    expect(large.textContent).toContain('a'.repeat(128_001));
  });
  it('fails closed on grammar errors and leaves shared/tool rendering unhighlighted', () => {
    const spy = vi.spyOn(hljs, 'highlight').mockImplementationOnce(() => { throw Error('grammar'); });
    expect(render(fence('js', '<script>')).querySelector('code')?.textContent).toBe('<script>\n');
    spy.mockRestore();
    expect(render(fence('js', 'const x = 1;'), false).querySelector('[class*="hljs-"]')).toBeNull();
    expect(renderMarkdown(fence('js', 'const x = 1;'))).not.toContain('hljs-');
  });
  it('keeps resource stripping and HTTP-only URL tooltips after sanitizing', () => {
    const el = render('<script>bad()</script><style>body{}</style><input><img src="https://tracker.test"><svg></svg><video poster="x"></video><table background="x"><tr><td>x</td></tr></table>\n\n<a href="https://example.com/a" target="_blank" ping="https://tracker.test">safe</a> <a href="file:///secret" title="secret">file</a> [bad](javascript:alert(1))');
    expect(el.querySelector('script,style,input,img,svg,video,[src],[srcset],[poster],[background],[ping],[target]')).toBeNull();
    expect(el.querySelector('a[href]')?.getAttribute('title')).toBe('https://example.com/a');
    expect(el.querySelectorAll('a[href]')).toHaveLength(1);
    expect(el.querySelector('a:not([href])')?.hasAttribute('title')).toBe(false);
  });
  it.each([true, false])('distinguishes a direct list continuation from blank lines (highlight=%s)', highlight => {
    const tight = render('**Check** these:\n- Hands\n- Skirt', highlight);
    expect(tight.querySelector('p[data-single-break]:has(+ ul) strong')?.textContent).toBe('Check');
    expect(tight.querySelector('li > p')).toBeNull();
    const loose = render('Check these:\n\n- Hands\n\n- Skirt', highlight);
    expect(loose.querySelector('p[data-single-break] + ul')).toBeNull();
    expect(loose.querySelectorAll('li > p')).toHaveLength(2);
  });
  it('reserves the widest ordered marker including its period and trailing space', () => {
    const el = render('9. Open\n10. Save\n\nNext:\n\n99. Compare\n100. Finish');
    expect([...el.querySelectorAll('ol')].map(list => list.dataset.markerWidth)).toEqual(['4', '5']);
  });
  it('preserves nested continuation structure, task glyphs and local accessible table scrolling', () => {
    const el = render('- parent\n  continuation\n  - child\n- [x] done\n- [ ] pending\n\n| key | value |\n| --- | --- |\n| a | b |');
    expect(el.querySelector('li > ul > li')?.textContent).toBe('child');
    expect(el.querySelector('li')?.textContent).toContain('continuation');
    expect(el.querySelectorAll('.markdown-pane__task')).toHaveLength(2);
    expect(el.querySelector('input')).toBeNull();
    const wrapper = el.querySelector('.native-agent__table-scroll');
    expect(wrapper?.getAttribute('tabindex')).toBe('0');
    expect(wrapper?.getAttribute('aria-label')).toBe('Markdown table');
    expect(wrapper?.querySelector('table')).not.toBeNull();
  });
});
