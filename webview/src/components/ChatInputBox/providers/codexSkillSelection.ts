export const selectedNativeSkills = new Map<string, { name: string; path: string }>();

/** Passes selected skill identities as metadata without expanding file contents. */
export function selectedCodexSkillInputs(text: string): Array<{ name: string; path: string }> {
  return Array.from(selectedNativeSkills.values()).filter((skill) => {
    const escaped = skill.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\$${escaped}(?=$|\\s|[.,;:!?])`, 'u').test(text);
  });
}
