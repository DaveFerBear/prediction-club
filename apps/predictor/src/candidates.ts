import type { SourcePost } from '@prediction-club/shared/predictions';

// Only discard standalone noise. A quote can give even a one-word reply a
// direction, and recurring orange dots can be an implicit purchase signal.
export function isCandidate({ text, quote }: SourcePost): boolean {
  if (quote?.trim() || text.includes('🟠')) return true;
  const body = text.replace(/(?:^|\s)(?:https?:\/\/\S+|@[a-z0-9_]{1,15}\b)/gi, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(body)) return false;
  return !/^(?:hi|hello|gm|good morning|thanks|thank you|lol|wow|cool|nice|ok|yeah|yup|exactly|indeed|true)[\s\p{P}\p{S}\p{M}\u200D]*$/iu.test(
    body
  );
}
