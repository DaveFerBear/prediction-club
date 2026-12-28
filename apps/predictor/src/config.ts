import { loadRoster } from '@prediction-club/shared/predictions';
import { submissionUrl } from './submit';

export function config(env: NodeJS.ProcessEnv) {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error('Missing ' + key);
    return value;
  };
  const { clubs, intervals, total } = loadRoster(required('PREDICTOR_CLUBS_JSON'));
  if (!clubs.length) throw new Error('Missing Predictor club roster');
  return {
    clubs,
    intervals,
    total,
    webOrigin: submissionUrl(required('PREDICTOR_WEB_ORIGIN')).origin,
    serviceToken: required('PREDICTOR_SERVICE_TOKEN'),
    apiKey: required('OPENAI_API_KEY'),
    stateDir: env.PREDICTOR_STATE_DIR || '.cache/predictor',
  };
}
export type Config = ReturnType<typeof config>;
