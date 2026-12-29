// Freeze only identifiers and source timestamps from successful log-only receipts.
// Bootstrap the worker's checkpoint once. The rolling window expires them normally.
export const priorStart = Date.parse('2026-12-28T03:56:08.727Z');
export const snapshotAt = Date.parse('2026-12-29T18:15:52Z');
export const initialMatches = [
  { authorId: '23113993', marketId: '7504242', postedAt: Date.parse('2026-12-28T04:11:29.004Z') },
  {
    authorId: '1178367350552305665',
    marketId: '7155685',
    postedAt: Date.parse('2026-12-28T09:36:40.172Z'),
  },
  {
    authorId: '1573399256836309009',
    marketId: '7504242',
    postedAt: Date.parse('2026-12-28T10:52:39.733Z'),
  },
  { authorId: '192201556', marketId: '567621', postedAt: Date.parse('2026-12-28T17:05:14.214Z') },
  {
    authorId: '1874492187070615552',
    marketId: '7155685',
    postedAt: Date.parse('2026-12-28T19:33:21.763Z'),
  },
  { authorId: '192201556', marketId: '1194695', postedAt: Date.parse('2026-12-28T20:06:55.437Z') },
  {
    authorId: '1874492187070615552',
    marketId: '679018',
    postedAt: Date.parse('2026-12-28T20:30:37.439Z'),
  },
  { authorId: '192201556', marketId: '6328811', postedAt: Date.parse('2026-12-29T08:55:10.196Z') },
  { authorId: '101805159', marketId: '6423014', postedAt: Date.parse('2026-12-29T11:36:00.510Z') },
  { authorId: '26149295', marketId: '4617383', postedAt: Date.parse('2026-12-29T12:51:12.794Z') },
  {
    authorId: '1874492187070615552',
    marketId: '679022',
    postedAt: Date.parse('2026-12-29T15:37:21.802Z'),
  },
];
