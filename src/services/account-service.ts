import { D, fromBaseUnits } from "../domain/decimal.js";
import { DTraderError } from "../domain/errors.js";
import type { Db } from "../persistence/db.js";
import { getSystemState } from "../persistence/system-state.js";
import type { MarketDataPort, TradingPort } from "../polymarket/port.js";
import { UpstreamUnavailableError } from "../polymarket/port.js";
import type { OpenOrdersView } from "../polymarket/port.js";
import { externalBuyCommitment, externalOpenOrders, ledgerPositions, paperCash, presentOrder } from "./ledger.js";
import type { OrderRow } from "./ledger.js";
import { evaluateDecision } from "./positions-freshness.js";
import type { PositionsRead, PositionsReader } from "./positions-reader.js";
import { READ_POLICIES } from "./positions-reader.js";
import type { PositionView } from "./positions.js";
import {
  ConditionLookupCache,
  countByCategory,
  decodePositionsCursor,
  enrichPositionMeta,
  inView,
  loadAssetMeta,
  paginate,
  presentLivePosition
} from "./positions.js";

export type AccountSelector = "paper" | "live" | undefined;

type Cursor = { t: string; id: string };
export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}
export function decodeCursor(s: string | undefined): Cursor | null {
  if (!s) return null;
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Cursor;
    if (typeof v.t !== "string" || typeof v.id !== "string" || Number.isNaN(Date.parse(v.t))) throw new Error("x");
    return v;
  } catch {
    throw new DTraderError("requete_invalide", "Curseur de pagination invalide");
  }
}

/** Lecture du compte : jamais de valeur inventée (null + raison si indisponible), données paper étiquetées. */
export class AccountService {
  constructor(
    private readonly db: Db,
    private readonly market: MarketDataPort,
    private readonly trading: TradingPort | null,
    /** Adresse du wallet configurée (lecture publique des positions possible même sans signer). */
    private readonly configuredWallet: string | null,
    /** Lectures de positions coordonnées avec le worker (cache court partagé, backoff commun). */
    private readonly positionsReader: PositionsReader
  ) {}

  /** Cache négatif borné des condition_id introuvables (le cache positif est asset_meta). */
  readonly conditionCache = new ConditionLookupCache();

  private get liveWallet(): string | null {
    return this.trading?.walletAddress ?? this.configuredWallet;
  }

  async resolveAccount(sel: AccountSelector): Promise<{ kind: "paper" | "live"; id: string | null }> {
    if (sel === "paper") return { kind: "paper", id: "paper:default" };
    const liveId = this.liveWallet ? `live:${this.liveWallet.toLowerCase()}` : null;
    if (sel === "live") return { kind: "live", id: liveId };
    const sys = await getSystemState(this.db);
    if (sys.mode === "paper") return { kind: "paper", id: "paper:default" };
    return { kind: "live", id: liveId };
  }

  private async reserved(accountId: string) {
    const { rows } = await this.db.query<{ cash: string; n: string }>(
      `SELECT COALESCE(SUM(reserved_cash), 0) AS cash, COUNT(*) AS n FROM orders
        WHERE account_id = $1 AND state IN ('validated','submitting','unknown','open','partially_filled')`,
      [accountId]
    );
    return { cash: new D(rows[0]!.cash), activeOrders: Number(rows[0]!.n) };
  }

  async balance(sel: AccountSelector) {
    const acc = await this.resolveAccount(sel);
    const now = new Date().toISOString();
    if (acc.kind === "paper") {
      const cash = await paperCash(this.db, acc.id!);
      const r = await this.reserved(acc.id!);
      return {
        account_id: acc.id,
        account_kind: "paper",
        simulated: true,
        currency: "pUSD (fictif)",
        collateral: cash.toFixed(),
        reserved_by_open_orders: r.cash.toFixed(),
        available: cash.minus(r.cash).toFixed(),
        allowances: null,
        source: "paper_ledger",
        as_of: now,
        stale: false,
        status: "ok"
      };
    }
    if (!this.trading || !acc.id) {
      // Le cash pUSD n'est lisible que par un client authentifié (signer) : jamais de valeur inventée.
      return {
        account_id: acc.id,
        account_kind: "live",
        simulated: false,
        currency: "pUSD",
        collateral: null,
        reserved_by_open_orders: null,
        available: null,
        allowances: null,
        source: null,
        as_of: null,
        stale: true,
        status: "unavailable",
        reason: acc.id ? "signer_non_configure" : "wallet_non_configure"
      };
    }
    const r = await this.reserved(acc.id);
    // Ordres ouverts hors DTrader (site, autre outil) : ils engagent aussi du cash. Trois cas, jamais confondus :
    //  - vue complète : engagement et disponible CERTAINS ;
    //  - vue partielle (ex. Proxy Wallet avec d'autres identifiants API) : engagement visible = minimum, disponible
    //    = MAJORANT (« au plus »), jamais présenté comme certain ;
    //  - lecture impossible ou non prise en charge : engagement et disponible INCONNUS (null), avec la raison.
    let externalCommitted: InstanceType<typeof D> | null = null;
    let externalCount: number | null = null;
    let view: OpenOrdersView | null = null;
    let viewError: { code: string; message: string; upstream?: unknown } | null = null;
    try {
      view = await this.trading.listOpenOrdersForRisk();
      const ext = await externalOpenOrders(this.db, view.orders);
      externalCommitted = externalBuyCommitment(ext);
      externalCount = ext.length;
    } catch (err) {
      if (err instanceof UpstreamUnavailableError) viewError = { code: "upstream_indisponible", message: "Ordres ouverts Polymarket indisponibles", upstream: err.upstream };
      else if (err instanceof DTraderError) viewError = { code: err.code, message: err.message };
      else throw err;
    }
    try {
      const b = await this.trading.getCollateralBalance();
      const collateral = fromBaseUnits(b.balanceBase, 6);
      const allowances: Record<string, string> = {};
      for (const [k, v] of Object.entries(b.allowances)) allowances[k] = /^\d+$/.test(v) ? fromBaseUnits(v, 6) : v;
      await this.db.query(`INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2) ON CONFLICT DO NOTHING`, [acc.id, this.trading.walletAddress]);
      await this.db.query(`INSERT INTO balance_snapshots (account_id, as_of, collateral_base, allowances, source) VALUES ($1, now(), $2, $3, 'clob_balance_allowance')`, [
        acc.id,
        b.balanceBase,
        JSON.stringify(b.allowances)
      ]);
      const computed = externalCommitted === null ? null : new D(collateral).minus(r.cash).minus(externalCommitted).toFixed();
      const certain = view !== null && view.complete;
      return {
        account_id: acc.id,
        account_kind: "live",
        simulated: false,
        currency: "pUSD",
        collateral,
        reserved_by_open_orders: r.cash.toFixed(),
        committed_by_external_orders: externalCommitted === null ? null : externalCommitted.toFixed(),
        external_open_orders: externalCount,
        available: certain ? computed : null,
        available_upper_bound: !certain && computed !== null ? computed : null,
        available_certainty: certain ? "certain" : computed !== null ? "majorant" : "inconnu",
        open_orders_view: view ? { method: view.method, scope: view.scope, complete: view.complete, api_keys: view.api_keys, limits: view.limits } : null,
        open_orders_error: viewError,
        allowances,
        source: "polymarket_clob_balance_allowance",
        as_of: now,
        stale: false,
        status: certain ? "ok" : "degraded"
      };
    } catch (err) {
      if (!(err instanceof UpstreamUnavailableError)) throw err;
      const { rows } = await this.db.query<{ as_of: Date; collateral_base: string }>(
        "SELECT as_of, collateral_base FROM balance_snapshots WHERE account_id = $1 ORDER BY as_of DESC LIMIT 1",
        [acc.id]
      );
      const s = rows[0];
      if (!s) throw new DTraderError("upstream_indisponible", "Solde Polymarket indisponible et aucun instantané", { cause: err, details: { upstream: err.upstream } });
      return {
        account_id: acc.id,
        account_kind: "live",
        simulated: false,
        currency: "pUSD",
        collateral: fromBaseUnits(s.collateral_base, 6),
        reserved_by_open_orders: r.cash.toFixed(),
        available: null,
        allowances: null,
        source: "snapshot",
        as_of: s.as_of.toISOString(),
        stale: true,
        status: "degraded"
      };
    }
  }

  /**
   * Positions. Live : listing Data API v2 des positions DÉTENUES, classées par statut publié (jamais par le prix),
   * filtrées par vue (défaut « ouvertes »), paginées (limit, cursor). Paper : ledger DTrader, paginé (vue sans objet).
   */
  async positions(sel: AccountSelector, opts: { view?: PositionView; cursor?: string; limit?: number; offset?: number } = {}) {
    const acc = await this.resolveAccount(sel);
    const now = new Date().toISOString();
    const view: PositionView = opts.view ?? "ouvertes";
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    if (acc.kind === "paper") {
      const offset = opts.offset ?? decodePositionsCursor(opts.cursor, "paper");
      const pos = await ledgerPositions(this.db, acc.id!);
      const { page, next_cursor } = paginate(pos, offset, limit, "paper");
      let mids: Record<string, string | null> = {};
      let marksAvailable = true;
      try {
        mids = await this.market.getMidpoints(page.map((p) => p.asset_id));
      } catch {
        marksAvailable = false;
      }
      const meta = await this.meta(page.map((p) => p.asset_id));
      return {
        account_id: acc.id,
        account_kind: "paper",
        simulated: true,
        source: "paper_ledger",
        marks_source: marksAvailable ? "polymarket_clob_midpoint" : null,
        as_of: now,
        stale: false,
        view: null,
        total_in_view: pos.length,
        complete: true,
        next_cursor,
        positions: page.map((p) => {
          const mark = mids[p.asset_id] ?? null;
          const m = meta.get(p.asset_id);
          return {
            asset_id: p.asset_id,
            asset_type: m?.asset_type ?? null,
            market_id: p.market_id,
            event_id: p.event_id,
            outcome_label: m?.outcome_label ?? null,
            question: m?.question ?? null,
            size: p.size.toFixed(),
            shares: p.size.toFixed(),
            average_price: p.avg_price ? p.avg_price.toDecimalPlaces(6).toFixed() : null,
            cost_basis: p.cost_basis.toDecimalPlaces(6).toFixed(),
            invested_usd: p.cost_basis.toDecimalPlaces(6).toFixed(),
            mark_price: mark,
            mark_value: mark ? p.size.mul(mark).toDecimalPlaces(6).toFixed() : null,
            unrealized_pnl: mark ? p.size.mul(mark).minus(p.cost_basis).toDecimalPlaces(6).toFixed() : null,
            category: "ouverte",
            status_label: "ouverte (ledger paper)"
          };
        })
      };
    }
    const wallet = this.liveWallet;
    if (!wallet || !acc.id) {
      return { account_id: null, account_kind: "live", simulated: false, source: null, as_of: null, stale: true, status: "unavailable", reason: "wallet_non_configure", view, positions: [] };
    }
    const offset = opts.offset ?? decodePositionsCursor(opts.cursor, view);
    let read: PositionsRead;
    try {
      // Lecture publique (Data API v2) du wallet configuré, coordonnée avec le worker : cache court partagé (15 s),
      // aucune requête pendant une pause de backoff ; en échec, dernière lecture servie PÉRIMÉE (explicite) si elle
      // a moins de 15 min, sinon erreur classée avec le délai de reprise.
      read = await this.positionsReader.read(wallet, READ_POLICIES.display);
    } catch (err) {
      // Cause conservée (journal, sans secret) et classée dans la réponse : jamais un « 502 » sans explication.
      if (err instanceof UpstreamUnavailableError) throw new DTraderError("upstream_indisponible", "Positions Polymarket indisponibles", { cause: err, details: { upstream: err.upstream } });
      throw err;
    }
    const listing = read.listing;
    const fillsSince = Number(
      (await this.db.query<{ n: string }>("SELECT COUNT(*) AS n FROM fills WHERE account_id = $1 AND matched_at > $2", [acc.id, read.fetched_at])).rows[0]!.n
    );
    // Enrichissement borné des identifiants manquants (market_id) depuis Gamma ; un échec n'empêche pas la lecture.
    const enrichment = await enrichPositionMeta(this.db, this.market, listing.positions, this.conditionCache);
    const meta = await loadAssetMeta(this.db, listing.positions.map((p) => p.asset_id), listing.positions.flatMap((p) => (p.condition_id ? [p.condition_id] : [])));
    // Provenance : parts nettes acquises VIA DTrader sur ce compte (fills hors règlements échoués) et stratégies.
    const dtr = await this.db.query<{ asset_id: string; net: string; strategies: string[] }>(
      `SELECT asset_id, SUM(CASE WHEN side = 'buy' THEN filled_quantity ELSE -filled_quantity END)::text AS net, array_agg(DISTINCT strategy_id) AS strategies
         FROM orders WHERE account_id = $1 AND filled_quantity > 0 GROUP BY asset_id`,
      [acc.id]
    );
    const dtrMap = new Map(dtr.rows.map((r) => [r.asset_id, r]));
    const all = listing.positions.map((p) => {
      const v = presentLivePosition(p, meta);
      const d = dtrMap.get(p.asset_id);
      const net = d ? new D(d.net) : new D(0);
      const size = /^-?\d+(\.\d+)?$/.test(p.size) ? new D(p.size) : null;
      const provenance = !d || net.lte(0) ? "hors_dtrader" : size !== null && net.gte(size) ? "dtrader" : "mixte";
      return {
        ...v,
        provenance,
        dtrader_net_shares: d ? net.toFixed() : "0",
        strategies: d?.strategies ?? [],
        attribution_note:
          provenance === "hors_dtrader" ? "position acquise hors DTrader : gérable, non attribuée à une stratégie"
          : provenance === "mixte" ? "position en partie acquise hors DTrader : attribution partielle"
          : (d?.strategies.length ?? 0) > 1 ? "position partagée entre plusieurs stratégies" : null
      };
    });
    const selected = all.filter((p) => inView(view, p.category));
    const { page, next_cursor } = paginate(selected, offset, limit, view);
    return {
      account_id: acc.id,
      account_kind: "live",
      simulated: false,
      source: "polymarket_data_api",
      // Horodatage de la LECTURE Polymarket (jamais l'heure de la réponse) ; stale = lecture périmée servie en repli.
      as_of: read.fetched_at,
      stale: read.stale,
      status: listing.complete && !read.stale ? "ok" : "degraded",
      read: {
        origin: read.origin,
        fetched_at: read.fetched_at,
        age_seconds: read.age_seconds,
        stale: read.stale,
        complete: read.complete,
        cache_max_age_seconds: READ_POLICIES.display.maxAgeMs / 1000,
        last_error: read.last_error,
        backoff_until: read.backoff_until
      },
      // Décision de portefeuille fondée sur ces positions : à SUSPENDRE si usable = false (raisons explicites).
      // Même évaluation que GET /v1/status (positions_data.decision), sur la référence commune de cette réponse.
      decision: evaluateDecision(read.reference, fillsSince),
      note: "Le Data API peut avoir quelques secondes de retard sur le CLOB. size/shares = parts détenues ; invested_usd = dollars investis (frais compris).",
      view,
      held_total: all.length,
      counts: countByCategory(all.map((p) => p.category)),
      total_in_view: selected.length,
      complete: listing.complete,
      incomplete_reason: listing.complete ? null : "pagination Polymarket interrompue ou ligne illisible : liste et totaux partiels",
      missing_market_id: all.filter((p) => p.market_id === null).length,
      enrichment,
      next_cursor,
      positions: page
    };
  }

  private async meta(assetIds: string[]) {
    const out = new Map<string, { asset_type: string; market_id: string; event_id: string | null; outcome_label: string | null; question: string | null }>();
    if (assetIds.length === 0) return out;
    const { rows } = await this.db.query<{ asset_id: string; asset_type: string; market_id: string; event_id: string | null; outcome_label: string | null; question: string | null }>(
      "SELECT asset_id, asset_type, market_id, event_id, outcome_label, question FROM asset_meta WHERE asset_id = ANY($1)",
      [assetIds]
    );
    for (const r of rows) out.set(r.asset_id, r);
    return out;
  }

  async listOrders(sel: AccountSelector, opts: { state?: string | undefined; cursor?: string | undefined; limit: number }) {
    const acc = await this.resolveAccount(sel);
    if (!acc.id) return { account_id: null, orders: [], next_cursor: null };
    const cur = decodeCursor(opts.cursor);
    const params: unknown[] = [acc.id];
    let where = "account_id = $1";
    if (opts.state === "active") where += " AND state IN ('received','validated','submitting','unknown','open','partially_filled')";
    else if (opts.state) {
      params.push(opts.state);
      where += ` AND state = $${params.length}`;
    }
    if (cur) {
      params.push(cur.t, cur.id);
      where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    params.push(opts.limit + 1);
    const { rows } = await this.db.query<OrderRow>(`SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`, params);
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    return {
      account_id: acc.id,
      simulated: acc.kind === "paper",
      source: "dtrader_journal",
      as_of: new Date().toISOString(),
      orders: page.map(presentOrder),
      next_cursor: rows.length > opts.limit && last ? encodeCursor({ t: last.created_at.toISOString(), id: last.id }) : null
    };
  }

  /**
   * Attribution par stratégie, depuis le journal DTrader (ordres et fills hors règlements échoués, comptés une fois
   * chacun). Ce sont des FLUX (achats, ventes, frais), pas un gain : le P&L réalisé n'est calculé que pour les
   * assets entièrement refermés par la stratégie ; le latent se lit sur les positions (prix publiés).
   */
  async strategies(sel: AccountSelector) {
    const acc = await this.resolveAccount(sel);
    if (!acc.id) return { account_id: null, simulated: acc.kind === "paper", strategies: [], attribution_limits: [] };
    const { rows } = await this.db.query<{
      strategy_id: string; orders: number; active: number; filled: number; partial: number; rejected: number; cancelled_unfilled: number; unknown: number;
      bought_shares: string; bought_cost: string; sold_shares: string; sold_proceeds: string; fees: string | null; fees_unknown_orders: number;
      fees_estimated: string; reserved_cash: string; last_order_at: Date;
    }>(
      `SELECT strategy_id, COUNT(*)::int AS orders,
              COUNT(*) FILTER (WHERE state IN ('validated','submitting','unknown','open','partially_filled'))::int AS active,
              COUNT(*) FILTER (WHERE state = 'filled')::int AS filled,
              COUNT(*) FILTER (WHERE filled_quantity > 0 AND filled_quantity < quantity)::int AS partial,
              COUNT(*) FILTER (WHERE state = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE state IN ('cancelled','expired') AND filled_quantity = 0)::int AS cancelled_unfilled,
              COUNT(*) FILTER (WHERE state = 'unknown')::int AS unknown,
              COALESCE(SUM(filled_quantity) FILTER (WHERE side = 'buy'), 0)::text AS bought_shares,
              COALESCE(SUM(filled_notional) FILTER (WHERE side = 'buy'), 0)::text AS bought_cost,
              COALESCE(SUM(filled_quantity) FILTER (WHERE side = 'sell'), 0)::text AS sold_shares,
              COALESCE(SUM(filled_notional) FILTER (WHERE side = 'sell'), 0)::text AS sold_proceeds,
              -- Frais : NULL si au moins un ordre exécuté a des frais inconnus (jamais 0 inventé) ; estimation séparée.
              CASE WHEN COUNT(*) FILTER (WHERE filled_quantity > 0 AND fees_paid IS NULL) > 0 THEN NULL ELSE COALESCE(SUM(fees_paid), 0)::text END AS fees,
              COUNT(*) FILTER (WHERE filled_quantity > 0 AND fees_paid IS NULL)::int AS fees_unknown_orders,
              COALESCE(SUM(COALESCE(fees_paid, filled_quantity * fee_rate_reserved)), 0)::text AS fees_estimated,
              COALESCE(SUM(reserved_cash), 0)::text AS reserved_cash,
              MAX(created_at) AS last_order_at
         FROM orders WHERE account_id = $1 GROUP BY strategy_id ORDER BY MAX(created_at) DESC LIMIT 500`,
      [acc.id]
    );
    const perAsset = await this.db.query<{ strategy_id: string; asset_id: string; net_shares: string; cash_flow: string; fees_estimated: boolean }>(
      `SELECT strategy_id, asset_id,
              SUM(CASE WHEN side = 'buy' THEN filled_quantity ELSE -filled_quantity END)::text AS net_shares,
              -- Frais inconnus remplacés par l'estimation du barème, et signalés (fees_estimated).
              (SUM(CASE WHEN side = 'sell' THEN filled_notional ELSE -filled_notional END)
                 - SUM(COALESCE(fees_paid, filled_quantity * fee_rate_reserved)))::text AS cash_flow,
              BOOL_OR(fees_paid IS NULL) AS fees_estimated
         FROM orders WHERE account_id = $1 AND filled_quantity > 0 GROUP BY strategy_id, asset_id`,
      [acc.id]
    );
    const reg = await this.db.query<{ strategy_id: string; first_seen_at: Date; orders_count: number }>("SELECT strategy_id, first_seen_at, orders_count FROM strategy_registry");
    const regMap = new Map(reg.rows.map((r) => [r.strategy_id, r]));
    return {
      account_id: acc.id,
      simulated: acc.kind === "paper",
      source: "dtrader_journal",
      as_of: new Date().toISOString(),
      strategies: rows.map((r) => {
        const assets = perAsset.rows.filter((a) => a.strategy_id === r.strategy_id);
        const closed = assets.filter((a) => new D(a.net_shares).isZero());
        const oversold = assets.filter((a) => new D(a.net_shares).lt(0));
        const open = assets.filter((a) => new D(a.net_shares).gt(0));
        return {
          strategy_id: r.strategy_id,
          first_seen_at: regMap.get(r.strategy_id)?.first_seen_at.toISOString() ?? null,
          last_order_at: r.last_order_at.toISOString(),
          orders: { total: r.orders, active: r.active, filled: r.filled, partially_filled: r.partial, rejected: r.rejected, cancelled_or_expired_unfilled: r.cancelled_unfilled, unknown: r.unknown },
          flows: {
            bought_shares: r.bought_shares, bought_cost: r.bought_cost, sold_shares: r.sold_shares, sold_proceeds: r.sold_proceeds,
            fees: r.fees, fees_unknown_orders: r.fees_unknown_orders,
            fees_estimated_from_schedule: r.fees_unknown_orders > 0 ? new D(r.fees_estimated).toDecimalPlaces(6).toFixed() : null,
            reserved_cash_open_orders: r.reserved_cash
          },
          realized_pnl_closed_assets: closed.length ? closed.reduce((x, a) => x.plus(a.cash_flow), new D(0)).toFixed() : null,
          realized_pnl_fee_basis: closed.some((a) => a.fees_estimated) ? "estimation barème (frais inconnus sur au moins un ordre)" : "frais constatés",
          closed_assets: closed.length,
          open_assets: open.length,
          net_cost_open_assets: open.length ? open.reduce((x, a) => x.minus(a.cash_flow), new D(0)).toFixed() : null,
          sold_without_own_buys_assets: oversold.length
        };
      }),
      attribution_limits: [
        "Réalisé calculé uniquement pour les assets entièrement refermés par la stratégie (achats = ventes) : frais inclus ; aucune plus-value latente n'y figure.",
        "Positions ouvertes : coût net seulement ; la valeur et le P&L latent se lisent sur GET /v1/positions (prix publiés par Polymarket).",
        "Ventes de parts non achetées par la stratégie (positions préexistantes ou d'une autre stratégie) : non attribuables, signalées (sold_without_own_buys_assets).",
        "Marchés résolus : DTrader n'effectue aucun redeem ; une position conservée jusqu'à la résolution reste « ouverte » dans ce journal.",
        "Ordres et positions passés hors DTrader : absents de ce journal."
      ]
    };
  }

  async listFills(sel: AccountSelector, opts: { cursor?: string | undefined; limit: number }) {
    const acc = await this.resolveAccount(sel);
    if (!acc.id) return { account_id: null, fills: [], next_cursor: null };
    const cur = decodeCursor(opts.cursor);
    const params: unknown[] = [acc.id];
    let where = "f.account_id = $1";
    if (cur) {
      params.push(cur.t, cur.id);
      where += ` AND (f.matched_at, f.id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`;
    }
    params.push(opts.limit + 1);
    const { rows } = await this.db.query<{
      id: string; fill_id: string; order_id: string; order_uuid: string | null; client_order_id: string | null; market_id: string | null; asset_id: string;
      side: string; price: string; quantity: string; fee: string | null; liquidity_role: string | null; settlement_status: string; tx_hash: string | null;
      matched_at: Date; source: string; asset_type: string | null;
    }>(
      `SELECT f.id, f.fill_id, f.order_id, f.order_uuid, o.client_order_id, f.market_id, f.asset_id, f.side, f.price, f.quantity, f.fee,
              f.liquidity_role, f.settlement_status, f.tx_hash, f.matched_at, f.source, o.asset_type
         FROM fills f LEFT JOIN orders o ON o.id = f.order_uuid
        WHERE ${where} ORDER BY f.matched_at DESC, f.id DESC LIMIT $${params.length}`,
      params
    );
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    return {
      account_id: acc.id,
      simulated: acc.kind === "paper",
      source: "dtrader_journal",
      as_of: new Date().toISOString(),
      fills: page.map((f) => ({
        fill_id: f.fill_id,
        order_id: f.order_id,
        order_uuid: f.order_uuid,
        client_order_id: f.client_order_id,
        market_id: f.market_id,
        asset_id: f.asset_id,
        asset_type: f.asset_type,
        side: f.side,
        price: new D(f.price).toFixed(),
        quantity: new D(f.quantity).toFixed(),
        fee: f.fee === null ? null : new D(f.fee).toFixed(),
        liquidity_role: f.liquidity_role,
        settlement_status: f.settlement_status,
        simulated: f.settlement_status === "simulated",
        tx_hash: f.tx_hash,
        matched_at: f.matched_at.toISOString(),
        source: f.source
      })),
      next_cursor: rows.length > opts.limit && last ? encodeCursor({ t: last.matched_at.toISOString(), id: last.id }) : null
    };
  }
}
