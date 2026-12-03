import { buildApp } from "./api/app.js";
import { bootstrap } from "./bootstrap.js";

const rt = await bootstrap("api");
const app = await buildApp({ db: rt.db, config: rt.config, logger: rt.logger, services: rt.services });

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  rt.logger.info({ signal }, "arrêt gracieux de l'API");
  const timer = setTimeout(() => process.exit(1), 15_000);
  try {
    await app.close();
    await rt.db.end();
  } finally {
    clearTimeout(timer);
    process.exit(0);
  }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: rt.config.HTTP_HOST, port: rt.config.HTTP_PORT });
rt.logger.info({ port: rt.config.HTTP_PORT }, "API DTrader démarrée");
