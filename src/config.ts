import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  GOOGLE_CLOUD_PROJECT: z.string().min(1),
  ORDERS_TOPIC: z.string().min(1).default("orders"),
  DEAD_LETTER_TOPIC: z.string().min(1).default("orders-dead-letter"),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(5),
  PUSH_TOKEN: z.string().min(16).optional(),
  ADMIN_TOKEN: z.string().min(16).optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "silent"]).default("info"),
});

export interface Config {
  port: number;
  projectId: string;
  ordersTopic: string;
  deadLetterTopic: string;
  maxAttempts: number;
  pushToken: string | undefined;
  adminToken: string | undefined;
  logLevel: string;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`bad configuration\n${lines.join("\n")}`);
  }
  const e = parsed.data;
  return {
    port: e.PORT,
    projectId: e.GOOGLE_CLOUD_PROJECT,
    ordersTopic: e.ORDERS_TOPIC,
    deadLetterTopic: e.DEAD_LETTER_TOPIC,
    maxAttempts: e.MAX_ATTEMPTS,
    pushToken: e.PUSH_TOKEN,
    adminToken: e.ADMIN_TOKEN,
    logLevel: e.LOG_LEVEL,
  };
}
