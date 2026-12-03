import { DTraderError } from "../domain/errors.js";
import { D, isDecimalString } from "../domain/decimal.js";
import type { Db } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import { getSystemState, setMode, setPaused } from "../persistence/system-state.js";
import type { TradingMode } from "../persistence/system-state.js";
import type { TradingPort } from "../polymarket/port.js";
import { getActiveRiskConfig, RiskConfigSchema, saveRiskConfig } from "../risk/config.js";
import type { RiskConfig } from "../risk/config.js";
import { audit, hasScope } from "../security/principals.js";
import { getOrderRow, presentOrder, recomputeOrder, transition } from "./ledger.js";
import type { LiveGateService } from "./live-gate.js";
import type { Notifier } from "./notifier.js";
import type { Actor } from "./order-service.js";

/**
 * Opérations d'administration. Toutes exigent le scope admin, que l'agent Instinct n'a jamais.
 * Le passage en live exige en plus : DTRADER_LIVE_ALLOWED, déclaration + attestation d'éligibilité,
 * signer configuré, geoblock serveur favorable — et une confirmation explicite.
 */
export class AdminService {
  constructor(
    private readonly deps: { db: Db; notifier: Notifier; liveGate: LiveGateService; trading: TradingPort | null }
  ) {}

  private requireAdmin(actor: Actor): void {
    if (!hasScope(actor.principal, "admin") || actor.principal.kind === "agent") {
      throw new DTraderError("acces_interdit", "Scope admin requis");
    }
  }

  async setMode(actor: Actor, mode: TradingMode, confirm: string | undefined) {
    this.requireAdmin(actor);
    const before = await getSystemState(this.deps.db);
    if (mode === "live") {
      if (confirm !== "ACTIVER-LIVE") throw new DTraderError("requete_invalide", "Confirmation requise : confirm = \"ACTIVER-LIVE\"");
      const gate = await this.deps.liveGate.evaluate(true);
      if (!gate.can_activate) {
        throw new DTraderError("trading_suspendu", "Prérequis du mode live non satisfaits", { details: { reasons: gate.blocking_reasons, warnings: gate.warnings } });
      }
    }
    await withTransaction(this.deps.db, async (c) => {
      await setMode(c, mode, actor.label);
      await audit(c, { principalId: actor.principal.id, actor: actor.label, action: "system.mode", requestId: actor.requestId, details: { from: before.mode, to: mode } });
      await this.deps.notifier.telegram(c, `Mode DTrader : ${before.mode} -> ${mode} (par ${actor.label})`, null, { priority: "alerte" });
    });
    return getSystemState(this.deps.db);
  }

  async pause(actor: Actor, reason: string | null) {
    // pause : scope cancel suffit (mesure de sécurité) ; resume : admin.
    if (!hasScope(actor.principal, "cancel") && !hasScope(actor.principal, "admin")) throw new DTraderError("acces_interdit", "Scope cancel ou admin requis");
    await withTransaction(this.deps.db, async (c) => {
      await setPaused(c, true, reason ?? "pause manuelle", actor.label);
      await audit(c, { principalId: actor.principal.id, actor: actor.label, action: "system.pause", requestId: actor.requestId, details: { reason } });
      await this.deps.notifier.emit(c, "risk.triggered", { rule: "manual_pause", message: "Trading mis en pause", by: actor.label, reason }, null);
      await this.deps.notifier.telegram(c, `PAUSE activée par ${actor.label}${reason ? ` : ${reason}` : ""}. Les ordres ouverts ne sont PAS annulés (utiliser /cancel_all).`, null, { priority: "alerte" });
    });
    return getSystemState(this.deps.db);
  }

  async resume(actor: Actor) {
    this.requireAdmin(actor);
    await withTransaction(this.deps.db, async (c) => {
      await setPaused(c, false, null, actor.label);
      await audit(c, { principalId: actor.principal.id, actor: actor.label, action: "system.resume", requestId: actor.requestId });
      await this.deps.notifier.telegram(c, `Reprise du trading par ${actor.label}.`, null, { priority: "alerte" });
    });
    return getSystemState(this.deps.db);
  }

  async getRiskConfig() {
    return getActiveRiskConfig(this.deps.db);
  }

  async setRiskConfig(actor: Actor, config: unknown, comment: string | null) {
    this.requireAdmin(actor);
    const parsed = RiskConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new DTraderError("requete_invalide", "Configuration de risque invalide", { details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } });
    }
    const version = await withTransaction(this.deps.db, async (c) => {
      const v = await saveRiskConfig(c, parsed.data as RiskConfig, actor.label, comment);
      await audit(c, { principalId: actor.principal.id, actor: actor.label, action: "risk.config_saved", requestId: actor.requestId, details: { version: v, comment } });
      await this.deps.notifier.telegram(c, `Configuration de risque v${v} enregistrée par ${actor.label}.`, null, { priority: "alerte" });
      return v;
    });
    return { version };
  }

  /** Apport de cash FICTIF au ledger paper (explicitement étiqueté). */
  async paperFund(actor: Actor, amount: string) {
    this.requireAdmin(actor);
    if (!isDecimalString(amount) || new D(amount).lte(0)) throw new DTraderError("requete_invalide", "Montant décimal > 0 requis");
    await this.deps.db.query(`INSERT INTO accounts (id, mode) VALUES ('paper:default', 'paper') ON CONFLICT DO NOTHING`);
    await this.deps.db.query(`INSERT INTO paper_cash_movements (account_id, amount, reason, created_by) VALUES ('paper:default', $1, 'apport fictif (paper)', $2)`, [amount, actor.label]);
    await audit(this.deps.db, { principalId: actor.principal.id, actor: actor.label, action: "paper.fund", requestId: actor.requestId, details: { amount } });
    return { account_id: "paper:default", simulated: true, credited: new D(amount).toFixed() };
  }

  /**
   * Résolution manuelle d'un ordre « unknown » déclaré absent. Exige : vérification fraîche par hash
   * (introuvable chez Polymarket) ET ancienneté > 5 min. Aucune resoumission n'est faite.
   */
  async resolveUnknownAsAbsent(actor: Actor, orderUuid: string) {
    this.requireAdmin(actor);
    const row = await getOrderRow(this.deps.db, orderUuid);
    if (!row) throw new DTraderError("ordre_introuvable", "Ordre introuvable");
    if (row.state !== "unknown") throw new DTraderError("etat_incompatible", "Seul un ordre « unknown » peut être résolu ainsi");
    if (!row.unknown_since || Date.now() - row.unknown_since.getTime() < 5 * 60 * 1000) {
      throw new DTraderError("etat_incompatible", "Attendre au moins 5 minutes après le passage en unknown");
    }
    if (row.mode === "live") {
      if (!this.deps.trading || !row.precomputed_order_hash) throw new DTraderError("etat_incompatible", "Vérification par hash impossible");
      const upstreamOrder = await this.deps.trading.getOrder(row.precomputed_order_hash);
      if (upstreamOrder) throw new DTraderError("etat_incompatible", "L'ordre existe chez Polymarket : laisser la réconciliation le prendre en charge");
      const { rows } = await this.deps.db.query("SELECT 1 FROM fills WHERE order_uuid = $1 LIMIT 1", [row.id]);
      if (rows.length > 0) throw new DTraderError("etat_incompatible", "Des fills existent pour cet ordre");
    }
    const updated = await withTransaction(this.deps.db, async (c) => {
      await lockKey(c, `account:${row.account_id}`);
      const r = (await getOrderRow(c, row.id, true))!;
      if (r.state !== "unknown") return r;
      const u = await transition(c, this.deps.notifier, r, "rejected", "admin_resolution", {
        reject_code: "soumission_indeterminee",
        reject_reason: "Confirmé absent chez Polymarket après vérification par hash (résolution manuelle)",
        reconcile_state: "ok"
      }, { by: actor.label });
      await audit(c, { principalId: actor.principal.id, actor: actor.label, action: "order.resolve_unknown_absent", requestId: actor.requestId, details: { order_uuid: r.id } });
      return recomputeOrder(c, u.id);
    });
    return { order: presentOrder(updated) };
  }
}
