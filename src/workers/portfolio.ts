import { D } from "../domain/decimal.js";
import type { Db } from "../persistence/db.js";
import type { MarketDataPort } from "../polymarket/port.js";
import { ledgerPositions, paperCash } from "../services/ledger.js";

/** Valorisation du portefeuille PAPER (cash fictif + positions au midpoint). Partielle si un prix manque. */
export async function snapshotPaperPortfolio(db: Db, market: MarketDataPort): Promise<void> {
  const accountId = "paper:default";
  const exists = await db.query("SELECT 1 FROM accounts WHERE id = $1", [accountId]);
  if (exists.rowCount === 0) return;
  const cash = await paperCash(db, accountId);
  const positions = await ledgerPositions(db, accountId);
  let complete = true;
  let value = new D(0);
  if (positions.length > 0) {
    let mids: Record<string, string | null> = {};
    try {
      mids = await market.getMidpoints(positions.map((p) => p.asset_id));
    } catch {
      complete = false;
    }
    for (const p of positions) {
      const m = mids[p.asset_id];
      if (m) value = value.plus(p.size.mul(m));
      else complete = false;
    }
  }
  await db.query(
    `INSERT INTO portfolio_snapshots (account_id, as_of, cash, positions_value, equity, complete, details) VALUES ($1, now(), $2, $3, $4, $5, $6)`,
    [accountId, cash.toFixed(), value.toFixed(), cash.plus(value).toFixed(), complete, JSON.stringify({ source: "paper_ledger+midpoint", simulated: true })]
  );
}
