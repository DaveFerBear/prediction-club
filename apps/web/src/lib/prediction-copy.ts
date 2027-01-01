import type { PredictionRound } from '@/hooks/use-club-queries';

export function predictionCopy(
  round: Pick<PredictionRound, 'marketTitle' | 'targetOutcome' | 'outcome'>
) {
  const pick = round.targetOutcome.trim();
  const title = round.marketTitle?.trim() || 'Untitled market';
  // The manual form appends the chosen outcome to the original market title.
  const suffix = ' — ' + pick;
  const question = title.endsWith(suffix) ? title.slice(0, -suffix.length) : title;
  const outcome = round.outcome?.trim();
  const split =
    round.outcome === '50/50'
      ? 'Polymarket settled this market 50/50. Each share on either side pays 0.50 pUSD.'
      : null;

  // A half-point match total has no tie. Keep other lines and market types verbatim.
  const total = /^([^:]+?) vs\. ([^:]+?): O\/U (\d{1,3})\.5$/i.exec(question);
  if (total && /^(under|over)$/i.test(pick)) {
    const [, home, away, line] = total;
    const minimum = Number(line) + 1;
    const result = outcome?.toLowerCase();
    const score =
      result === 'under' ? `${line} or fewer` : result === 'over' ? `${minimum} or more` : null;
    return {
      question: `Will ${home} and ${away} score ${minimum} or more combined?`,
      answer: pick.toLowerCase() === 'under' ? `No. ${line} or fewer.` : `Yes. ${minimum} or more.`,
      explanation: score
        ? `The combined score was ${score}. Polymarket calls this “${outcome} ${line}.5.”`
        : split,
    };
  }

  return { question, answer: /^(yes|no)$/i.test(pick) ? pick + '.' : pick, explanation: split };
}
