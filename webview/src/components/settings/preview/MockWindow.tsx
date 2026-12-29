import type { ReactNode } from 'react';
import { icons } from './icons';

type Glyph = keyof typeof icons;

export function Icon({ name, size = 15 }: { name: Glyph; size?: number }) {
  const Component = icons[name];
  return <Component size={size} trigger="none" />;
}

export function MockWindow({ icon, title, children, variant = '' }: {
  icon: Glyph; title: ReactNode; children: ReactNode; variant?: string;
}) {
  return <div className="sp-window">
    <div className="sp-heading"><Icon name={icon} />{title}</div>
    <div className={'sp-inside ' + variant}>{children}</div>
  </div>;
}

export function Chat({ children }: { children: ReactNode }) {
  return <MockWindow icon="messages-square" title="CC GUI">{children}</MockWindow>;
}

export function Line({ icon, children, detail, highlight }: {
  icon: Glyph; children: ReactNode; detail?: ReactNode; highlight?: boolean;
}) {
  return <div className={'sp-line' + (highlight ? ' sp-highlight sp-arrive' : '')}>
    <Icon name={icon} /><span>{children}</span>{detail && <small>{detail}</small>}
  </div>;
}

export function Editor({ selected = false }: { selected?: boolean }) {
  return <div className="sp-code"><em>function</em> <b>login</b>() {'{'}<br />
    &nbsp;&nbsp;<em>return</em> <span className={selected ? 'sp-highlight' : undefined}>session.user</span><br />{'}'}</div>;
}
