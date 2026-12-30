export type SessionOrderRow = {
  summary: {
    session_id: string;
    last_ts: string;
  };
  busy?: boolean;
};

export function rememberBusySince(
  busySince: Map<string, string>,
  rows: readonly SessionOrderRow[],
): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const id = row.summary.session_id;
    seen.add(id);
    if (row.busy !== true) {
      busySince.delete(id);
      continue;
    }
    if (!busySince.has(id)) busySince.set(id, row.summary.last_ts);
  }
  for (const id of busySince.keys()) {
    if (!seen.has(id)) busySince.delete(id);
  }
}

function compareDesc(a: string, b: string): number {
  return a === b ? 0 : a < b ? 1 : -1;
}

function compareAsc(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareProjectRows(
  a: SessionOrderRow,
  b: SessionOrderRow,
  busySince: ReadonlyMap<string, string>,
): number {
  const aBusy = a.busy === true;
  const bBusy = b.busy === true;
  if (aBusy !== bBusy) return aBusy ? -1 : 1;
  const aId = a.summary.session_id;
  const bId = b.summary.session_id;
  const aTs = aBusy ? busySince.get(aId) ?? a.summary.last_ts : a.summary.last_ts;
  const bTs = bBusy ? busySince.get(bId) ?? b.summary.last_ts : b.summary.last_ts;
  return compareDesc(aTs, bTs) || compareAsc(aId, bId);
}

export type ProjectOrderEntry = {
  dir: string;
  first?: SessionOrderRow;
  /** Latest visible root timestamp for this directory, even when its sessions are still off-page. */
  lastTs?: string;
};

/**
 * Order projects by activity across both loaded and off-page directories.
 *
 * Off-page directories carry their latest session timestamp from the workspace
 * tally, so expanding one loads its rows without jumping it past siblings that
 * are still folded. Truly empty directories (no timestamp) trail behind and
 * keep their original order.
 */
export function compareProjectEntries(
  a: ProjectOrderEntry,
  b: ProjectOrderEntry,
  busySince: ReadonlyMap<string, string>,
): number {
  const aBusy = a.first?.busy === true;
  const bBusy = b.first?.busy === true;
  if (aBusy !== bBusy) return aBusy ? -1 : 1;
  const aTs = aBusy
    ? busySince.get(a.first!.summary.session_id) ?? a.first!.summary.last_ts
    : a.lastTs ?? a.first?.summary.last_ts;
  const bTs = bBusy
    ? busySince.get(b.first!.summary.session_id) ?? b.first!.summary.last_ts
    : b.lastTs ?? b.first?.summary.last_ts;
  if (aTs !== undefined && bTs !== undefined) {
    return compareDesc(aTs, bTs) || compareAsc(a.dir, b.dir);
  }
  if (aTs !== undefined) return -1;
  if (bTs !== undefined) return 1;
  return 0;
}
