import type { z } from "zod";
import { DTraderError } from "../domain/errors.js";

/** Valide une entrée avec un schéma zod ; en cas d'échec, erreur requete_invalide explicite (sans écho des valeurs). */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown, what = "requête"): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 10).map((i) => ({
      path: i.path.join(".") || "(racine)",
      message: i.message
    }));
    throw new DTraderError("requete_invalide", `${what} invalide`, { details: { issues } });
  }
  return result.data;
}
