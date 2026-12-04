import type { Queryable } from "./db.js";

export type TradingMode = "read_only" | "paper" | "live";

export type SystemState = {
  mode: TradingMode;
  /** Pause de l'ADMINISTRATEUR (Telegram, CLI, admin) : seul un administrateur la lève. */
  paused: boolean;
  pausedReason: string | null;
  /** Suspension protectrice demandée par l'AGENT : l'agent peut lever la sienne, jamais une pause administrateur. */
  agentSuspended: boolean;
  agentSuspendedReason: string | null;
  agentSuspendedBy: string | null;
  agentSuspendedAt: string | null;
  updatedAt: string;
  updatedBy: string;
};

export async function getSystemState(db: Queryable): Promise<SystemState> {
  const { rows } = await db.query<{
    mode: TradingMode;
    paused: boolean;
    paused_reason: string | null;
    agent_suspended: boolean;
    agent_suspended_reason: string | null;
    agent_suspended_by: string | null;
    agent_suspended_at: Date | null;
    updated_at: Date;
    updated_by: string;
  }>(
    "SELECT mode, paused, paused_reason, agent_suspended, agent_suspended_reason, agent_suspended_by, agent_suspended_at, updated_at, updated_by FROM system_state WHERE id = 1"
  );
  const r = rows[0];
  if (!r) throw new Error("system_state absent (migrations non appliquées ?)");
  return {
    mode: r.mode,
    paused: r.paused,
    pausedReason: r.paused_reason,
    agentSuspended: r.agent_suspended,
    agentSuspendedReason: r.agent_suspended_reason,
    agentSuspendedBy: r.agent_suspended_by,
    agentSuspendedAt: r.agent_suspended_at ? r.agent_suspended_at.toISOString() : null,
    updatedAt: r.updated_at.toISOString(),
    updatedBy: r.updated_by
  };
}

export async function setMode(db: Queryable, mode: TradingMode, actor: string): Promise<void> {
  await db.query("UPDATE system_state SET mode = $1, updated_at = now(), updated_by = $2 WHERE id = 1", [mode, actor]);
}

export async function setPaused(db: Queryable, paused: boolean, reason: string | null, actor: string): Promise<void> {
  await db.query(
    "UPDATE system_state SET paused = $1, paused_reason = $2, updated_at = now(), updated_by = $3 WHERE id = 1",
    [paused, paused ? reason : null, actor]
  );
}

export async function setAgentSuspended(db: Queryable, suspended: boolean, reason: string | null, actor: string): Promise<void> {
  await db.query(
    `UPDATE system_state SET agent_suspended = $1, agent_suspended_reason = $2, agent_suspended_by = $3,
            agent_suspended_at = CASE WHEN $1 THEN now() ELSE NULL END, updated_at = now(), updated_by = $4 WHERE id = 1`,
    [suspended, suspended ? reason : null, suspended ? actor : null, actor]
  );
}
