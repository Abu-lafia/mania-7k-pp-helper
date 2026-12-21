export async function ppCandidates(
  source,
  query,
  signal,
  onProgress = () => {},
) {
  const pages = new Map();
  const guard = 1; // Public pages are rounded; verify exact pp before inclusion.
  let read = 0;
  const k = Number(query?.keys) === 4 ? 4 : 7;
  async function page(number) {
    signal?.throwIfAborted();
    if (!pages.has(number)) {
      const task = source
        .ranking(number, signal, query.refresh, k)
        .then((rows) => {
          onProgress(++read, number);
          return rows;
        });
      pages.set(number, task);
    }
    return pages.get(number);
  }
  const firstRows = await page(1);
  if (firstRows[0].rounded_pp < query.min - guard)
    return { players: [], truncated: false, pages: read };
  // Rankings are descending. Keep a one-pp guard for rounded leaderboard cells.
  async function lowerBound(low, predicate) {
    let high = 201;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const rows = await page(mid);
      if (predicate(rows.at(-1).rounded_pp) || rows.length < 50) high = mid;
      else low = mid + 1;
    }
    return low;
  }
  const firstTask =
    firstRows.at(-1).rounded_pp <= query.max + guard
      ? 1
      : lowerBound(1, (pp) => pp <= query.max + guard);
  const endTask =
    firstRows.at(-1).rounded_pp < query.min - guard
      ? 1
      : lowerBound(1, (pp) => pp < query.min - guard);
  const [first, end] = await Promise.all([firstTask, endTask]);

  // If the requested PP range sits completely below Rank #10,000 (e.g. 0 - 2,200 pp),
  // sample the lowest-PP frontier pages (197..200) so beginners still get real 1.0* - 4.5* 7K progression charts!
  if (first > 200) {
    const tailRows = await page(200);
    const floorPp = tailRows.at(-1)?.rounded_pp ?? null;
    const frontier = [];
    for (const num of [197, 198, 199, 200]) {
      const rows = await page(num);
      frontier.push(...rows);
    }
    return {
      players: frontier,
      truncated: true,
      frontier_fallback: true,
      floor_pp: floorPp,
      pages: read,
    };
  }

  const last = Math.min(200, end);
  const players = [];
  for (let number = first; number <= last; number++) {
    const rows = await page(number);
    players.push(
      ...rows.filter(
        (p) =>
          p.rounded_pp >= query.min - guard &&
          p.rounded_pp <= query.max + guard,
      ),
    );
    onProgress(read, number, (number - first + 1) / (last - first + 1));
  }

  // If range straddles Rank #10,000 and yielded very few players (< 35), pad with frontier pages 198..200
  if (end > 200 && players.length > 0 && players.length < 35) {
    const tailRows = await page(200);
    if (tailRows.length === 50) {
      const seen = new Set(players.map((p) => p.id));
      for (const num of [198, 199, 200]) {
        for (const p of await page(num)) {
          if (!seen.has(p.id)) {
            seen.add(p.id);
            players.push(p);
          }
        }
      }
      return {
        players,
        truncated: true,
        frontier_fallback: true,
        floor_pp: tailRows.at(-1)?.rounded_pp ?? null,
        pages: read,
      };
    }
  }

  return { players, truncated: end > 200, pages: read };
}
