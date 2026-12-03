/**
 * Vérifie que DTrader reste déployable sur linux/amd64 ET linux/arm64 (ex. Hetzner CAX11) :
 *  1. dépendances de PRODUCTION (package-lock.json) : aucun paquet lié à un OS/CPU/libc, aucun script
 *     d'installation, aucun module natif (binding.gyp) ;
 *  2. avec --images : chaque image épinglée par digest (Dockerfile, deploy/docker-compose.yml) est un index
 *     multi-architecture contenant linux/amd64 et linux/arm64 (lecture du registre via docker buildx imagetools).
 * Aucune donnée sensible ; sortie : liste des contrôles, code de sortie 1 en cas d'écart.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

type LockPackage = { dev?: boolean; os?: string[]; cpu?: string[]; libc?: string[]; hasInstallScript?: boolean; gypfile?: boolean };

const REQUIRED_PLATFORMS = ["linux/amd64", "linux/arm64"];
const problems: string[] = [];

const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as { packages: Record<string, LockPackage> };
let prodCount = 0;
for (const [path, p] of Object.entries(lock.packages)) {
  if (path === "" || p.dev) continue;
  prodCount++;
  const name = path.replace(/^.*node_modules\//, "");
  if (p.os || p.cpu || p.libc) problems.push(`dépendance de production liée à une plateforme : ${name} (os=${p.os ?? "-"} cpu=${p.cpu ?? "-"} libc=${p.libc ?? "-"})`);
  if (p.hasInstallScript) problems.push(`dépendance de production avec script d'installation : ${name}`);
  if (p.gypfile) problems.push(`dépendance de production native (binding.gyp) : ${name}`);
}
console.log(`Dépendances de production analysées : ${prodCount} (aucune ne doit dépendre de l'architecture)`);

if (process.argv.includes("--images")) {
  const sources = [readFileSync("Dockerfile", "utf8"), readFileSync("deploy/docker-compose.yml", "utf8")].join("\n");
  const images = [...new Set([...sources.matchAll(/([a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64})/g)].map((m) => m[1]!))];
  if (images.length === 0) problems.push("aucune image épinglée par digest trouvée");
  for (const image of images) {
    let platforms: string[] = [];
    try {
      const raw = execFileSync("docker", ["buildx", "imagetools", "inspect", "--raw", image], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const index = JSON.parse(raw) as { manifests?: { platform?: { os?: string; architecture?: string } }[] };
      platforms = (index.manifests ?? []).map((m) => `${m.platform?.os}/${m.platform?.architecture}`);
    } catch (err) {
      problems.push(`${image} : inspection impossible (${err instanceof Error ? err.message.split("\n")[0] : "erreur"})`);
      continue;
    }
    const missing = REQUIRED_PLATFORMS.filter((pf) => !platforms.includes(pf));
    if (missing.length > 0) problems.push(`${image} : plateformes absentes ${missing.join(", ")}`);
    else console.log(`${image.split("@")[0]} : ${REQUIRED_PLATFORMS.join(" + ")} présents`);
  }
}

if (problems.length > 0) {
  console.error("Écarts de compatibilité de plateforme :\n- " + problems.join("\n- "));
  process.exitCode = 1;
} else {
  console.log("Compatibilité amd64/arm64 : OK");
}
