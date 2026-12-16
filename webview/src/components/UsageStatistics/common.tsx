import { CircleDashed, Layers } from 'lucide-react';
import codex from './logos/codex.svg?inline';
import claude from './logos/claude-code.svg?inline';
import antigravity from './logos/antigravity.svg?inline';
import gemini from './logos/gemini.svg?inline';
import openCode from './logos/opencode.svg?inline';
import { type Source } from './data';

const logos = { Codex: codex, Claude: claude, Antigravity: antigravity, Gemini: gemini, OpenCode: openCode };
export function Logo({ name }: { name: Source | '' }) {
  if (!name) return <Layers />;
  return name === 'DSH' ? <CircleDashed /> : <img width="15" height="15" alt="" src={logos[name]} />;
}
export function Group({
  labels,
  value,
  change,
  tiny = false,
}: {
  labels: string[];
  value: number;
  change: (i: number) => void;
  tiny?: boolean;
}) {
  return (
    <div className={tiny ? 'group tiny' : 'group'}>
      {labels.map((label, i) => (
        <button key={label} aria-pressed={value === i} onClick={() => change(i)}>
          {label}
        </button>
      ))}
    </div>
  );
}
