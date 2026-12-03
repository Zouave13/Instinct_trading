import pino from "pino";
import { redactDeep, redactString } from "../security/redact.js";

export type Logger = pino.Logger;

export function createLogger(level: string, name: string, destination?: pino.DestinationStream): Logger {
  const options: pino.LoggerOptions = {
    name,
    level,
    base: { service: "dtrader", component: name },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        "req.headers.authorization",
        'req.headers["x-telegram-bot-api-secret-token"]',
        "req.headers.cookie",
        "headers.authorization",
        "*.privateKey",
        "*.secret",
        "*.passphrase"
      ],
      censor: "[REDACTED]"
    },
    serializers: {
      err: (err: unknown) => redactDeep(pino.stdSerializers.err(err as Error)),
      req: (req: { method?: string; url?: string; id?: string }) => ({
        method: req.method,
        url: req.url ? redactString(req.url) : undefined,
        id: req.id
      })
    },
    hooks: {
      logMethod(args, method) {
        const cleaned = args.map((a) => redactDeep(a)) as Parameters<typeof method>;
        method.apply(this, cleaned);
      }
    }
  };
  return destination ? pino(options, destination) : pino(options);
}
