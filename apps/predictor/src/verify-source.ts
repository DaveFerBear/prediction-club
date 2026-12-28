import type { PredictionSubmission } from '@prediction-club/shared/predictions';
import type { Receipt } from './submit';
import { readPublic } from './teapaw';

// RSS identifies the author by handle only. Resolve the exact post before
// delivery so a recycled handle cannot impersonate a pinned numeric user ID.
export async function verifySource(
  source: PredictionSubmission['source'],
  signal: AbortSignal
): Promise<Receipt | null> {
  const { handle, postId, authorId } = source;
  const url = new URL('https://api.fxtwitter.com/' + handle + '/status/' + postId);
  try {
    const { tweet } = JSON.parse(await readPublic(url, signal));
    if (!tweet?.author?.id || !tweet.id || typeof tweet.author.screen_name !== 'string')
      return { kind: 'retry', reason: 'UNVERIFIED_SOURCE' };
    if (
      tweet.id !== postId ||
      tweet.author.id !== authorId ||
      tweet.reposted_by ||
      tweet.author.screen_name.toLowerCase() !== handle.toLowerCase()
    )
      return { kind: 'skip', reason: 'AUTHOR_MISMATCH' };
    return null;
  } catch {
    signal.throwIfAborted();
    return { kind: 'retry', reason: 'UNVERIFIED_SOURCE' };
  }
}
