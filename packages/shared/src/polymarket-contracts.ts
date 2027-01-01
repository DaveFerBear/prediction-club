// Polygon CTF and Protocol V2. https://docs.polymarket.com/resources/contracts
export const POLYMARKET_CONTRACTS = {
  pUsd: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB',
  usdcE: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
  ctf: '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045',
  exchange: '0xE111180000d2663C0091e4f400237545B87B996B',
  negRiskExchange: '0xe2222d279d744050d28e00520010520000310F59',
  negRiskAdapter: '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296',
  collateralAdapter: '0xAdA100Db00Ca00073811820692005400218FcE1f',
  negRiskCollateralAdapter: '0xadA2005600Dec949baf300f4C6120000bDB6eAab',
  onramp: '0x93070a847efEf7F70739046A929D47a521F5B8ee',
  offramp: '0x2957922Eb93258b93368531d39fAcCA3B4dC5854',
  exchangeV3: '0xe3333700cA9d93003F00f0F71f8515005F6c00Aa',
  positionManager: '0x006F54F7f9A22e0000CC2AB60031000000ae9fEF',
  router: '0x12121212006e4CD160D18e3f00711DA5c3372600',
  binaryModule: '0x1000008dD9001B968442c1000017eaE6E0dA00Ba',
  negRiskModule: '0x200000900045e3B6259600682756002200028933',
} as const;

// Check only the encoding. Also require an explicit V2 market version before
// routing a trade, since an ordinary CTF condition can end in a zero byte.
export function v2OutcomeIndex(conditionId: string, tokenId: string): 0 | 1 | null {
  if (
    typeof conditionId !== 'string' ||
    !/^0x[0-9a-f]{62}00$/i.test(conditionId) ||
    typeof tokenId !== 'string' ||
    !/^[1-9]\d{0,77}$/.test(tokenId)
  )
    return null;
  const condition = BigInt(conditionId);
  if (!condition) return null;
  const position = BigInt(tokenId);
  return position === condition ? 0 : position === condition + 1n ? 1 : null;
}
