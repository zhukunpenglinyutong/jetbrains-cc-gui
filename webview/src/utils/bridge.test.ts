import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sendBridgeEvent,
  openBrowser,
  openClass,
  openFile,
  showEditableDiff,
  showInteractiveDiff,
  undoFileChanges,
} from './bridge';

describe('bridge navigation helpers', () => {
  beforeEach(() => {
    window.sendToJava = vi.fn();
  });

  it('reports refused, absent, and throwing delivery while accepting legacy void bridges', () => {
    window.sendToJava = vi.fn(() => false);
    expect(sendBridgeEvent('get_hooks')).toBe(false);
    window.sendToJava = undefined;
    expect(sendBridgeEvent('get_hooks')).toBe(false);
    window.sendToJava = vi.fn(() => { throw new Error('page replaced'); });
    expect(sendBridgeEvent('get_hooks')).toBe(false);
    window.sendToJava = vi.fn();
    expect(sendBridgeEvent('get_hooks')).toBe(true);
  });

  it('decodes percent-encoded navigation paths for openFile', () => {
    openFile('/Users/demo/my%20file.ts');
    openFile('/Users/demo/%C3%BCber.txt');
    openFile('file:///Users/demo/my%20file.ts');

    expect(window.sendToJava).toHaveBeenNthCalledWith(1, 'open_file:/Users/demo/my file.ts');
    expect(window.sendToJava).toHaveBeenNthCalledWith(2, 'open_file:/Users/demo/über.txt');
    expect(window.sendToJava).toHaveBeenNthCalledWith(3, 'open_file:/Users/demo/my file.ts');
  });

  it('parses line numbers from normalized navigation paths', () => {
    openFile('/Users/demo/my%20file.ts:42');

    expect(window.sendToJava).toHaveBeenCalledWith('open_file:/Users/demo/my file.ts:42');
  });

  it('preserves literal and percent-encoded plus signs for openFile', () => {
    openFile('src/routes/+page.svelte:12');
    openFile('src/c++/main.cpp');
    openFile('file:///Users/demo/c%2B%2B/main.cpp');

    expect(window.sendToJava).toHaveBeenNthCalledWith(1, 'open_file:src/routes/+page.svelte:12');
    expect(window.sendToJava).toHaveBeenNthCalledWith(2, 'open_file:src/c++/main.cpp');
    expect(window.sendToJava).toHaveBeenNthCalledWith(3, 'open_file:/Users/demo/c++/main.cpp');
  });

  it('allows relative navigation paths for openFile', () => {
    openFile('../shared/utils.ts');
    expect(window.sendToJava).toHaveBeenCalledWith('open_file:../shared/utils.ts');
  });

  it('sends openClass for valid Java FQCN values', () => {
    openClass('com.github.claudecodegui.handler.file.OpenFileHandler');
    expect(window.sendToJava).toHaveBeenCalledWith(
      'open_class:com.github.claudecodegui.handler.file.OpenFileHandler',
    );
  });

  it('shares the same trimmed FQCN validation rules as linkify', () => {
    openClass(' com.github.foo.BarService ');
    openClass('com.github.foo.Outer.Inner');
    openClass('org.junit.jupiter.api');
    openClass('com.github.foo.Bar.baz()');

    expect(window.sendToJava).toHaveBeenNthCalledWith(1, 'open_class:com.github.foo.BarService');
    expect(window.sendToJava).toHaveBeenNthCalledWith(2, 'open_class:com.github.foo.Outer.Inner');
    expect(window.sendToJava).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid Java class expressions', () => {
    openClass('com.github.foo.Bar#baz');
    expect(window.sendToJava).not.toHaveBeenCalled();
  });

  it('keeps traversal guards for mutating file APIs', () => {
    showEditableDiff('../shared/utils.ts', [], 'M');
    showInteractiveDiff('../shared/utils.ts', 'next');
    undoFileChanges('../shared/utils.ts', 'M', []);

    expect(window.sendToJava).not.toHaveBeenCalled();
  });

  it('allows http, https, and mailto protocols for openBrowser', () => {
    openBrowser('https://example.com/docs');
    openBrowser('http://example.com');
    openBrowser('mailto:test@example.com');

    expect(window.sendToJava).toHaveBeenNthCalledWith(1, 'open_browser:https://example.com/docs');
    expect(window.sendToJava).toHaveBeenNthCalledWith(2, 'open_browser:http://example.com');
    expect(window.sendToJava).toHaveBeenNthCalledWith(3, 'open_browser:mailto:test@example.com');
  });

  it('rejects file: and javascript: protocols in openBrowser', () => {
    openBrowser('file:///etc/passwd');
    openBrowser('javascript:alert(1)');

    expect(window.sendToJava).not.toHaveBeenCalled();
  });
});
