import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import GenericToolBlock from './GenericToolBlock';

const hookMocks = vi.hoisted(() => ({
  useResolvedFileLinkTooltip: vi.fn(),
  openFile: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../../hooks/useIsToolDenied', () => ({
  useIsToolDenied: () => false,
}));

vi.mock('../../utils/bridge', () => ({
  openFile: hookMocks.openFile,
}));

vi.mock('../../hooks/useResolvedFileLinkTooltip', () => ({
  useResolvedFileLinkTooltip: hookMocks.useResolvedFileLinkTooltip,
}));

describe('GenericToolBlock', () => {
  it.each(['functions.write_stdin', 'exec'])('hides polling even outside the main message renderer: %s', name => {
    const { container } = render(<GenericToolBlock name={name}
      input={{ patch: 'text(await tools.write_stdin({session_id:1,chars:""}));' }} />);
    expect(container.querySelector('.task-container')).toBeNull();
  });
  beforeEach(() => {
    hookMocks.useResolvedFileLinkTooltip.mockReset();
    hookMocks.useResolvedFileLinkTooltip.mockReturnValue({});
    hookMocks.openFile.mockReset();
  });

  it('shows the wrapper error output when details are expanded', () => {
    const error = 'Script failed\napply_patch verification failed: Failed to find expected lines';
    const { container } = render(<GenericToolBlock name="exec" input={{ patch: 'Mixed script input' }}
      result={{ type: 'tool_result', is_error: true, content: error }} />);
    fireEvent.click(container.querySelector('.task-header')!);
    expect(screen.getByText('subagent.process.result')).toBeTruthy();
    expect(screen.getByText(/apply_patch verification failed/)).toBeTruthy();
    expect(container.querySelector('.tool-status-indicator.error')).toBeTruthy();
  });

  it('does not present a local Promise computation as a tool card', () => {
    const code = 'Promise.resolve(ALL_TOOLS.filter(tool => /jetbrains/i.test(tool.name)))';
    const { container } = render(<GenericToolBlock name="Promise.resolve" input={{ code }}
      result={{ type: 'tool_result', is_error: false, content: '[]' }} />);
    expect(container.querySelector('.task-container')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('shows text from typed native results without dumping image data as text', () => {
    const { container } = render(<GenericToolBlock name="inspect" input={{}}
      result={{ type: 'tool_result', content: [{ type: 'text', text: 'Native tool output' },
        { type: 'image', source: { type: 'url', url: 'data:image/png;base64,fixture' } }] }} />);
    fireEvent.click(container.querySelector('.task-header')!);
    expect(screen.getByText('Native tool output')).toBeTruthy();
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(container.querySelector('.task-field-content')?.textContent).not.toContain('base64');
  });

  it('keeps typed resource-only MCP results inspectable in expanded details', () => {
    const content = [{ type: 'resource', resource: { uri: 'fixture://sample', text: 'Embedded receipt' } },
      { type: 'resource_link', uri: 'fixture://linked', name: 'Linked receipt' }];
    const { container } = render(<GenericToolBlock name="read_resource" input={{}}
      result={{ type: 'tool_result', content }} />);
    fireEvent.click(container.querySelector('.task-header')!);
    expect(container.querySelector('.task-details-accordion')?.textContent).toContain('fixture://sample');
    expect(container.querySelector('.task-details-accordion')?.textContent).toContain('Embedded receipt');
    expect(container.querySelector('.task-details-accordion')?.textContent).toContain('fixture://linked');
    expect(container.querySelector('.tool-status-indicator.completed')).toBeTruthy();
  });

  it('keeps search-style tools expandable without showing a chevron icon', () => {
    const { container } = render(
      <GenericToolBlock
        name="glob"
        input={{
          pattern: 'session',
          path: '/tmp',
          case_sensitive: true,
        }}
      />,
    );

    expect(container.querySelector('.tool-chevron')).toBeNull();
    expect(container.querySelector('.task-details-accordion')?.classList.contains('expanded')).toBe(false);

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);

    expect(container.querySelector('.task-details-accordion')?.classList.contains('expanded')).toBe(true);
    expect(screen.getByText('case_sensitive')).toBeTruthy();
    expect(screen.getByText('true')).toBeTruthy();
  });

  it('keeps other expandable generic tools clickable without showing a chevron icon', () => {
    const { container } = render(
      <GenericToolBlock
        name="webfetch"
        input={{
          url: 'https://example.com',
          prompt: 'Summarize this page',
        }}
      />,
    );

    expect(container.querySelector('.tool-chevron')).toBeNull();

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);

    expect(container.querySelector('.task-details-accordion')?.classList.contains('expanded')).toBe(true);
    expect(screen.getByText('prompt')).toBeTruthy();
    expect(screen.getByText('Summarize this page')).toBeTruthy();
  });

  it('configures each apply_patch file link independently', () => {
    render(
      <GenericToolBlock
        name="apply_patch"
        input={{
          input: [
            '*** Begin Patch',
            '*** Update File: webview/src/App.tsx',
            '@@',
            '*** Update File: webview/src/main.tsx',
            '@@',
            '*** End Patch',
          ].join('\n'),
        }}
      />,
    );

    expect(hookMocks.useResolvedFileLinkTooltip).toHaveBeenCalledWith('webview/src/App.tsx', 'webview/src/App.tsx');
    expect(hookMocks.useResolvedFileLinkTooltip).toHaveBeenCalledWith('webview/src/main.tsx', 'webview/src/main.tsx');
  });

  it('passes absolute apply_patch paths through to the tooltip', () => {
    const absolutePath = 'C:\\Users\\me\\.ssh\\config';

    render(
      <GenericToolBlock
        name="apply_patch"
        input={{
          input: [
            '*** Begin Patch',
            `*** Update File: ${absolutePath}`,
            '@@',
            '*** End Patch',
          ].join('\n'),
        }}
      />,
    );

    // Local IDE plugin — absolute paths are not sensitive. Pass the path as
    // both the link target and the fallback display text so the tooltip can
    // still show the user where the link points before the backend resolves.
    expect(hookMocks.useResolvedFileLinkTooltip).toHaveBeenCalledWith(absolutePath, absolutePath);
  });

  it('opens apply_patch file links with the extracted relative path', () => {
    render(
      <GenericToolBlock
        name="apply_patch"
        input={{
          input: [
            '*** Begin Patch',
            '*** Update File: Assets/GameScripts/Foo.cs',
            '@@',
            '*** End Patch',
          ].join('\n'),
        }}
      />,
    );

    fireEvent.click(screen.getByText('Foo.cs'));

    expect(hookMocks.openFile).toHaveBeenCalledWith('Assets/GameScripts/Foo.cs');
  });

  it('caps huge param values instead of dumping them into the DOM', () => {
    const hugeContent = 'x'.repeat(50_000);
    const { container } = render(
      <GenericToolBlock
        name="Write"
        input={{
          file_path: '/tmp/generated.ts',
          content: hugeContent,
        }}
      />,
    );

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);

    const fieldContent = container.querySelector('.task-field-content');
    expect(fieldContent?.textContent?.length).toBeLessThan(4100);
    expect(fieldContent?.textContent?.endsWith('… (+46000 more chars)')).toBe(true);
  });

  it('renders nested tool_result images and makes the card expandable', () => {
    const { container } = render(
      <GenericToolBlock
        name="Read"
        input={{ file_path: '/tmp/screenshot.png' }}
        result={{
          type: 'tool_result',
          tool_use_id: 'toolu_img',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } } as never,
          ],
        }}
      />,
    );

    // Image-count hint in the header even though there are no other params
    expect(container.querySelector('.codicon-file-media')).toBeTruthy();
    expect(container.querySelector('.task-details-accordion')).toBeTruthy();

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);

    const img = container.querySelector('.task-details-accordion img') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.src).toBe('data:image/png;base64,iVBORw0KGgo=');
  });

  it('reads agy PascalCase arguments: the file path becomes the card summary', () => {
    const { container } = render(<GenericToolBlock name="read_file" input={{ Path: '/proj/app.yml' }} />);
    expect(screen.getByText('tools.readFile')).toBeTruthy();
    expect(container.textContent).toContain('app.yml');
  });

  it('shows a task receipt with its action label instead of the raw tool name', () => {
    const { container } = render(<GenericToolBlock name="manage_task" title="Send input"
      input={{ Action: 'send_input', TaskId: 'conv-1/task-58', Input: 'answer' }}
      result={{ type: 'tool_result', content: 'Status: RUNNING' }} />);
    fireEvent.click(screen.getByText('Send input'));
    expect(container.textContent).toContain('Status: RUNNING');
  });

  it('summarizes an agy grep_search by its query without a folder icon and shows the scope on expansion', () => {
    const { container } = render(<GenericToolBlock name="grep_search"
      input={{ SearchDirectory: '/proj/config.d', Query: 'checkstyleMain' }} />);
    const query = screen.getByText('checkstyleMain');
    expect(query.classList.contains('clickable-file')).toBe(false);
    expect(query.querySelector('svg')).toBeNull();
    expect(container.textContent).not.toContain('Query');
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(container.textContent).toContain('/proj/config.d');
    expect(container.textContent).not.toContain('Query');
  });

  it('falls back to the directory summary with folder icon when grep_search has no Query', () => {
    const { container } = render(<GenericToolBlock name="grep_search"
      input={{ SearchDirectory: '/proj/config.d' }} />);
    const summary = container.querySelector('.task-summary-text');
    expect(summary?.textContent).toContain('config.d');
    expect(summary?.querySelector('svg')).toBeTruthy();
  });

  it('retains PascalCase arguments on unrelated tool cards', () => {
    const { container } = render(<GenericToolBlock name="custom_tool"
      input={{ Path: '/proj', Query: 'main', Content: 'snippet' }} />);
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(container.textContent).toContain('Path');
    expect(container.textContent).toContain('Query');
    expect(container.textContent).toContain('Content');
  });

  it('shows the agy web URL as the read_url_content card summary and keeps long URLs in details', () => {
    const shortUrl = 'https://example.com/docs';
    const { container: shortContainer } = render(<GenericToolBlock name="read_url_content"
      input={{ Url: shortUrl }} />);
    expect(shortContainer.textContent).toContain(shortUrl);
    expect(shortContainer.textContent).toContain('tools.webFetch');
    expect(shortContainer.querySelector('.task-details-accordion')).toBeNull();

    const longUrl = `https://example.com/docs/${'segment/'.repeat(12)}page`;
    const { container: longContainer } = render(<GenericToolBlock name="read_url_content"
      input={{ Url: longUrl }} />);
    fireEvent.click(longContainer.querySelector('.task-header') as HTMLElement);
    expect(longContainer.querySelector('.task-details-accordion')?.textContent).toContain(longUrl);
  });

  it('treats empty extensionless agy write_file calls as clickable files instead of directories', () => {
    render(<GenericToolBlock name="write_file" input={{ Path: '/proj/custom-script', Content: '' }} />);
    const fileLink = screen.getByText('custom-script');
    expect(fileLink.classList.contains('clickable-file')).toBe(true);
    fireEvent.click(fileLink);
    expect(hookMocks.openFile).toHaveBeenCalledWith('/proj/custom-script', undefined, undefined);
  });

  it('normalizes prefixed agy tool names for display title and icon', () => {
    const { container } = render(<GenericToolBlock name="tools.run_command" input={{ CommandLine: 'echo hi' }} />);
    expect(screen.getByText('tools.runCommand')).toBeTruthy();
    expect(container.querySelector('.codicon-terminal')).toBeTruthy();
  });
});
