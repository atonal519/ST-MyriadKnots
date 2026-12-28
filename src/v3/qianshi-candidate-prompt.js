export const QIANSHI_CANDIDATE_GUIDANCE = 'qianshiCandidates 中的 latestProgress 只列变化，省略值沿用 origin，明确的空值表示清空；当前标题只列在外层 title。';

// 候选的完整快照仍用于选材、绑定和回执。只有送模时才折叠相同字段。
export function qianshiCandidateForPrompt(candidate) {
  const { origin, latestProgress } = candidate;
  if (!origin || !latestProgress) return candidate;
  const titleOutside = Boolean(candidate.title && candidate.title === latestProgress.title);
  return { ...candidate, latestProgress: Object.fromEntries(
    Object.entries(latestProgress).filter(([key, value]) => value !== origin[key] && !(key === 'title' && titleOutside)),
  ) };
}
