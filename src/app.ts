import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { Bus } from "./bus.ts";
import { orderInputSchema, validIdempotencyKey } from "./order.ts";
import { republishPending, takeOrder } from "./intake.ts";
import type { Orders, Processor } from "./store.ts";
import { handlePush } from "./worker.ts";

export interface AppDeps {
  store: Orders;
  bus: Bus;
  ordersTopic: string;
  deadLetterTopic: string;
  maxAttempts: number;
  pushToken?: string | undefined;
  adminToken?: string | undefined;
  processor?: Processor | undefined;
  logLevel?: string;
}

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The push endpoint carries its shared secret in the query string, because
// that is the only thing a Pub/Sub push config can add to the URL. Keep it out
// of the request log.
export function redactUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/g, "$1[redacted]");
}

export function buildApp(deps: AppDeps, logStream?: { write(line: string): void }): FastifyInstance {
  const app = Fastify({
    logger: {
      level: deps.logLevel ?? "silent",
      serializers: {
        req: (req: FastifyRequest) => ({ method: req.method, url: redactUrl(req.url), remoteAddress: req.ip }),
      },
      ...(logStream ? { stream: logStream } : {}),
    },
    bodyLimit: 256 * 1024,
  });
  const intakeDeps = {
    store: deps.store,
    bus: deps.bus,
    ordersTopic: deps.ordersTopic,
    log: { warn: (obj: object, msg: string) => app.log.warn(obj, msg) },
  };

  app.get("/healthz", async () => ({ ok: true }));

  app.post("/orders", async (req, reply) => {
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !validIdempotencyKey(key)) {
      return reply.code(400).send({ error: "Idempotency-Key header is required, 8 to 128 printable characters" });
    }
    const parsed = orderInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid order",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    const result = await takeOrder(intakeDeps, parsed.data, key);
    if (result.kind === "conflict") {
      return reply.code(422).send({ error: "Idempotency-Key was already used with a different body" });
    }
    const code = result.kind === "replay" ? 200 : result.published ? 201 : 202;
    return reply.code(code).send({ order: result.order, published: result.published });
  });

  app.get<{ Params: { id: string } }>("/orders/:id", async (req, reply) => {
    const order = await deps.store.get(req.params.id);
    if (!order) return reply.code(404).send({ error: "no such order" });
    return order;
  });

  app.post("/pubsub/push", async (req: FastifyRequest<{ Querystring: { token?: string } }>, reply) => {
    if (deps.pushToken && !sameSecret(req.query.token, deps.pushToken)) {
      return reply.code(401).send({ error: "bad token" });
    }
    const result = await handlePush(
      {
        store: deps.store,
        bus: deps.bus,
        deadLetterTopic: deps.deadLetterTopic,
        maxAttempts: deps.maxAttempts,
        ...(deps.processor ? { processor: deps.processor } : {}),
      },
      req.body,
    );
    return reply.code(result.status).send({ outcome: result.outcome });
  });

  app.post("/internal/republish", async (req, reply) => {
    if (!deps.adminToken) return reply.code(404).send({ error: "disabled" });
    if (!sameSecret(req.headers["x-admin-token"], deps.adminToken)) {
      return reply.code(401).send({ error: "bad token" });
    }
    return republishPending(intakeDeps);
  });

  return app;
}
