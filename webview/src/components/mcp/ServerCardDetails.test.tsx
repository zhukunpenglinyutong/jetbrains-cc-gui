import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { McpServerStatusInfo } from '../../types/mcp';
import { ServerCardDetails } from './ServerCardDetails';

function renderDetails(statusInfo: McpServerStatusInfo, isCodexMode = false) {
  return render(<ServerCardDetails
    server={{ id: 'docs', name: 'docs', server: { url: 'https://mcp.example.test/mcp' } }}
    statusInfo={statusInfo}
    effectiveStatus={statusInfo.status}
    isConnected={statusInfo.status === 'connected'}
    isCodexMode={isCodexMode}
    statusColorStyle={{}}
    t={(key: string) => key}
    onLoadTools={vi.fn()}
    onCopyUrl={vi.fn()}
    onToolHover={vi.fn()}
  />);
}

describe('ServerCardDetails connection status', () => {
  it('shows the /mcp sign-in hint only for Claude servers that need authentication', () => {
    const view = renderDetails({ name: 'docs', status: 'needs-auth' });
    expect(view.getByText('mcp.needsAuthHint')).toBeTruthy();
    view.unmount();

    const codex = renderDetails({ name: 'docs', status: 'needs-auth' }, true);
    expect(codex.queryByText('mcp.needsAuthHint')).toBeNull();
    codex.unmount();

    expect(renderDetails({ name: 'docs', status: 'connected' }).queryByText('mcp.needsAuthHint')).toBeNull();
  });

  it.each([
    ['timeout', 'mcp.errors.timeout'],
    ['http_500', 'mcp.errors.http'],
    ['constructor', 'mcp.errors.unknown'],
    [undefined, 'mcp.errors.unknown'],
  ])('shows the localized reason for %s and never the raw text', (errorCode, text) => {
    const view = renderDetails({ name: 'docs', status: 'failed', error: 'token=raw-secret', errorCode });
    expect(view.getByText(text)).toBeTruthy();
    expect(view.queryByText(/raw-secret/)).toBeNull();
  });
});
