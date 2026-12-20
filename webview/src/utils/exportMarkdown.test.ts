import { afterEach, expect, it, vi } from 'vitest';
import { downloadJSON } from './exportMarkdown';

const content = JSON.stringify({ messages: ['中文🙂', 'second'] }, null, 2);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('sends one save request without also triggering a browser download', () => {
  const send = vi.fn();
  vi.stubGlobal('sendToJava', send);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  downloadJSON(content, 'history.json');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith('save_json:' + JSON.stringify({ content, filename: 'history.json' }));
  expect(click).not.toHaveBeenCalled();
});

it('downloads one UTF-8 blob without a bridge and releases the temporary link', async () => {
  vi.stubGlobal('sendToJava', undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:history');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.isConnected).toBe(true);
    expect(this.download).toBe('history.json');
    expect(this.href).toBe('blob:history');
  });
  downloadJSON(content, 'history');
  expect(click).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
  expect(await (create.mock.calls[0][0] as Blob).text()).toBe(content);
  expect(revoke).toHaveBeenCalledWith('blob:history');
  expect(document.querySelector('a[download="history.json"]')).toBeNull();
});
