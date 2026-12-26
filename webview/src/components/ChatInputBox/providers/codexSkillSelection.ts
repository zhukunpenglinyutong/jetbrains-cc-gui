import type { CommandItem } from '../types';

export const selectedNativeSkills = new Map<string, { name: string; path: string }>();

/** Remembers the chosen path when several native skills share a display name. */
export function rememberNativeCodexSkill(command: CommandItem): void {
  if (!command.nativeSkillPath) return;
  const name = command.label.replace(/^\$/, '');
  selectedNativeSkills.set(name, { name, path: command.nativeSkillPath });
}

/** Passes selected skill identities as metadata without expanding file contents. */
export function selectedCodexSkillInputs(text: string): Array<{ name: string; path: string }> {
  return Array.from(selectedNativeSkills.values()).filter((skill) => {
    const escaped = skill.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\$${escaped}(?=$|\\s|[.,;:!?])`, 'u').test(text);
  });
}
