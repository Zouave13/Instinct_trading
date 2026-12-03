import { D } from "../domain/decimal.js";
import { PAPER_MODEL_VERSION, simulateRestingTradeThrough } from "../domain/paper-model.js";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import type { MarketDataPort } from "../polymarket/port.js";
import type { OrderBookSnapshot } from "../polymarket/types.js";
import { activeStateFor, getOrderRow, recomputeOrder, transition, upsertFill } from "../services/ledger.js";
import type { OrderRow } from "../services/ledger.js";
import type { Notifier } from "../services/notifier.js";

/**
 * Moteur paper (worker) : expiration GTD et exécution des reliquats au repos selon paper_model_v1
 * (trade-through strict, un fill maximum par instantané de carnet).
 */
export class PaperEngine {
  constructor(
    private readonly db: Db,
    private readonly market: MarketDataPort,
    private readonly notifier: Notifier,
    private readonly logger: Logger
  ) {}

  async tick(): Promise<{ checked: number; fills: number; expired: number }> {
    const { rows } = await this.db.query<OrderRow>(
      "SELECT * FROM orders WHERE mode = 'paper' AND state IN ('open','partially_filled') ORDER BY created_at"
    );
    const books = new Map<string, OrderBookSnapshot | null>();
    let fills = 0;
    let expired = 0;
    for (const o of rows) {
      if (o.expires_at && o.expires_at.getTime() <= Date.now()) {
        await withTransaction(this.db, async (c) => {
          await lockKey(c, `account:${o.account_id}`);
          const cur = (await getOrderRow(c, o.id, true))!;
          if (cur.state !== "open" && cur.state !== "partially_filled") return;
          const u = await transition(c, this.notifier, cur, "expired", "paper_engine");
          await recomputeOrder(c, u.id);
        });
        expired++;
        continue;
      }
      if (o.post_only === false || o.post_only === true) {
        let book = books.get(o.asset_id);
        if (book === undefined) {
          try {
            book = await this.market.getOrderBook(o.asset_id);
          } catch (err) {
            this.logger.warn({ err, asset_id: o.asset_id }, "paper : carnet indisponible");
            book = null;
          }
          books.set(o.asset_id, book);
        }
        if (!book || !book.hash) continue;
        const remaining = new D(o.quantity).minus(o.filled_quantity);
        const fill = simulateRestingTradeThrough(o.side, new D(o.limit_price), remaining, book);
        if (!fill) continue;
        const done = await withTransaction(this.db, async (c) => {
          await lockKey(c, `account:${o.account_id}`);
          let cur = (await getOrderRow(c, o.id, true))!;
          if (cur.state !== "open" && cur.state !== "partially_filled") return false;
          const res = await upsertFill(c, this.notifier, {
            accountId: cur.account_id,
            fillId: `paper:${cur.id}:rest:${book.hash}`,
            order: cur,
            price: fill.price,
            quantity: D.min(new D(fill.quantity), new D(cur.quantity).minus(cur.filled_quantity)).toFixed(),
            fee: "0",
            liquidityRole: "maker",
            settlementStatus: "simulated",
            upstreamStatus: PAPER_MODEL_VERSION,
            txHash: null,
            matchedAt: new Date().toISOString(),
            source: PAPER_MODEL_VERSION
          });
          if (res !== "inserted") return false;
          cur = await recomputeOrder(c, cur.id);
          const target = activeStateFor(cur);
          if (target !== cur.state) {
            cur = await transition(c, this.notifier, cur, target, "paper_engine", {}, { model: PAPER_MODEL_VERSION, book_hash: book.hash });
            await recomputeOrder(c, cur.id);
          }
          return true;
        });
        if (done) fills++;
      }
    }
    return { checked: rows.length, fills, expired };
  }
}
