/** Nettoie un texte EXTERNE (titres de marchés, messages upstream) avant affichage : donnée non fiable. */
export function untrusted(text: string | null | undefined, max = 200): string {
  if (!text) return "?";
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function fmtNum(v: string | null | undefined): string {
  return v === null || v === undefined ? "n/d" : v;
}
