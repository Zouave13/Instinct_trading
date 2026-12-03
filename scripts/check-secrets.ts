/**
 * Détection de secrets dans les fichiers suivis par Git (exécutée en CI et en local).
 * Échoue si un motif de secret est trouvé, ou si un fichier sensible (.env, deploy/secrets/*, clé) est suivi.
 * Les valeurs trouvées ne sont JAMAIS affichées (seulement fichier, ligne, type).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

type Rule = { id: string; re: RegExp };
const RULES: Rule[] = [
  { id: "private-key-pem", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
  { id: "age-secret-key", re: /AGE-SECRET-KEY-1[0-9A-Z]{50,}/ },
  { id: "telegram-bot-token", re: /\b\d{8,12}:AA[A-Za-z0-9_-]{30,}\b/ },
  { id: "dtrader-token", re: /\bdtr_[A-Za-z0-9_-]{43}\b/ },
  { id: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/ },
  { id: "openai-like-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { id: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  // Clé privée EVM affectée à une variable/clé évocatrice.
  { id: "evm-private-key-assignment", re: /(?:private[_-]?key|signer[_-]?key|secret)["']?\s*[:=]\s*["']?0x[0-9a-fA-F]{64}\b/i },
  // Affectations génériques de secrets avec une valeur littérale (hors placeholders).
  { id: "generic-secret-assignment", re: /\b(?:PASSWORD|PASSWD|SECRET|API_KEY|TOKEN)\s*[:=]\s*["']?(?![<$({])[A-Za-z0-9+/_=.-]{16,}/ }
];

// Valeurs connues non secrètes (bases de test jetables, exemples documentés).
const ALLOWED_LITERALS = ["dtrader_test", "change-me", "placeholder", "example"];
const FORBIDDEN_PATHS = [/^\.env$/, /^deploy\/\.env$/, /^deploy\/secrets\/(?!\.gitkeep$)/, /(^|\/)secrets\/[^/]+$/, /\.pem$/, /\.key$/, /(^|\/)backups\//];
const SKIP = [/^package-lock\.json$/, /^node_modules\//, /\.(png|jpg|gif|ico|pdf|woff2?)$/];

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const findings: string[] = [];
for (const f of files) {
  if (FORBIDDEN_PATHS.some((re) => re.test(f))) findings.push(`${f} : fichier sensible suivi par Git`);
  if (SKIP.some((re) => re.test(f))) continue;
  let text: string;
  try {
    text = readFileSync(f, "utf8");
  } catch {
    continue;
  }
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const r of RULES) {
      const m = r.re.exec(line);
      if (!m) continue;
      if (ALLOWED_LITERALS.some((a) => m[0].toLowerCase().includes(a))) continue;
      if (/dtrader-secrets-check:\s*ignore/.test(line)) continue;
      findings.push(`${f}:${i + 1} : ${r.id}`);
    }
  });
}
if (findings.length > 0) {
  console.error(`Secrets potentiels détectés (${findings.length}) :\n${findings.map((x) => `  - ${x}`).join("\n")}`);
  process.exit(1);
}
console.log(`Aucun secret détecté (${files.length} fichiers suivis analysés).`);
