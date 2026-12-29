import { useMemo } from 'react';
import type { Skill, SkillsConfig, SkillFilter, SkillEnabledFilter } from '../../types/skill';

export function useFilteredSkills(
  skills: SkillsConfig,
  isCodex: boolean,
  currentFilter: SkillFilter,
  enabledFilter: SkillEnabledFilter,
  searchQuery: string,
) {
  return useMemo(() => {
    const primary = Object.values(isCodex ? skills.user ?? {} : skills.global);
    const secondary = Object.values(isCodex ? skills.repo ?? {} : skills.local);
    const query = searchQuery.trim().toLocaleLowerCase();
    const matches = (skill: Skill) => !query || [skill.name, skill.path, skill.description]
      .some(value => value?.toLocaleLowerCase().includes(query));
    const searched = [...secondary, ...primary].filter(matches);
    // Each filter's counts reflect the other filters, before applying its own selection.
    const scoped = searched.filter(skill => currentFilter === 'all' || skill.scope === currentFilter);
    const enabledCount = scoped.filter(skill => skill.enabled).length;
    const byState = searched.filter(skill => enabledFilter === 'all' || skill.enabled === (enabledFilter === 'enabled'));
    const primaryCount = byState.filter(skill => skill.scope === (isCodex ? 'user' : 'global')).length;
    return {
      filteredSkills: byState.filter(skill => currentFilter === 'all' || skill.scope === currentFilter)
        .sort((a, b) => Number(b.enabled) - Number(a.enabled)),
      totalCount: byState.length,
      primaryCount,
      secondaryCount: byState.length - primaryCount,
      enabledCount,
      disabledCount: scoped.length - enabledCount,
    };
  }, [skills, isCodex, currentFilter, enabledFilter, searchQuery]);
}
