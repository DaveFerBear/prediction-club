WITH ledger AS (
  SELECT e."predictionRoundId", e."userId", e."clubId",
    jsonb_agg(jsonb_build_object(
      'kind', e.type, 'asset', e.asset, 'amount', e.amount,
      'safe', lower(e."safeAddress"), 'tx', lower(e."txHash")
    ) ORDER BY e.type, e.asset, e.amount, e."safeAddress", e."txHash") AS entries
  FROM public."LedgerEntry" e
  WHERE e.type IN ('COMMIT', 'PAYOUT')
     OR (e.type = 'ADJUSTMENT' AND e."predictionRoundId" IS NOT NULL)
  GROUP BY e."predictionRoundId", e."userId", e."clubId"
), positions AS (
  SELECT c.slug AS club,
    md5(coalesce(r.id, l."predictionRoundId")) AS round,
    CASE WHEN r.id IS NULL AND l."clubId" IS NOT NULL
      THEN md5('unmatched/' || l."clubId" || '/' || coalesce(l."predictionRoundId", '') || '/' || l."userId")
      ELSE md5(r.id || '/' || m."userId") END AS ref,
    (r.id IS NULL AND l."clubId" IS NOT NULL) AS orphan,
    r.status::text AS status,
    r."stakeTotal" AS stake,
    coalesce(r.status = 'SETTLED' OR r."settledAt" IS NOT NULL OR m."settledAt" IS NOT NULL, false) AS closed,
    lower(r."conditionId") AS condition, r."targetTokenId" AS token,
    m."commitAmount" AS cost, m."payoutAmount" AS payout,
    m."pnlAmount" AS pnl, m."redeemedAmount" AS redeemed,
    lower(m."orderId") AS "orderId", m."orderStatus" AS "orderStatus",
    m."orderSizeMatched" AS matched, m."orderTakingAmount" AS taking,
    floor(extract(epoch FROM coalesce(m."orderCreatedAt", r."createdAt")) * 1000)::bigint::text AS "timeMs",
    m."orderTxHashes" AS "buyHashes", lower(m."redemptionTxHash") AS "payoutHash",
    coalesce(l.entries, '[]'::jsonb) AS entries
  FROM public."PredictionRound" r
  LEFT JOIN public."PredictionRoundMember" m ON m."predictionRoundId" = r.id
  FULL JOIN ledger l ON l."predictionRoundId" = r.id AND l."clubId" = r."clubId"
    AND l."userId" = m."userId"
  RIGHT JOIN public."Club" c ON c.id = coalesce(r."clubId", l."clubId")
), snapshot AS (
  SELECT count(*)::text AS total,
    md5(string_agg(md5(row_to_json(p)::text), '' ORDER BY club, round, ref)) AS fingerprint
  FROM positions p
)
SELECT p.*, s.total, s.fingerprint, statement_timestamp() AS "readAt"
FROM positions p CROSS JOIN snapshot s
ORDER BY club, round, ref
