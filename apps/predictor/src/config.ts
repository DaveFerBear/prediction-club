import {
  isXAccountRoster,
  loadRoster,
  type PredictorClub,
} from '@prediction-club/shared/predictions';
import { submissionUrl } from './submit';

export function config(env: NodeJS.ProcessEnv) {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error('Missing ' + key);
    return value;
  };
  const raw = required('PREDICTOR_CLUBS_JSON');
  const databaseRoster = isXAccountRoster(raw);
  const { clubs, intervals, total } = databaseRoster
    ? { clubs: [] as PredictorClub[], intervals: new Map<string, number>(), total: 0 }
    : loadRoster(raw);
  if (!databaseRoster && !clubs.length) throw new Error('Missing Predictor club roster');
  const serviceToken = required('PREDICTOR_SERVICE_TOKEN');
  if (!/^[!-~]{32,512}$/.test(serviceToken)) throw new Error('Invalid submission credential');
  const teapawApiKey = required('TEAPAW_API_KEY');
  if (!/^tpk_[a-fA-F0-9]{64}$/.test(teapawApiKey)) throw new Error('Invalid TeaPaw credential');
  return {
    databaseRoster,
    pollOverrides: new Set<string>(),
    clubs,
    intervals,
    total,
    webOrigin: submissionUrl(required('PREDICTOR_WEB_ORIGIN')).origin,
    serviceToken,
    teapawApiKey,
    apiKey: required('OPENAI_API_KEY'),
    stateDir: env.PREDICTOR_STATE_DIR || '.cache/predictor',
  };
}
export type Config = ReturnType<typeof config>;
