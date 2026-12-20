// @vitest-environment jsdom
// happy-dom drops the first element DOMPurify >=3.4.17 sanitizes; jsdom and Chromium do not.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import hljs from 'highlight.js/lib/core';
import MarkdownBlock from './MarkdownBlock';
import {
  resetLinkifyCapabilities,
  setLinkifyCapabilities,
} from '../utils/linkifyCapabilities';

// jsdom has no Clipboard API; the copy tests spy on this stub.
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async () => {} },
});

const bridgeMocks = vi.hoisted(() => ({
  sendBridgeEvent: vi.fn(),
  openBrowser: vi.fn(),
  openClass: vi.fn(),
  openFile: vi.fn(),
  resolveFilePathWithCallback: vi.fn(),
}));

vi.mock('../utils/bridge', () => ({
  sendBridgeEvent: bridgeMocks.sendBridgeEvent,
  openBrowser: bridgeMocks.openBrowser,
  openClass: bridgeMocks.openClass,
  openFile: bridgeMocks.openFile,
  resolveFilePathWithCallback: bridgeMocks.resolveFilePathWithCallback,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

describe('MarkdownBlock linkify integration', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('bounds long streaming code highlighting to 150ms and flushes the latest text', () => {
    vi.useFakeTimers();
    const highlight = vi.spyOn(hljs, 'highlight');
    let content = '```javascript\n' + 'const initial = 1;\n'.repeat(300);
    const view = render(<MarkdownBlock content={content} isStreaming />);
    for (let increment = 0; increment < 30; increment++) {
      content += `const value${increment} = ${increment};\n`;
      view.rerender(<MarkdownBlock content={content} isStreaming />);
      act(() => vi.advanceTimersByTime(5));
    }
    expect(highlight).toHaveBeenCalledTimes(2);
    expect(document.querySelector('pre code')?.textContent).toContain('value29');
    content += 'const finalValue = "<safe>&";';
    view.rerender(<MarkdownBlock content={content} isStreaming={false} />);
    expect(highlight).toHaveBeenCalledTimes(3);
    expect(document.querySelector('pre code')?.textContent).toContain('const finalValue = "<safe>&";');
    act(() => vi.advanceTimersByTime(500));
    expect(highlight).toHaveBeenCalledTimes(3);
  });

  it('flushes a closed fence immediately without re-highlighting stable blocks', () => {
    vi.useFakeTimers();
    const highlight = vi.spyOn(hljs, 'highlight');
    const stable = '```js\nconst stable = 1;\n```\n\n';
    const view = render(<MarkdownBlock content={`${stable}\`\`\`js\nconst tail = 1`} isStreaming />);
    const stableCode = view.container.querySelector('pre code');
    view.rerender(<MarkdownBlock content={`${stable}\`\`\`js\nconst tail = 12`} isStreaming />);
    expect(highlight).toHaveBeenCalledTimes(2);
    view.rerender(<MarkdownBlock content={`${stable}\`\`\`js\nconst tail = 123;\n\`\`\``} isStreaming />);
    expect(highlight).toHaveBeenCalledTimes(3);
    expect(view.container.querySelector('pre code')).toBe(stableCode);
    expect(view.container.querySelectorAll('pre code')[1].textContent).toContain('123');
    act(() => vi.advanceTimersByTime(500));
    expect(highlight).toHaveBeenCalledTimes(3);
  });

  it('copies the latest pending code through click and keyboard before highlighting catches up', async () => {
    vi.useFakeTimers();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const view = render(<MarkdownBlock content={'```unknown\nfirst'} isStreaming />);
    view.rerender(<MarkdownBlock content={'```unknown\nfirst\n<latest>& "text"'} isStreaming />);
    const button = view.container.querySelector('.copy-code-btn') as HTMLElement;
    fireEvent.click(button);
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith('first\n<latest>& "text"\n');
    view.rerender(<MarkdownBlock content={'```unknown\nfirst\n<latest>& "text"\nlast'} isStreaming />);
    fireEvent.keyDown(button, { key: 'Enter' });
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith('first\n<latest>& "text"\nlast\n');
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it('restores copy focus after a scheduled highlight and copies the latest code with the keyboard', async () => {
    vi.useFakeTimers();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const view = render(<MarkdownBlock content={'```js\nconst first = 1;'} isStreaming />);
    const button = view.container.querySelector<HTMLButtonElement>('.copy-code-btn')!;
    button.focus();
    expect(document.activeElement).toBe(button);
    view.rerender(<MarkdownBlock content={'```js\nconst first = 1;\nconst latest = 2;'} isStreaming />);
    expect(document.activeElement).toBe(button);

    act(() => vi.advanceTimersByTime(150));

    const replacement = view.container.querySelector<HTMLButtonElement>('.copy-code-btn')!;
    expect(replacement).not.toBe(button);
    expect(document.activeElement).toBe(replacement);
    view.rerender(<MarkdownBlock content={'```js\nconst first = 1;\nconst latest = 2;\nconst next = 3;'} isStreaming />);
    fireEvent.keyDown(replacement, { key: 'Enter' });
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith('const first = 1;\nconst latest = 2;\nconst next = 3;\n');
  });

  it('restores copy focus when a fence closes and when streaming completes', () => {
    vi.useFakeTimers();
    const view = render(<MarkdownBlock content={'```js\nconst first = 1;'} isStreaming />);
    view.container.querySelector<HTMLButtonElement>('.copy-code-btn')!.focus();

    view.rerender(<MarkdownBlock content={'```js\nconst first = 1;\n```'} isStreaming />);
    expect(document.activeElement).toBe(view.container.querySelector('.copy-code-btn'));

    view.rerender(<MarkdownBlock content={'```js\nconst first = 1;\nconst final = 2;\n```'} isStreaming={false} />);
    expect(document.activeElement).toBe(view.container.querySelector('.copy-code-btn'));
  });

  it('keeps focus on a stable code block when only the streaming tail changes', () => {
    vi.useFakeTimers();
    const stable = '```js\nconst stable = 1;\n```\n\n';
    const view = render(<MarkdownBlock content={`${stable}\`\`\`js\nconst tail = 1;`} isStreaming />);
    const button = view.container.querySelector<HTMLButtonElement>('.copy-code-btn')!;
    button.focus();
    view.rerender(<MarkdownBlock content={`${stable}\`\`\`js\nconst tail = 12;`} isStreaming />);

    act(() => vi.advanceTimersByTime(150));

    expect(view.container.querySelector('.copy-code-btn')).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('does not reclaim copy focus after the user moves away or explicitly blurs it', () => {
    vi.useFakeTimers();
    const view = render(<><button>Outside</button><MarkdownBlock content={'```js\nfirst'} isStreaming /></>);
    const outside = screen.getByRole('button', { name: 'Outside' });
    view.container.querySelector<HTMLButtonElement>('.copy-code-btn')!.focus();
    view.rerender(<><button>Outside</button><MarkdownBlock content={'```js\nfirst\nsecond'} isStreaming /></>);
    outside.focus();
    act(() => vi.advanceTimersByTime(150));
    expect(document.activeElement).toBe(outside);

    const copy = view.container.querySelector<HTMLButtonElement>('.copy-code-btn')!;
    copy.focus();
    copy.blur();
    view.rerender(<><button>Outside</button><MarkdownBlock content={'```js\nfirst\nsecond\nthird'} isStreaming /></>);
    act(() => vi.advanceTimersByTime(150));
    expect(document.activeElement).toBe(document.body);
  });

  it('restores copy focus when the browser fires blur while removing the old button', () => {
    vi.useFakeTimers();
    const view = render(<MarkdownBlock content={'```js\nfirst'} isStreaming />);
    const section = view.container.querySelector<HTMLDivElement>('.md-block')!;
    // Chromium dispatches blur/focusout on a focused node that innerHTML
    // removes; jsdom does not, so replay that before the real rewrite.
    const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!;
    let firedBlur = false;
    Object.defineProperty(section, 'innerHTML', {
      configurable: true,
      get(this: HTMLDivElement) {
        return innerHTML.get!.call(this);
      },
      set(this: HTMLDivElement, value: string) {
        const focused = document.activeElement;
        if (focused instanceof HTMLButtonElement && this.contains(focused)) {
          firedBlur = true;
          focused.dispatchEvent(new FocusEvent('blur'));
          focused.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        }
        innerHTML.set!.call(this, value);
      },
    });
    section.querySelector<HTMLButtonElement>('.copy-code-btn')!.focus();

    view.rerender(<MarkdownBlock content={'```js\nfirst\nsecond'} isStreaming />);
    act(() => vi.advanceTimersByTime(150));

    expect(firedBlur).toBe(true);
    expect(document.activeElement).toBe(section.querySelector('.copy-code-btn'));
  });

  it('cancels stale highlights on replacement and unmount while prose updates immediately', () => {
    vi.useFakeTimers();
    const highlight = vi.spyOn(hljs, 'highlight');
    const view = render(<MarkdownBlock content={'```js\nold'} isStreaming />);
    view.rerender(<MarkdownBlock content={'```js\nold pending'} isStreaming />);
    view.rerender(<MarkdownBlock content={'```js\nreplacement'} isStreaming />);
    expect(view.container.querySelector('pre code')?.textContent).toContain('replacement');
    act(() => vi.advanceTimersByTime(150));
    expect(highlight).toHaveBeenCalledTimes(2);
    view.rerender(<MarkdownBlock content="New prose" isStreaming />);
    view.rerender(<MarkdownBlock content="New prose appears immediately" isStreaming />);
    expect(view.container.textContent).toContain('appears immediately');
    view.rerender(<MarkdownBlock content={'```js\nnew'} isStreaming />);
    view.rerender(<MarkdownBlock content={'```js\nnew pending'} isStreaming />);
    const beforeUnmount = highlight.mock.calls.length;
    view.unmount();
    act(() => vi.advanceTimersByTime(500));
    expect(highlight).toHaveBeenCalledTimes(beforeUnmount);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['```', '~~~', '````'])('preserves special characters in open %s fences after streaming ends', (fence) => {
    const content = `${fence}unknown\n<node attr="value">& \\[literal\\]`;
    const view = render(<MarkdownBlock content={content} isStreaming />);
    expect(view.container.querySelector('pre code')?.textContent).toContain('<node attr="value">& \\[literal\\]');
    view.rerender(<MarkdownBlock content={content} isStreaming={false} />);
    expect(view.container.querySelector('pre code')?.textContent).toContain('<node attr="value">& \\[literal\\]');
    expect(view.container.querySelector('node')).toBeNull();
  });

  it('does not treat a shorter fence inside a long code fence as completion', () => {
    vi.useFakeTimers();
    const content = '````text\n```\n\n<literal>\n';
    const view = render(<MarkdownBlock content={content} isStreaming />);
    expect(view.container.querySelectorAll('pre code')).toHaveLength(1);
    expect(view.container.querySelector('pre code')?.textContent).toContain('```\n\n<literal>');
    view.rerender(<MarkdownBlock content={`${content}tail\n\`\`\`\``} isStreaming />);
    expect(view.container.querySelector('pre code')?.textContent).toContain('<literal>\ntail');
  });

  beforeEach(() => {
    resetLinkifyCapabilities();
    bridgeMocks.openBrowser.mockReset();
    bridgeMocks.openClass.mockReset();
    bridgeMocks.openFile.mockReset();
    bridgeMocks.resolveFilePathWithCallback.mockReset();
    document.querySelectorAll('.file-link-tooltip').forEach((element) => element.remove());
  });

  it('linkifies inline code content but not code fence blocks', () => {
    render(
      <MarkdownBlock
        content={[
          'Open src/components/App.tsx',
          '',
          '`src/inline-code.ts` should be linkified',
          '',
          '```ts',
          'src/ignored-block.ts',
          '```',
        ].join('\n')}
      />,
    );

    const fileLink = screen.getByRole('link', { name: 'src/components/App.tsx' });
    expect(fileLink.getAttribute('data-linkify')).toBe('file');

    // Inline code content should be linkified
    const inlineCodeLink = screen.getByRole('link', { name: 'src/inline-code.ts' });
    expect(inlineCodeLink.getAttribute('data-linkify')).toBe('file');
    expect(inlineCodeLink.closest('code')).toBeTruthy();

    // Code fence content should NOT be linkified
    const fencedCode = document.querySelector('pre code');
    expect(fencedCode?.textContent).toContain('src/ignored-block.ts');
    expect(fencedCode?.querySelector('a')).toBeNull();
  });

  it('renders Java class links only when capability is enabled', () => {
    const fqcn = 'com.github.claudecodegui.handler.file.OpenFileHandler';

    const disabledRender = render(<MarkdownBlock content={fqcn} />);
    expect(screen.queryByRole('link', { name: fqcn })).toBeNull();
    disabledRender.unmount();

    setLinkifyCapabilities({ classNavigationEnabled: true });
    render(<MarkdownBlock content={fqcn} />);

    const classLink = screen.getByRole('link', { name: fqcn });
    expect(classLink.classList.contains('class-link')).toBe(true);
    expect(classLink.getAttribute('data-linkify')).toBe('class');
  });

  it('coerces structured non-string content into readable text', () => {
    render(
      <MarkdownBlock
        content={[
          { text: 'Open src/components/App.tsx' },
          { content: 'Visit https://example.com/docs' },
          42,
        ]}
      />,
    );

    expect(screen.getByRole('link', { name: 'src/components/App.tsx' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'https://example.com/docs' })).toBeTruthy();
    expect(document.querySelector('.markdown-content')?.textContent).toContain('42');
  });

  it('hides the memory citation but keeps the proposed plan around adjacent assistant text', () => {
    render(
      <MarkdownBlock
        content={[
          'Before',
          '',
          '<oai-mem-citation>MEMORY.md:73-73|note=[internal context]</oai-mem-citation>',
          '',
          '<proposed_plan>',
          '- plan step',
          '</proposed_plan>',
          '',
          'After',
        ].join('\n')}
      />,
    );

    const renderedText = document.querySelector('.markdown-content')?.textContent ?? '';
    expect(renderedText).toContain('Before');
    expect(renderedText).toContain('After');
    expect(renderedText).not.toContain('oai-mem-citation');
    expect(renderedText).not.toContain('MEMORY.md:73-73');
    expect(renderedText).not.toContain('proposed_plan');
    // History has no plan card, so this body is the only copy of the plan.
    expect(Array.from(document.querySelectorAll('.markdown-content li'), (li) => li.textContent)).toEqual(['plan step']);
  });

  it('hides an unfinished memory citation at snapshot EOF while streaming', () => {
    render(<MarkdownBlock content={'Before\n\n<oai-mem-citation>unfinished citation'} isStreaming />);

    const renderedText = document.querySelector('.markdown-content')?.textContent ?? '';
    expect(renderedText).toContain('Before');
    expect(renderedText).not.toContain('unfinished');
  });

  it.each(['oai-mem-citation', 'proposed_plan'])(
    'keeps the rest of a finished message after an unclosed %s mention',
    (tag) => {
      render(<MarkdownBlock content={`The parser looks for <${tag}> tags in prose.\n\nAfter that, ship it.`} />);

      const renderedText = document.querySelector('.markdown-content')?.textContent ?? '';
      expect(renderedText).toContain('tags in prose.');
      expect(renderedText).toContain('After that, ship it.');
    },
  );

  it('hides the entire memory citation across Markdown boundaries', () => {
    render(<MarkdownBlock content={[
      'Before', '', '<oai-mem-citation>',
      'hidden `inline code`', '',
      'hidden second paragraph', '',
      '```text', 'hidden fenced code', '```',
      '</oai-mem-citation>', '', 'After',
    ].join('\n')} />);

    expect(Array.from(document.querySelectorAll('.markdown-content p'), (p) => p.textContent))
      .toEqual(['Before', 'After']);
    expect(document.querySelector('.markdown-content')?.textContent).not.toContain('hidden');
  });

  it('renders a proposed plan body as Markdown across paragraphs and code', () => {
    render(<MarkdownBlock content={[
      'Before', '', '<proposed_plan>',
      '# Plan title', '',
      'Plan paragraph', '',
      '```text', 'plan fenced code', '```',
      '</proposed_plan>', '', 'After',
    ].join('\n')} />);

    expect(document.querySelector('.markdown-content h1')?.textContent).toBe('Plan title');
    expect(Array.from(document.querySelectorAll('.markdown-content p'), (p) => p.textContent))
      .toEqual(['Before', 'Plan paragraph', 'After']);
    const text = document.querySelector('.markdown-content')?.textContent ?? '';
    expect(text).toContain('plan fenced code');
    expect(text).not.toContain('proposed_plan');
  });

  it('preserves protocol tag examples inside code and surrounding prose spacing', () => {
    render(<MarkdownBlock content={[
      'Keep `<proposed_plan>` and `<oai-mem-citation>` literal.', '',
      '```xml', '<proposed_plan>example</proposed_plan>', '```', '',
      'left <oai-mem-citation>hidden</oai-mem-citation> right',
    ].join('\n')} />);

    const text = document.querySelector('.markdown-content')?.textContent ?? '';
    expect(text).toContain('Keep <proposed_plan> and <oai-mem-citation> literal.');
    expect(text).toContain('<proposed_plan>example</proposed_plan>');
    expect(text).toContain('left  right');
    expect(text).not.toContain('hidden');
  });

  it('keeps a memory citation hidden as streaming crosses paragraphs and code', () => {
    const { rerender } = render(<MarkdownBlock content="Before\n\n<oai-mem-citation>hidden" isStreaming />);
    const block = 'Before\n\n<oai-mem-citation>hidden\n\n`hidden code`\n\nmore hidden';
    rerender(<MarkdownBlock content={block} isStreaming />);
    expect(document.querySelector('.markdown-content')?.textContent).toBe('Before');

    rerender(<MarkdownBlock content={`${block}\n</oai-mem-citation>\n\nAfter`} />);
    expect(Array.from(document.querySelectorAll('.markdown-content p'), (p) => p.textContent))
      .toEqual(['Before', 'After']);
  });

  it('keeps unpaired legacy tags and their following text visible', () => {
    render(<MarkdownBlock content="Before <context> still ordinary text" />);
    expect(document.querySelector('.markdown-content')?.textContent)
      .toBe('Before <context> still ordinary text');
  });

  it('adds url-link styling to plain URLs and markdown links', () => {
    render(
      <MarkdownBlock content={'Visit https://example.com/docs and [guide](https://example.com/guide)'} />,
    );

    const rawUrlLink = screen.getByRole('link', { name: 'https://example.com/docs' });
    const markdownLink = screen.getByRole('link', { name: 'guide' });

    expect(rawUrlLink.classList.contains('url-link')).toBe(true);
    expect(markdownLink.classList.contains('url-link')).toBe(true);
  });

  it('routes markdown file links through openFile and shows file tooltips', () => {
    bridgeMocks.resolveFilePathWithCallback.mockImplementation((path: string, callback: (result: string | null) => void) => {
      callback(path);
    });

    render(
      <MarkdownBlock content={'Open [Foo.cs](Assets/GameScripts/Foo.cs#L12)'} />,
    );

    const fileLink = screen.getByRole('link', { name: 'Foo.cs' });
    expect(fileLink.classList.contains('file-link')).toBe(true);
    expect(fileLink.getAttribute('data-linkify')).toBe('file');
    expect(fileLink.getAttribute('data-file-path')).toBe('Assets/GameScripts/Foo.cs:12');

    fireEvent.mouseOver(fileLink, {
      clientX: 10,
      clientY: 10,
    });
    expect(bridgeMocks.resolveFilePathWithCallback).toHaveBeenCalledWith(
      'Assets/GameScripts/Foo.cs:12',
      expect.any(Function),
    );
    expect(document.querySelector('.file-link-tooltip')?.textContent).toBe('Assets/GameScripts/Foo.cs:12');

    fireEvent.click(fileLink);
    expect(bridgeMocks.openFile).toHaveBeenCalledWith('Assets/GameScripts/Foo.cs:12');
  });

  it('opens line fragments on paths with spaces and non-ASCII names', () => {
    render(
      <MarkdownBlock content={'[a.ts](/Users/me/CCGUI%20%E9%A1%B9%E7%9B%AE/src/a.ts#L12) [Foo.cs](Assets/%E8%84%9A%E6%9C%AC/Foo.cs#L3-L9)'} />,
    );

    fireEvent.click(screen.getByRole('link', { name: 'a.ts' }));
    expect(bridgeMocks.openFile).toHaveBeenLastCalledWith('/Users/me/CCGUI%20%E9%A1%B9%E7%9B%AE/src/a.ts:12');

    const relativeLink = screen.getByRole('link', { name: 'Foo.cs' });
    expect(relativeLink.classList.contains('file-link')).toBe(true);
    fireEvent.click(relativeLink);
    expect(bridgeMocks.openFile).toHaveBeenLastCalledWith('Assets/%E8%84%9A%E6%9C%AC/Foo.cs:3-9');
  });

  it('strips the href of a custom protocol even with a line fragment', () => {
    const { container } = render(
      <MarkdownBlock content={'[run](javascript:alert(1)//x.cs#L1)'} />,
    );

    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  });

  it('escapes raw anchors, so message text cannot author data-file-path', () => {
    const { container } = render(
      <MarkdownBlock content={'<a href="#top" data-file-path="/etc/hosts">harmless</a>'} />,
    );

    expect(container.querySelector('a')).toBeNull();
  });

  it('preserves standalone markdown file links with colon line suffixes', () => {
    render(
      <MarkdownBlock content={'Open [Foo.cs](Foo.cs:12)'} />,
    );

    const fileLink = screen.getByRole('link', { name: 'Foo.cs' });
    expect(fileLink.getAttribute('href')).toBe('Foo.cs:12');
    expect(fileLink.getAttribute('data-file-path')).toBe('Foo.cs:12');

    fireEvent.click(fileLink);
    expect(bridgeMocks.openFile).toHaveBeenCalledWith('Foo.cs:12');
  });

  it('renders LaTeX math while preserving dollar signs in code blocks', () => {
    render(
      <MarkdownBlock
        content={[
          'Inline math $S_0 + PV(D)$ works.',
          '',
          '$$',
          'F(T) \\approx S_0 \\exp\\left((r(T)-q(T))T\\right)',
          '$$',
          '',
          '```text',
          '$S_0 should stay literal inside code$',
          '```',
        ].join('\n')}
      />,
    );

    const mathNodes = document.querySelectorAll('.katex');
    expect(mathNodes.length).toBeGreaterThan(0);
    expect(document.querySelector('.katex-display')).toBeTruthy();
    expect(document.querySelector('.markdown-content')?.textContent).toContain('F(T)');

    const codeBlock = document.querySelector('pre code');
    expect(codeBlock?.textContent).toContain('$S_0 should stay literal inside code$');
    expect(codeBlock?.querySelector('.katex')).toBeNull();
  });

  it('renders latex code fences as math previews', () => {
    render(
      <MarkdownBlock
        content={[
          '```latex',
          'E = mc^2',
          '```',
        ].join('\n')}
      />,
    );

    expect(document.querySelector('.katex-display')).toBeTruthy();
    expect(document.querySelector('pre code')?.textContent?.trim()).toBe('E = mc^2');
  });

  it('renders indented LaTeX blocks from assistant history as math', () => {
    render(
      <MarkdownBlock
        content={[
          '可以直接用这个 LaTeX 自测:',
          '',
          '    $$',
          '    F(T) \\approx S_0 \\exp\\left((r(T)-q(T))T\\right)',
          '    $$',
        ].join('\n')}
      />,
    );

    expect(document.querySelector('.katex-display')).toBeTruthy();
    expect(document.querySelector('pre code')).toBeNull();
  });

  it('renders bracket-style LaTeX delimiters (\\[...\\] and \\(...\\)) as math', () => {
    render(
      <MarkdownBlock
        content={[
          '行内公式 \\(E = mc^2\\) 结束。',
          '',
          '\\[',
          'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
          '\\]',
        ].join('\n')}
      />,
    );

    expect(document.querySelector('.katex-display')).toBeTruthy();
    const mathNodes = document.querySelectorAll('.katex');
    expect(mathNodes.length).toBeGreaterThan(1);
  });

  it('keeps bracket-style math delimiters literal inside code', () => {
    render(
      <MarkdownBlock
        content={[
          'Inline code `\\(x+1\\)` stays literal.',
          '',
          '```text',
          '\\[ x = 1 \\]',
          '```',
        ].join('\n')}
      />,
    );

    expect(document.querySelector('.katex')).toBeNull();
    const inlineCode = document.querySelector('.markdown-content .md-block > p > code');
    expect(inlineCode?.textContent).toBe('\\(x+1\\)');
    expect(document.querySelector('pre code')?.textContent).toContain('\\[ x = 1 \\]');
  });

  it('renders indented bracket-style LaTeX blocks as math', () => {
    render(
      <MarkdownBlock
        content={[
          '公式如下:',
          '',
          '    \\[',
          '    x = \\frac{1}{2}',
          '    \\]',
        ].join('\n')}
      />,
    );

    expect(document.querySelector('.katex-display')).toBeTruthy();
    expect(document.querySelector('pre code')).toBeNull();
  });

  it('does not linkify file-looking text inside rendered math', () => {
    render(<MarkdownBlock content={'$\\text{src/App.tsx}$'} />);

    expect(document.querySelector('.katex')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'src/App.tsx' })).toBeNull();
  });

  it('strips unsafe markdown link protocols during sanitization', () => {
    render(<MarkdownBlock content={'[bad](javascript:alert(1)) and [good](https://example.com/docs)'} />);

    expect(screen.queryByRole('link', { name: 'bad' })).toBeNull();
    expect(screen.getByRole('link', { name: 'good' }).getAttribute('href')).toBe('https://example.com/docs');
  });

  it('strips control-character-obfuscated protocols during sanitization', () => {
    // A literal Tab/newline breaks naive protocol detection, yet browsers strip
    // those characters from a URL and then execute the underlying scheme. The
    // sanitizer must reject such hrefs instead of force-keeping them.
    // Regression guard: `java&#9;script:` previously survived into the DOM.
    render(
      <MarkdownBlock
        content={[
          '[tabjs](java&#9;script:alert(1))',
          '',
          '[newlinejs](java&#10;script:alert(2))',
          '',
          '[tabdata](da&#9;ta:text/html,x)',
          '',
          '[good](https://example.com/docs)',
        ].join('\n')}
      />,
    );

    expect(screen.queryByRole('link', { name: 'tabjs' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'newlinejs' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'tabdata' })).toBeNull();

    // Defense-in-depth: a legitimate file/URL href never contains C0 control
    // characters. Their presence means a control-char-obfuscated scheme slipped
    // through (browsers strip such chars and then execute the underlying scheme).
    document.querySelectorAll('a[href]').forEach((anchor) => {
      const href = anchor.getAttribute('href') ?? '';
      const hasControlChar = href.split('').some((ch) => ch.charCodeAt(0) < 0x20);
      expect(hasControlChar).toBe(false);
    });

    expect(screen.getByRole('link', { name: 'good' }).getAttribute('href')).toBe(
      'https://example.com/docs',
    );
  });

  it('allows file: markdown links and routes them to openFile', () => {
    render(
      <MarkdownBlock
        content={'[click](https://example.com/docs) and [local](file:///tmp/demo.txt)'}
      />,
    );

    const fileLink = screen.getByRole('link', { name: 'local' });
    expect(fileLink.getAttribute('href')).toBe('file:///tmp/demo.txt');
    expect(fileLink.classList.contains('file-link')).toBe(true);

    const httpsLink = screen.getByRole('link', { name: 'click' });
    expect(httpsLink.getAttribute('href')).toBe('https://example.com/docs');

    fireEvent.click(fileLink);
    expect(bridgeMocks.openFile).toHaveBeenCalledWith('file:///tmp/demo.txt');

    fireEvent.click(httpsLink);
    expect(bridgeMocks.openBrowser).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('opens markdown posix links with spaces and umlauts', () => {
    render(
      <MarkdownBlock
        content={[
          '[spaced](/Users/demo/my%20file.ts)',
          '',
          '[umlaut](/Users/demo/%C3%BCber.txt)',
          '',
          '[angle bracket](</Users/demo/with spaces/über.txt>)',
        ].join('\n')}
      />,
    );

    fireEvent.click(screen.getByRole('link', { name: 'spaced' }));
    fireEvent.click(screen.getByRole('link', { name: 'umlaut' }));
    fireEvent.click(screen.getByRole('link', { name: 'angle bracket' }));

    expect(bridgeMocks.openFile).toHaveBeenNthCalledWith(1, '/Users/demo/my%20file.ts');
    expect(bridgeMocks.openFile).toHaveBeenNthCalledWith(2, '/Users/demo/%C3%BCber.txt');
    expect(bridgeMocks.openFile).toHaveBeenNthCalledWith(3, '/Users/demo/with%20spaces/%C3%BCber.txt');
  });

  it('renders windows, posix, and explicit relative paths as file links', () => {
    render(
      <MarkdownBlock
        content={[
          'Windows C:\\repo\\src\\Main.java',
          '',
          'POSIX /home/user/project/src/main.ts',
          '',
          'Relative ./foo.ts and ../shared/utils.ts',
        ].join('\n')}
      />,
    );

    expect(screen.getByRole('link', { name: 'C:\\repo\\src\\Main.java' }).getAttribute('data-linkify')).toBe('file');
    expect(screen.getByRole('link', { name: '/home/user/project/src/main.ts' }).getAttribute('data-linkify')).toBe('file');
    expect(screen.getByRole('link', { name: './foo.ts' }).getAttribute('data-linkify')).toBe('file');
    expect(screen.getByRole('link', { name: '../shared/utils.ts' }).getAttribute('data-linkify')).toBe('file');
  });

  it('dispatches clicks to the correct bridge helpers', () => {
    setLinkifyCapabilities({ classNavigationEnabled: true });

    render(
      <MarkdownBlock
        content={[
          'Open src/components/App.tsx',
          '',
          'See com.github.claudecodegui.handler.file.OpenFileHandler',
          '',
          'Visit https://example.com/docs',
        ].join('\n')}
      />
    );

    fireEvent.click(screen.getByRole('link', { name: 'src/components/App.tsx' }));
    fireEvent.click(
      screen.getByRole('link', {
        name: 'com.github.claudecodegui.handler.file.OpenFileHandler',
      }),
    );
    fireEvent.click(screen.getByRole('link', { name: 'https://example.com/docs' }));

    expect(bridgeMocks.openFile).toHaveBeenCalledWith('src/components/App.tsx');
    expect(bridgeMocks.openClass).toHaveBeenCalledWith(
      'com.github.claudecodegui.handler.file.OpenFileHandler',
    );
    expect(bridgeMocks.openBrowser).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('loads project images through the IDE once the streaming tail settles', () => {
    const send = bridgeMocks.sendBridgeEvent.mockClear().mockReturnValue(true);
    const content = '![实际预览](build/reports/chat-text/dark.png)';
    const { container, rerender } = render(<MarkdownBlock content={content} isStreaming />);
    rerender(<MarkdownBlock content={`${content} `} isStreaming />);
    expect(send).not.toHaveBeenCalled();
    rerender(<MarkdownBlock content={content} />);
    const [event, payload] = send.mock.calls[0];
    expect(event).toBe('preview_local_image');
    const { requestId, path } = JSON.parse(payload);
    expect(path).toBe('build/reports/chat-text/dark.png');
    expect(container.querySelector('img[src]')).toBeNull();
    const src = 'data:image/png;base64,AA==';
    act(() => { window.dispatchEvent(new CustomEvent('java-local-image-preview', { detail: { requestId, src } })); });
    expect(send).toHaveBeenCalledTimes(1);
    const image = container.querySelector('img')!;
    expect(image.getAttribute('src')).toBe(src);
    expect(image.alt).toBe('实际预览');
    fireEvent.click(image);
    expect(screen.getByRole('dialog').querySelector('img')?.getAttribute('src')).toBe(src);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('discards stale replies, decodes paths once and leaves unavailable images as readable links', () => {
    const send = bridgeMocks.sendBridgeEvent.mockClear().mockReturnValue(true);
    const { container, rerender } = render(<MarkdownBlock content="![旧图](./a%20%2B%20%2520.png)" />);
    rerender(<MarkdownBlock content="![新图](file:///tmp/new%20image.png)" />);
    const replies = send.mock.calls.map(([, json]) => JSON.parse(json));
    expect(replies.map(r => r.path)).toEqual(['./a + %20.png', 'file:///tmp/new%20image.png']);
    act(() => {
      window.dispatchEvent(new CustomEvent('java-local-image-preview', {
        detail: { requestId: replies[0].requestId, src: 'data:image/png;base64,AA==' },
      }));
      window.dispatchEvent(new CustomEvent('java-local-image-preview', { detail: { requestId: replies[1].requestId } }));
    });
    expect(container.querySelector('img')).toBeNull();
    fireEvent.click(screen.getByText('新图'));
    expect(bridgeMocks.openFile).toHaveBeenCalledWith('file:///tmp/new%20image.png');
  });

  it('keeps remote and embedded Markdown images off the local file bridge', () => {
    const send = bridgeMocks.sendBridgeEvent.mockClear().mockReturnValue(true);
    const { container } = render(<MarkdownBlock content="![a](https://example.org/a.png) ![b](data:image/png;base64,AA==) ![c](//example.org/c.png)" />);
    expect(send).not.toHaveBeenCalled();
    expect(container.querySelectorAll('img[src]')).toHaveLength(3);
  });

  it('previews a linked image without letting the link navigate the webview', () => {
    const { container } = render(
      <MarkdownBlock content="[![build](https://example.com/badge.png)](https://example.com/repo)" />
    );

    const image = container.querySelector('a img');
    expect(image).not.toBeNull();
    const defaultAllowed = fireEvent.click(image!);

    expect(defaultAllowed).toBe(false);
    const preview = screen.getByRole('dialog', { name: 'chat.imagePreview' });
    expect(container.contains(preview)).toBe(false);
    const fullImage = preview.querySelector('img')!;
    expect(fullImage.getAttribute('src')).toBe(image!.getAttribute('src'));
    fireEvent.click(fullImage);
    expect(screen.getByRole('dialog')).toBe(preview);
    fireEvent.click(preview);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bridgeMocks.openBrowser).not.toHaveBeenCalled();
  });

  it('strips system-internal XML tags (context, commit_analysis, etc.)', () => {
    render(
      <MarkdownBlock
        content={
          'Before\n\n<context>internal system data\nshould be removed</context>\n\nAfter'
        }
      />,
    );

    const container = document.querySelector('.markdown-content')!;
    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('After');
    expect(container.textContent).not.toContain('internal system data');
    expect(container.innerHTML).not.toContain('<context>');
  });

  it('escapes unknown XML tags as literal text', () => {
    render(
      <MarkdownBlock
        content={'Analysis:\n\n<thinking>this should be literal</thinking>\n\nDone'}
      />,
    );

    const container = document.querySelector('.markdown-content')!;
    expect(container.textContent).toContain('<thinking>');
    expect(container.textContent).toContain('this should be literal');
    expect(container.textContent).toContain('</thinking>');
    // The tag should NOT exist as a DOM element
    expect(container.querySelector('thinking')).toBeNull();
  });

  it('preserves XML tags inside code fences', () => {
    render(
      <MarkdownBlock
        content={'Example:\n\n```xml\n<context>keep this</context>\n```\n\nOutside'}
      />,
    );

    const codeBlock = document.querySelector('pre code')!;
    expect(codeBlock.textContent).toContain('<context>keep this</context>');
  });

  it('escapes self-closing XML tags', () => {
    render(<MarkdownBlock content={'Use <br/> or <item attr="val"/> here'} />);

    const container = document.querySelector('.markdown-content')!;
    expect(container.querySelector('br')).toBeNull();
    expect(container.querySelector('item')).toBeNull();
  });

  it('shows links during streaming and keeps final rendering consistent', () => {
    setLinkifyCapabilities({ classNavigationEnabled: true });

    const content = [
      'Reading src/App.tsx',
      '',
      'Class com.github.claudecodegui.handler.file.OpenFileHandler',
      '',
      'Docs https://example.com/docs',
    ].join('\n');

    const { rerender } = render(<MarkdownBlock content={content} isStreaming />);

    expect(screen.getByRole('link', { name: 'src/App.tsx' })).toBeTruthy();
    expect(
      screen.getByRole('link', {
        name: 'com.github.claudecodegui.handler.file.OpenFileHandler',
      }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'https://example.com/docs' })).toBeTruthy();

    rerender(<MarkdownBlock content={content} isStreaming={false} />);

    expect(screen.getByRole('link', { name: 'src/App.tsx' })).toBeTruthy();
    expect(
      screen.getByRole('link', {
        name: 'com.github.claudecodegui.handler.file.OpenFileHandler',
      }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'https://example.com/docs' })).toBeTruthy();
  });

  it('falls back to the link href when tooltip resolution returns null', () => {
    // Backend cannot produce a display path (e.g. no project root,
    // canonicalization failure). The tooltip should still show the user where
    // the link points — fall back to the raw href text.
    const absolutePath = '/home/user/project/src/main.ts';
    bridgeMocks.resolveFilePathWithCallback.mockImplementation((_path: string, callback: (result: string | null) => void) => {
      callback(null);
    });

    render(<MarkdownBlock content={`Open ${absolutePath}`} />);

    fireEvent.mouseOver(screen.getByRole('link', { name: absolutePath }), {
      clientX: 10,
      clientY: 10,
    });

    expect(document.querySelector('.file-link-tooltip')?.textContent).toBe(absolutePath);
  });

  it('shows the resolved tooltip text when backend returns a path', () => {
    bridgeMocks.resolveFilePathWithCallback.mockImplementation((_path: string, callback: (result: string | null) => void) => {
      callback('src/main.ts');
    });

    render(<MarkdownBlock content={'Open /home/user/project/src/main.ts'} />);

    fireEvent.mouseOver(screen.getByRole('link', { name: '/home/user/project/src/main.ts' }), {
      clientX: 10,
      clientY: 10,
    });

    expect(document.querySelector('.file-link-tooltip')?.textContent).toBe('src/main.ts');
  });

  it('renders inline code with XML tags consistently across streaming and non-streaming', () => {
    const content = 'Use `<div>` and `<custom-tag>` here';

    // Test streaming path
    const { rerender } = render(<MarkdownBlock content={content} isStreaming />);

    const streamingCodeElements = document.querySelectorAll('code');
    expect(streamingCodeElements.length).toBe(2);

    // Both should display the tag as literal text <div> and <custom-tag>
    expect(streamingCodeElements[0].textContent).toBe('<div>');
    expect(streamingCodeElements[1].textContent).toBe('<custom-tag>');

    // No actual DOM elements should exist for these tags
    expect(document.querySelector('div.custom-tag')).toBeNull();
    expect(document.querySelector('custom-tag')).toBeNull();

    // Test non-streaming path
    rerender(<MarkdownBlock content={content} isStreaming={false} />);

    const nonStreamingCodeElements = document.querySelectorAll('code');
    expect(nonStreamingCodeElements.length).toBe(2);

    // Should match streaming output exactly
    expect(nonStreamingCodeElements[0].textContent).toBe('<div>');
    expect(nonStreamingCodeElements[1].textContent).toBe('<custom-tag>');
  });

  // Based on real conversation from session JSONL
  it('renders multi-paragraph content with code blocks correctly', () => {
    const realContent = [
      '这是一个很好的调查方向。让我深入分析这个问题，同时涉及 Claude CLI 源码和插件的处理逻辑。',
      '',
      '先并行调查几个关键区域：',
    ].join('\n');

    render(<MarkdownBlock content={realContent} />);

    const container = document.querySelector('.markdown-content')!;
    expect(container.textContent).toContain('这是一个很好的调查方向');
    expect(container.textContent).toContain('先并行调查几个关键区域');
  });

  it('strips command-message XML tags from skill prompts', () => {
    // Real message format from JSONL: command-message wrapper
    const content = [
      'Before text',
      '',
      '<command-message>opsx:explore</command-message>',
      '<command-name>/opsx:explore</command-name>',
      '<command-args>investigate the bug</command-args>',
      '',
      'After text',
    ].join('\n');

    render(<MarkdownBlock content={content} />);

    const container = document.querySelector('.markdown-content')!;
    // Command tags should be escaped as literal text, not parsed as DOM
    expect(container.querySelector('command-message')).toBeNull();
    expect(container.querySelector('command-name')).toBeNull();
  });

  it('handles inline code with file paths and preserves content during streaming transition', () => {
    // Real content pattern from JSONL: file paths in inline code
    const content = [
      'The file `E:/project/ClaudeCodeRev/src/commands/compact/compact.ts` contains the handler.',
      '',
      'Also see `src/services/compact/compact.ts` for the service.',
    ].join('\n');

    const { rerender } = render(<MarkdownBlock content={content} isStreaming />);

    // Streaming: inline code should contain the full path
    const streamingCodes = document.querySelectorAll('code');
    expect(streamingCodes[0].textContent).toBe('E:/project/ClaudeCodeRev/src/commands/compact/compact.ts');
    expect(streamingCodes[1].textContent).toBe('src/services/compact/compact.ts');

    // Transition to non-streaming
    rerender(<MarkdownBlock content={content} isStreaming={false} />);

    const finalCodes = document.querySelectorAll('code');
    expect(finalCodes[0].textContent).toBe('E:/project/ClaudeCodeRev/src/commands/compact/compact.ts');
    expect(finalCodes[1].textContent).toBe('src/services/compact/compact.ts');
  });

  it('handles complex markdown with nested structures', () => {
    // Complex content from real conversation: headings, lists, code blocks
    const complexContent = [
      '## Detailed Report: `/compact` Command Implementation',
      '',
      '### 1. Command Definition and Entry Points',
      '',
      '**Command Registration:**',
      '- `E:/project/ClaudeCodeRev/src/commands/compact/index.ts`',
      '- Defines the command metadata',
      '',
      '**Command Handler:**',
      '- `compact.ts` contains the `call` function',
      '',
      '```typescript',
      'const command = {',
      '  type: "local",',
      '  name: "compact",',
      '  supportsNonInteractive: true',
      '};',
      '```',
    ].join('\n');

    render(<MarkdownBlock content={complexContent} />);

    // Heading should be rendered
    expect(document.querySelector('h2')).toBeTruthy();
    expect(document.querySelector('h3')).toBeTruthy();

    // List items should be present
    const listItems = document.querySelectorAll('li');
    expect(listItems.length).toBeGreaterThan(0);

    // Code block should preserve content
    const codeBlock = document.querySelector('pre code');
    expect(codeBlock?.textContent).toContain('const command');
    expect(codeBlock?.textContent).toContain('type: "local"');
  });

  it('handles incremental streaming with partial XML tags without DOM corruption', () => {
    // Simulates SSE incremental updates where XML tags arrive in fragments
    // Critical: during streaming, content may pause mid-tag (e.g. "<command-")
    // and the renderer must not parse incomplete tags as real DOM.
    const chunks = [
      'Here is the code: `<command-',
      'Here is the code: `<command-name>',
      'Here is the code: `<command-name>/compact</command-name>',
      'Here is the code: `<command-name>/compact</command-name>` for compacting.',
    ];

    const { rerender } = render(<MarkdownBlock content={chunks[0]} isStreaming />);

    // Each chunk should render without throwing or creating phantom DOM elements
    chunks.forEach((chunk) => {
      rerender(<MarkdownBlock content={chunk} isStreaming />);

      // No phantom <command-name> DOM element should ever appear
      expect(document.querySelector('command-name')).toBeNull();
    });

    // Final transition to non-streaming should match the last streaming render
    rerender(<MarkdownBlock content={chunks[chunks.length - 1]} isStreaming={false} />);

    const finalCode = document.querySelector('code');
    expect(finalCode?.textContent).toBe('<command-name>/compact</command-name>');
    expect(document.querySelector('command-name')).toBeNull();
  });

  it('preserves inline code with angle brackets from real error messages', () => {
    // Real pattern: error messages with type parameters like <T>
    const content = 'Use `Array<T>` or `Map<string, number>` for generic types.';

    const { rerender } = render(<MarkdownBlock content={content} isStreaming />);

    const streamingCodes = document.querySelectorAll('code');
    expect(streamingCodes[0].textContent).toBe('Array<T>');
    expect(streamingCodes[1].textContent).toBe('Map<string, number>');

    // No actual DOM elements for T or string
    expect(document.querySelector('T')).toBeNull();

    rerender(<MarkdownBlock content={content} isStreaming={false} />);

    const finalCodes = document.querySelectorAll('code');
    expect(finalCodes[0].textContent).toBe('Array<T>');
    expect(finalCodes[1].textContent).toBe('Map<string, number>');
  });

  it('renders tables and lists fully during streaming, identical to final output', () => {
    // Regression: the old lightweight streaming renderer knew no tables/lists,
    // so a streamed table showed as raw pipe text until the stream ended.
    const content = [
      '| # | Mechanism | Note |',
      '|---|---|---|',
      '| 1 | Page generation | injected by Java |',
      '| 2 | Load kinds | INITIAL_LOAD |',
      '',
      '- first item',
      '- second item with **bold**',
      '',
      'Closing paragraph.',
    ].join('\n');

    const { rerender } = render(<MarkdownBlock content={content} isStreaming />);

    // Table and list render immediately, mid-stream
    expect(document.querySelector('table')).toBeTruthy();
    expect(document.querySelectorAll('tbody tr').length).toBe(2);
    expect(document.querySelectorAll('li').length).toBe(2);
    expect(document.querySelector('li strong')?.textContent).toBe('bold');

    const streamingHtml = document.querySelector('.markdown-content')!.innerHTML;

    rerender(<MarkdownBlock content={content} isStreaming={false} />);

    // Single pipeline: streaming and final HTML are identical by construction
    expect(document.querySelector('.markdown-content')!.innerHTML).toBe(streamingHtml);
  });

  it('renders a partial table mid-stream without breaking once completed', () => {
    // Header row alone is not yet a table — marked renders it as a paragraph;
    // once the delimiter row arrives the block flips to a real table.
    const { rerender } = render(
      <MarkdownBlock content={'| a | b |'} isStreaming />,
    );
    expect(document.querySelector('table')).toBeNull();

    rerender(
      <MarkdownBlock content={'| a | b |\n|---|---|\n| 1 | 2 |'} isStreaming />,
    );
    expect(document.querySelector('table')).toBeTruthy();
    expect(document.querySelectorAll('td').length).toBe(2);
  });

  it('renders an unclosed code fence as a live code block during streaming', () => {
    const { rerender } = render(
      <MarkdownBlock content={'Before\n\n```ts\nconst a = 1;'} isStreaming />,
    );

    const code = document.querySelector('pre code');
    expect(code?.className).toContain('language-ts');
    expect(code?.textContent).toContain('const a = 1;');

    // Prose before the fence is its own stable block
    expect(document.querySelector('.md-block > p')?.textContent).toBe('Before');

    // Closing the fence keeps the rendered output stable
    const htmlBefore = document.querySelector('.markdown-content')!.innerHTML;
    rerender(
      <MarkdownBlock content={'Before\n\n```ts\nconst a = 1;\n```'} isStreaming />,
    );
    expect(document.querySelector('.markdown-content')!.innerHTML).toBe(htmlBefore);
  });

  it('never rewrites stable blocks while streaming appends tokens', () => {
    // Block-level memoization: earlier blocks keep their DOM nodes untouched
    // across streaming deltas — only the tail block is re-rendered.
    const { rerender } = render(
      <MarkdownBlock content={'Stable paragraph one.\n\nGrowing tail'} isStreaming />,
    );

    const stableBlock = document.querySelector('.md-block')!;
    const stableParagraph = stableBlock.querySelector('p')!;

    rerender(
      <MarkdownBlock
        content={'Stable paragraph one.\n\nGrowing tail with more tokens'}
        isStreaming
      />,
    );

    // Same DOM node — React never touched the memoized stable block
    expect(document.querySelector('.md-block')).toBe(stableBlock);
    expect(document.querySelector('.md-block > p')).toBe(stableParagraph);
    expect(document.querySelectorAll('.md-block').length).toBe(2);
    expect(document.querySelectorAll('.md-block')[1].textContent).toContain(
      'more tokens',
    );
  });

  it('does not split blocks inside display math containing blank lines', () => {
    const content = [
      'Intro.',
      '',
      '$$',
      'F(T) \\approx S_0',
      '',
      '+ \\exp(x)',
      '$$',
      '',
      'Outro.',
    ].join('\n');

    render(<MarkdownBlock content={content} />);

    expect(document.querySelector('.katex-display')).toBeTruthy();
    const paragraphs = document.querySelectorAll('.md-block > p');
    expect(paragraphs[0].textContent).toBe('Intro.');
    expect(paragraphs[paragraphs.length - 1].textContent).toBe('Outro.');
  });

  it('syntax-highlights Dart fences and the flutter alias', () => {
    // Dart is Flutter's language, so both tags should reach the dart grammar
    // instead of falling back to plain text.
    const snippet = [
      'class Counter extends StatelessWidget {',
      '  const Counter({super.key, required this.count});',
      '  final int count;',
      '}',
    ].join('\n');

    const view = render(
      <MarkdownBlock content={'```dart\n' + snippet + '\n```'} />,
    );
    const dartCode = view.container.querySelector('pre code');
    expect(dartCode?.className).toContain('language-dart');
    expect(dartCode?.querySelectorAll('.hljs-keyword').length).toBeGreaterThan(0);
    expect(dartCode?.textContent).toContain('StatelessWidget');

    view.rerender(<MarkdownBlock content={'```flutter\n' + snippet + '\n```'} />);
    const flutterCode = view.container.querySelector('pre code');
    expect(flutterCode?.className).toContain('language-flutter');
    expect(flutterCode?.querySelectorAll('.hljs-keyword').length).toBeGreaterThan(0);
  });

  it('renders fenced code blocks indented under list items', () => {
    // Issue #2046: a fence indented 4+ spaces under a list item used to be split
    // into its own block, miss the 0-3 space fence rule, and render as an
    // indented code block with visible backticks and escaped generics.
    const ordered = [
      '1. Step one:',
      '',
      '    ```dart',
      '    List<Widget> items = <Widget>[];',
      '    Map<String, int> m = {};',
      '    ```',
      '',
      '2. Step two',
    ].join('\n');

    const view = render(<MarkdownBlock content={ordered} />);
    const code = view.container.querySelector('pre code');
    expect(code?.className).toContain('language-dart');
    expect(code?.querySelectorAll('span[class*="hljs-"]').length).toBeGreaterThan(0);
    expect(code?.textContent).toContain('List<Widget> items = <Widget>[];');
    expect(code?.textContent).not.toContain('```');
    // The block belongs to the list item that owns it, not to the document root.
    expect(view.container.querySelector('ol > li pre code')).not.toBeNull();

    const unordered = [
      '- Step one:',
      '',
      '    ```dart',
      '    final items = <Widget>[];',
      '    ```',
    ].join('\n');

    view.rerender(<MarkdownBlock content={unordered} />);
    const unorderedCode = view.container.querySelector('pre code');
    expect(unorderedCode?.className).toContain('language-dart');
    expect(unorderedCode?.textContent).toContain('final items = <Widget>[];');
    expect(unorderedCode?.textContent).not.toContain('```');
    expect(view.container.querySelector('ul > li pre code')).not.toBeNull();

    // While the fence is still open the tail must not leak backticks either.
    view.rerender(
      <MarkdownBlock content={'- Step one:\n\n    ```dart\n    final items = <Widget>[];'} isStreaming />,
    );
    const streamingCode = view.container.querySelector('pre code');
    expect(streamingCode?.textContent).toContain('final items = <Widget>[];');
    expect(streamingCode?.textContent).not.toContain('```');
  });

  it('renders a fenced code block nested in a sub-list', () => {
    const nested = [
      '- Parent:',
      '  - Child:',
      '',
      '    ```dart',
      '    final items = <Widget>[];',
      '    ```',
    ].join('\n');

    const view = render(<MarkdownBlock content={nested} />);
    const code = view.container.querySelector('pre code');
    expect(code?.className).toContain('language-dart');
    expect(code?.textContent).toContain('final items = <Widget>[];');
    expect(code?.textContent).not.toContain('```');
    expect(view.container.querySelector('ul ul li pre code')).not.toBeNull();
  });

  it('renders a fence that opens on the list-marker line', () => {
    // The opener follows the marker on the same line, so the scanner must look
    // past "- " before testing for a fence.
    const content = ['- ```dart', '  final items = <Widget>[];', '  ```'].join('\n');

    const view = render(<MarkdownBlock content={content} />);
    const code = view.container.querySelector('li pre code');
    expect(code?.className).toContain('language-dart');
    expect(code?.textContent).toContain('final items = <Widget>[];');
    expect(code?.textContent).not.toContain('```');

    view.rerender(<MarkdownBlock content={'- ```dart\n  final items = <Widget>[];'} isStreaming />);
    const streamingCode = view.container.querySelector('li pre code');
    expect(streamingCode?.textContent).toContain('final items = <Widget>[];');
    expect(streamingCode?.textContent).not.toContain('```');
  });

  it('renders a fence nested four list levels deep', () => {
    const content = [
      '- Level one:',
      '  - Level two:',
      '    - Level three:',
      '      - Level four:',
      '',
      '        ```dart',
      '        final items = <Widget>[];',
      '        ```',
    ].join('\n');

    const view = render(<MarkdownBlock content={content} />);
    const code = view.container.querySelector('pre code');
    expect(code?.className).toContain('language-dart');
    expect(code?.textContent).toContain('final items = <Widget>[];');
    expect(code?.textContent).not.toContain('```');
    expect(view.container.querySelector('ul ul ul ul li pre code')).not.toBeNull();
  });

  it('renders a tab-indented fence inside a list item', () => {
    const content = ['- Step:', '', '\t```dart', '\tfinal items = <Widget>[];', '\t```'].join('\n');

    const view = render(<MarkdownBlock content={content} />);
    const code = view.container.querySelector('li pre code');
    expect(code?.className).toContain('language-dart');
    expect(code?.textContent).toContain('final items = <Widget>[];');
    expect(code?.textContent).not.toContain('```');
  });

  it('keeps a fence inside its list item after a lazy continuation line', () => {
    // An unindented paragraph line still belongs to the item; dropping the list
    // state there moved the following fence out of the item.
    const content = [
      '- Step one',
      'lazy continuation',
      '',
      '  ```dart',
      '  final items = <Widget>[];',
      '  ```',
    ].join('\n');

    const view = render(<MarkdownBlock content={content} />);
    const code = view.container.querySelector('li pre code');
    expect(code?.className).toContain('language-dart');
    expect(code?.textContent).toContain('final items = <Widget>[];');
    expect(code?.textContent).not.toContain('```');
  });

  it('does not double-escape an indented code block', () => {
    // Five spaces after the marker put four spaces past the item's content
    // column: CommonMark (and marked) parse that as an indented code block.
    // The escape pass must leave it to marked, which escapes the tags once.
    const content = [
      '-     ```dart',
      '      final items = <Widget>[];',
      '      ```',
    ].join('\n');

    const view = render(<MarkdownBlock content={content} />);
    const code = view.container.querySelector('li pre code');
    expect(code?.textContent).toContain('final items = <Widget>[];');
    expect(code?.textContent).not.toContain('&lt;Widget&gt;');
  });

  it('keeps a fence owned by an outer item in its list after a deeper sub-item', () => {
    // The blank line is inside "1. Step" even though the fence is shallower
    // than "- sub"; splitting there renders the fence as indented code.
    const content = ['1. Step', '    - sub', '', '    ```bash', '    npm i <pkg>', '    ```'].join('\n');

    const view = render(<MarkdownBlock content={content} />);
    const code = view.container.querySelector('pre code');
    expect(code?.className).toContain('language-bash');
    expect(code?.textContent).toContain('npm i <pkg>');
    expect(code?.textContent).not.toContain('```');
    expect(code?.closest('li')?.parentElement?.tagName).toBe('OL');
  });

  it('does not flash an empty code block below a list item while its fence streams', () => {
    // The temporary closing fence must sit inside the item; at column 0 marked
    // ends the item there and opens a second, empty fence.
    const view = render(
      <MarkdownBlock content={'- Step one:\n\n    ```dart\n    final items = <Widget>[];'} isStreaming />,
    );
    expect(view.container.querySelectorAll('pre')).toHaveLength(1);

    view.rerender(<MarkdownBlock content={'- ```dart\n  final items = <Widget>[];'} isStreaming />);
    expect(view.container.querySelectorAll('pre')).toHaveLength(1);
  });

  it('copies the latest code of a fence nested in a list before highlighting catches up', async () => {
    vi.useFakeTimers();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const view = render(<MarkdownBlock content={'- Step\n\n  ```unknown\n  first'} isStreaming />);
    view.rerender(<MarkdownBlock content={'- Step\n\n  ```unknown\n  first\n  latest'} isStreaming />);
    fireEvent.click(view.container.querySelector('.copy-code-btn') as HTMLElement);
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith('first\nlatest\n');
  });

  it('copies the right block when a tag line precedes fences nested in a list', async () => {
    // Raw "<Widget>" alone on a line opens an HTML block that swallows the first
    // fence; the copy lookup must lex the escaped text the renderer parses.
    vi.useFakeTimers();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const content = '- <Widget>\n  ```dart\n  A\n  ```\n\n  ```dart\n  B';
    const view = render(<MarkdownBlock content={content} isStreaming />);
    view.rerender(<MarkdownBlock content={`${content}\n  B2`} isStreaming />);
    const buttons = view.container.querySelectorAll('.copy-code-btn');
    fireEvent.click(buttons[0] as HTMLElement);
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith('A\n');
    fireEvent.click(buttons[1] as HTMLElement);
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith('B\nB2\n');
  });

  it('ends a list at a heading, quote or rule instead of reading it as a lazy line', () => {
    // marked ends the item at these lines, so the 4-space line below is indented
    // code that marked escapes once; a list kept open escaped it as prose first.
    for (const breaker of ['---', '# Heading', '> quote']) {
      const view = render(
        <MarkdownBlock content={`- Option A\n  - fast\n${breaker}\n\n  Then run:\n\n    cat <file>`} />,
      );
      expect(view.container.querySelector('pre code')?.textContent).toContain('cat <file>');
      view.unmount();
    }

    const single = render(<MarkdownBlock content={'- a\n# Heading\n\n  intro\n\n    <Widget>'} />);
    expect(single.container.querySelector('pre code')?.textContent).toContain('<Widget>');
  });

  it('lets each block follow the text direction and keeps code LTR', () => {
    // Issue #2122: the chat had no base direction, so RTL paragraphs (Persian,
    // Arabic, Hebrew) aligned and punctuated like LTR text. Each top-level
    // block decides its own direction; code must stay LTR inside RTL messages.
    const view = render(
      <MarkdownBlock content={'سلام دنیا\n\n```ts\nconst x = 1;\n```'} />,
    );

    const blocks = Array.from(view.container.querySelectorAll('.md-block'));
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block.getAttribute('dir')).toBe('auto');
    }
    expect(view.container.querySelector('pre')?.getAttribute('dir')).toBe('ltr');
  });

  it('marks inline code and math LTR so they do not decide the block direction', () => {
    // dir="auto" skips only descendants that carry their own dir attribute; CSS
    // direction does not count. Without it this Persian sentence is laid out LTR
    // because its first strong character is the "n" of `npm`.
    const view = render(
      <MarkdownBlock content={'`npm install` را اجرا کنید و $a - b$ را ببینید.'} />,
    );

    expect(view.container.querySelector('code')?.getAttribute('dir')).toBe('ltr');
    expect(view.container.querySelector('.katex')?.getAttribute('dir')).toBe('ltr');
  });
});
