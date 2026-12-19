import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CodexPlanActions } from './CodexPlanActions';
import { setCodexModelSwitchPending } from '../utils/codexModelSwitch';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }) }));

afterEach(() => setCodexModelSwitchPending(false));

it('disables execution while the model switch awaits confirmation', () => {
  const onExecute = vi.fn();
  render(<CodexPlanActions plan={{ id: 'plan', threadId: 'active', text: 'fixture', authoritative: true }}
    executionPending={false} onExecute={onExecute} onContinue={vi.fn()} />);
  const button = screen.getByRole('button', { name: 'Execute plan' }) as HTMLButtonElement;
  act(() => setCodexModelSwitchPending(true));
  expect(button.disabled).toBe(true);
  button.click();
  expect(onExecute).not.toHaveBeenCalled();
  act(() => setCodexModelSwitchPending(false));
  expect(button.disabled).toBe(false);
  button.click();
  expect(onExecute).toHaveBeenCalledTimes(1);
});
