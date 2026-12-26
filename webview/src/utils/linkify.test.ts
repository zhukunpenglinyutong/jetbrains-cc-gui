import { describe, expect, it } from 'vitest';
import {
  decorateExistingAnchors,
  isJavaFqcnCandidate,
  isMarkdownFileNavigationHref,
  linkAddressForCopy,
  linkifyHtml,
  linkifyPlainTextSegment,
  normalizeFileLinkHref,
  normalizeFileNavigationTarget,
  parseFileLinkTarget,
} from './linkify';
import { DEFAULT_LINKIFY_CAPABILITIES } from './linkifyCapabilities';

describe('linkify', () => {
  it('parses file targets with line numbers and rejects column suffixes', () => {
    expect(parseFileLinkTarget('Main.java:128')).toEqual({
      path: 'Main.java',
      lineStart: 128,
      lineEnd: undefined,
    });

    expect(parseFileLinkTarget('src/foo/bar.ts:42-50')).toEqual({
      path: 'src/foo/bar.ts',
      lineStart: 42,
      lineEnd: 50,
    });

    expect(parseFileLinkTarget('E:\\project\\src\\Foo.java:42:15')).toBeNull();
  });

  it('normalizes encoded and file:// markdown hrefs for navigation', () => {
    expect(normalizeFileNavigationTarget('/Users/demo/my%20file.ts')).toBe('/Users/demo/my file.ts');
    expect(normalizeFileNavigationTarget('/Users/demo/%C3%BCber.txt')).toBe('/Users/demo/über.txt');
    expect(normalizeFileNavigationTarget('file:///Users/demo/my%20file.ts')).toBe('/Users/demo/my file.ts');
    expect(normalizeFileNavigationTarget('/Users/demo/my%2520file.ts')).toBe('/Users/demo/my file.ts');
    expect(isMarkdownFileNavigationHref('/Users/demo/my%20file.ts')).toBe(true);
    expect(isMarkdownFileNavigationHref('file:///tmp/demo.txt')).toBe(true);
    expect(isMarkdownFileNavigationHref('https://example.com/docs')).toBe(false);
  });

  it.each([
    ['/Users/demo/CCGUI%20%E9%A1%B9%E7%9B%AE/index.html', '/Users/demo/CCGUI 项目/index.html'],
    ['C:/My%20Project/main.cpp#L7', 'C:/My Project/main.cpp#L7'],
    ['./C%2B%2B/100%2520.txt', './C++/100%20.txt'],
    ['/tmp/my%20file.html?x=a%26b#part%201', '/tmp/my file.html?x=a%26b#part%201'],
  ])('decodes only the filesystem path once when copying %s', (href, expected) => {
    expect(linkAddressForCopy(href)).toBe(expected);
  });

  it.each([
    'https://example.com/a%2Fb?q=a%26b',
    'mailto:user@example.com?subject=Hello%20World',
    '//example.com/a%20b.html',
    'file:///tmp/my%20report.html#part%201',
    '/tmp/100%.html',
    '/tmp/unexpected%0Aline.html',
  ])('keeps URLs and invalid or unsafe paths intact when copying %s', href => {
    expect(linkAddressForCopy(href)).toBe(href);
  });

  it('preserves literal and percent-encoded plus signs in file navigation paths', () => {
    expect(normalizeFileNavigationTarget('src/routes/+page.svelte')).toBe('src/routes/+page.svelte');
    expect(normalizeFileNavigationTarget('src/c++/main.cpp')).toBe('src/c++/main.cpp');
    expect(normalizeFileNavigationTarget('file:///Users/demo/c++/main.cpp')).toBe('/Users/demo/c++/main.cpp');
    expect(normalizeFileNavigationTarget('file:///Users/demo/c%2B%2B/main.cpp')).toBe('/Users/demo/c++/main.cpp');
    expect(normalizeFileNavigationTarget('/Users/demo/%2Bpage.svelte')).toBe('/Users/demo/+page.svelte');
    expect(normalizeFileNavigationTarget(normalizeFileLinkHref('NSString+Utils.h#L10')!)).toBe('NSString+Utils.h:10');
    expect(normalizeFileNavigationTarget(normalizeFileLinkHref('src/routes/+page.svelte#L12-L20')!)).toBe(
      'src/routes/+page.svelte:12-20',
    );
    expect(normalizeFileLinkHref('web%2Bfoo%3Ax.cs#L1')).toBeNull();
  });

  it('normalizes markdown-style file hrefs with GitHub line fragments', () => {
    expect(normalizeFileLinkHref('Assets/GameScripts/Foo.cs')).toBe('Assets/GameScripts/Foo.cs');
    expect(normalizeFileLinkHref('Assets/GameScripts/Foo.cs:42')).toBe('Assets/GameScripts/Foo.cs:42');
    expect(normalizeFileLinkHref('Assets/GameScripts/Foo.cs#L42')).toBe('Assets/GameScripts/Foo.cs:42');
    expect(normalizeFileLinkHref('Assets/GameScripts/Foo.cs#L42-L50')).toBe('Assets/GameScripts/Foo.cs:42-50');
    expect(normalizeFileLinkHref('https://example.com/Foo.cs')).toBeNull();
    expect(normalizeFileLinkHref('javascript:1')).toBeNull();
  });

  it.each([
    'javascript:payload.cs',
    'javascript%3Apayload.cs',
    'javascript%253Apayload.cs',
    'data:text/html,payload.ts',
    'command:payload.ts',
  ])('does not classify custom protocols as file paths: %s', (href) => {
    expect(normalizeFileLinkHref(href)).toBeNull();
  });

  it('keeps encoded line targets and file URIs navigable', () => {
    expect(normalizeFileLinkHref('Foo.cs%3A12')).toBe('Foo.cs:12');
    expect(normalizeFileLinkHref('file:///C:/Project/Foo.cs')).toBe('file:///C:/Project/Foo.cs');
  });

  it.each([
    ['Assets/脚本/Foo.cs#L12', 'Assets/脚本/Foo.cs:12'],
    ['Assets/%E8%84%9A%E6%9C%AC/Foo.cs#L12', 'Assets/脚本/Foo.cs:12'],
    ['docs/说明.md#L3-L9', 'docs/说明.md:3-9'],
    ['/Users/me/CCGUI%20%E9%A1%B9%E7%9B%AE/src/a.ts#L12', '/Users/me/CCGUI 项目/src/a.ts:12'],
    ['C:/My%20Project/Foo.cs#L7', 'C:/My Project/Foo.cs:7'],
    ['file:///C:/Project/Foo.cs#L12', 'C:/Project/Foo.cs:12'],
    ['file:///tmp/C%23/a.ts#L12', '/tmp/C#/a.ts:12'],
    ['file:///tmp/a%3Fb.ts#L12', '/tmp/a?b.ts:12'],
    ['file:///C:/P/C%23/Foo.cs#L3', 'C:/P/C#/Foo.cs:3'],
    ['/tmp/C%23/a.ts#L12', '/tmp/C#/a.ts:12'],
    // An encoded # belongs to the file name; it is not a line fragment.
    ['/tmp/foo%23L5', '/tmp/foo#L5'],
  ])('reaches the bridge with the right path and line: %s', (href, expected) => {
    expect(normalizeFileNavigationTarget(normalizeFileLinkHref(href)!)).toBe(expected);
  });

  it.each([
    ['Foo.cs#L0', 'Foo.cs'],
    ['Foo.cs#L20-L10', 'Foo.cs'],
    ['Assets/脚本/Foo.cs#L0', 'Assets/脚本/Foo.cs'],
  ])('opens the file without a line when the fragment is not a valid range: %s', (href, expected) => {
    expect(normalizeFileLinkHref(href)).toBe(expected);
  });

  it.each([
    'javascript:payload.cs#L1',
    'javascript%3Apayload.cs%23L1',
    'java%09script:payload.cs#L1',
    'java%0Ascript:payload.cs',
    '%01javascript:payload.cs#L1',
    'data:text/html,payload.ts#L2',
    'command:payload.ts#L2',
    'web+foo:x.cs#L1',
    'web+foo:x.cs',
    'svn+ssh://host/x.cs#L1',
  ])('does not treat a line fragment on a custom protocol as a file: %s', (href) => {
    expect(normalizeFileLinkHref(href)).toBeNull();
  });

  it.each(['#section', 'README#L5', 'https://example.com/Foo.cs#L1'])(
    'does not treat other fragments as file targets: %s',
    (href) => {
      expect(normalizeFileLinkHref(href)).toBeNull();
    },
  );

  it('decorates markdown file links with file-link metadata', () => {
    const root = document.createElement('div');
    root.innerHTML = [
      '<p><a href="/Users/demo/my%20file.ts">spaced path</a></p>',
      '<p><a href="file:///Users/demo/%C3%BCber.txt">umlaut path</a></p>',
      '<p><a href="https://example.com/docs">docs</a></p>',
    ].join('');

    decorateExistingAnchors(root);

    expect(root.querySelector('a.file-link')?.getAttribute('href')).toBe('/Users/demo/my%20file.ts');
    expect(root.querySelectorAll('a.file-link').length).toBe(2);
    expect(root.querySelector('a.url-link')?.getAttribute('data-linkify')).toBe('url');
  });

  it('recognizes valid Java FQCN values and rejects false positives', () => {
    expect(isJavaFqcnCandidate('com.github.foo.BarService')).toBe(true);
    expect(isJavaFqcnCandidate('com.github.foo.Outer.Inner')).toBe(true);
    expect(isJavaFqcnCandidate('com.example.api')).toBe(false);
    expect(isJavaFqcnCandidate('com.foo.Bar#baz')).toBe(false);
    expect(isJavaFqcnCandidate('v1.2.3')).toBe(false);
  });

  it('linkifies plain text paths, URLs, and Java classes', () => {
    const html = linkifyPlainTextSegment(
      'Open src/foo/bar.ts:42 then visit https://example.com/docs and inspect com.github.foo.BarService',
      { classNavigationEnabled: true },
    );

    expect(html).toContain('data-linkify="file"');
    expect(html).toContain('src/foo/bar.ts:42');
    expect(html).toContain('data-linkify="url"');
    expect(html).toContain('https://example.com/docs');
    expect(html).toContain('data-linkify="class"');
    expect(html).toContain('com.github.foo.BarService');
  });

  it('linkifies windows, posix, and explicit relative file paths', () => {
    const html = linkifyPlainTextSegment(
      'Open C:\\repo\\src\\Main.java, /home/user/project/src/main.ts, ./foo.ts, and ../shared/utils.ts',
      DEFAULT_LINKIFY_CAPABILITIES,
    );

    expect(html).toContain('C:\\repo\\src\\Main.java');
    expect(html).toContain('/home/user/project/src/main.ts');
    expect(html).toContain('./foo.ts');
    expect(html).toContain('../shared/utils.ts');
    expect((html.match(/data-linkify="file"/g) ?? []).length).toBe(4);
  });

  it('linkifies standalone source file names like linkify.ts', () => {
    const html = linkifyPlainTextSegment(
      'See linkify.ts and MarkdownBlock.test.tsx for implementation.',
      DEFAULT_LINKIFY_CAPABILITIES,
    );

    expect(html).toContain('data-linkify="file"');
    expect(html).toContain('linkify.ts');
    expect(html).toContain('MarkdownBlock.test.tsx');
    expect((html.match(/data-linkify="file"/g) ?? []).length).toBe(2);
  });

  it('does not linkify non-source file names like example.com', () => {
    const html = linkifyPlainTextSegment(
      'Visit example.com and read docs.pdf',
      DEFAULT_LINKIFY_CAPABILITIES,
    );

    // .com and .pdf are not source file extensions, should not be linked
    expect(html).not.toContain('href="example.com"');
    expect(html).not.toContain('href="docs.pdf"');
  });

  it('detects multiple file paths in one segment, including unicode path segments', () => {
    const html = linkifyPlainTextSegment(
      'Compare src/foo.ts, src/bar.ts, and ./中文/utils.ts before shipping.',
      DEFAULT_LINKIFY_CAPABILITIES,
    );

    expect((html.match(/data-linkify="file"/g) ?? []).length).toBe(3);
    expect(html).toContain('./中文/utils.ts');
  });

  it('does not linkify weak signals or unsupported path:line:column values', () => {
    const html = linkifyPlainTextSegment(
      'Ignore foo/bar, 123:456, abc:def, com.example.api and E:\\project\\Foo.java:42:15',
      { classNavigationEnabled: true },
    );

    expect(html).not.toContain('data-linkify="file"');
    expect(html).not.toContain('data-linkify="class"');
  });

  it('does not confuse lowercase package-like text with URLs or class links', () => {
    const html = linkifyPlainTextSegment(
      'Visit https://com.example.http/docs but keep com.example.http as plain text.',
      { classNavigationEnabled: true },
    );

    expect((html.match(/data-linkify="url"/g) ?? []).length).toBe(1);
    expect(html).not.toContain('data-linkify="class"');
    expect(html).toContain('com.example.http as plain text');
  });

  it('linkifies HTML text nodes while skipping anchors and code fences (pre blocks)', () => {
    const root = document.createElement('div');
    root.innerHTML = [
      '<p>Open src/components/App.tsx and com.github.foo.BarService</p>',
      '<p><a href="https://example.com/docs">docs</a></p>',
      '<p><code>src/inline-code.ts</code> should be linkified</p>',
      '<pre>com.github.foo.IgnoredService</pre>',
    ].join('');

    decorateExistingAnchors(root);
    linkifyHtml(root, { classNavigationEnabled: true });

    expect(root.querySelector('a.file-link')?.textContent).toBe('src/components/App.tsx');
    expect(root.querySelector('a.class-link')?.textContent).toBe('com.github.foo.BarService');
    expect(root.querySelector('a.url-link')?.getAttribute('data-linkify')).toBe('url');
    // Inline code content should be linkified
    expect(root.querySelector('code a.file-link')?.textContent).toBe('src/inline-code.ts');
    // Code fence (pre) content should NOT be linkified
    expect(root.querySelector('pre a')).toBeNull();
  });

  it('linkifies file paths that appear immediately after an existing anchor', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p><a href="https://example.com/docs">docs</a>src/components/App.tsx</p>';

    decorateExistingAnchors(root);
    linkifyHtml(root, DEFAULT_LINKIFY_CAPABILITIES);

    expect(root.querySelector('a.url-link')?.textContent).toBe('docs');
    expect(root.querySelector('a.file-link')?.textContent).toBe('src/components/App.tsx');
  });

  it('decorates existing markdown anchors that target local files', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p><a href="Assets/GameScripts/Foo.cs#L12">Foo.cs</a></p>';

    decorateExistingAnchors(root);

    const link = root.querySelector('a')!;
    expect(link.classList.contains('file-link')).toBe(true);
    expect(link.getAttribute('data-linkify')).toBe('file');
    expect(link.getAttribute('data-file-path')).toBe('Assets/GameScripts/Foo.cs:12');
  });

  it('only keeps data-file-path that it derived from the href itself', () => {
    const root = document.createElement('div');
    root.innerHTML = [
      '<a id="fragment" href="#top" data-file-path="/etc/hosts">fragment</a>',
      '<a id="url" href="https://example.com" data-file-path="/etc/hosts">url</a>',
      '<a id="file" href="src/App.tsx" data-file-path="/etc/hosts">file</a>',
      '<a id="no-href" data-file-path="/etc/hosts">no href</a>',
    ].join('');

    decorateExistingAnchors(root);

    expect(root.querySelector('#fragment')?.getAttribute('data-file-path')).toBeNull();
    expect(root.querySelector('#url')?.getAttribute('data-file-path')).toBeNull();
    expect(root.querySelector('#file')?.getAttribute('data-file-path')).toBe('src/App.tsx');
    expect(root.querySelector('#no-href')?.getAttribute('data-file-path')).toBeNull();
  });

  it('keeps class links disabled when capability is off', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>com.github.foo.BarService</p>';

    linkifyHtml(root, DEFAULT_LINKIFY_CAPABILITIES);

    expect(root.querySelector('a.class-link')).toBeNull();
  });
});
