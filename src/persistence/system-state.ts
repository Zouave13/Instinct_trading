import type { Queryable } from "./db.js";

export type TradingMode = "read_only" | "paper" | "live";

export type SystemState = {
  mode: TradingMode;
  paused: boolean;
  pausedReason: string | null;
  updatedAt: string;
  updatedBy: string;
};

export async function getSystemState(db: Queryable): Promise<SystemState> {
  const { rows } = await db.query<{
    mode: TradingMode;
    paused: boolean;
    paused_reason: string | null;
    updated_at: Date;
    updated_by: string;
  }>("SELECT mode, paused, paused_reason, updated_at, updated_by FROM system_state WHERE id = 1");
  const r = rows[0];
  if (!r) throw new Error("system_state absent (migrations non appliquées ?)");
  return {
    mode: r.mode,
    paused: r.paused,
    pausedReason: r.paused_reason,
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
