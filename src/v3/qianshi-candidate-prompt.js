export const QIANSHI_CANDIDATE_GUIDANCE = 'qianshiCandidates 中的 latestProgress 只列变化，省略的 title、description、storyTime、scheduledTime、sourceAssistantSeq 沿用 origin 对应值，{} 表示全同，明确的空值表示清空。';

// 候选的完整快照仍用于选材、绑定和回执。只有送模时才折叠相同字段。
export function qianshiCandidateForPrompt(candidate) {
  const { origin, latestProgress } = candidate;
  if (!origin || !latestProgress) return candidate;
  return { ...candidate, latestProgress: Object.fromEntries(
    Object.entries(latestProgress).filter(([key, value]) => value !== origin[key]),
  ) };
}
