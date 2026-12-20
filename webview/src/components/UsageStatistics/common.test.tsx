import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Logo } from './common';

it('shows the DeepSeek logo for the DSH usage source', () => {
  const { container } = render(<Logo name="DSH" />);
  expect(container.querySelector('svg title')?.textContent).toBe('DeepSeek');
});
