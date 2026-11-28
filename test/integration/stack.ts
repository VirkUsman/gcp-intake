import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Firestore } from "@google-cloud/firestore";
import { PubSub } from "@google-cloud/pubsub";
import type { FastifyInstance } from "fastify";
import { buildApp, type AppDeps } from "../../src/app.ts";
import { PubSubBus } from "../../src/bus.ts";
import { ensureInfra, namesFor, type InfraNames } from "../../src/infra.ts";
import { OrderStore } from "../../src/store.ts";

process.env.PUBSUB_EMULATOR_HOST ??= "localhost:8085";
process.env.FIRESTORE_EMULATOR_HOST ??= "localhost:8080";
// Skip the probe for the GCE metadata server, which only slows the emulator runs down.
process.env.METADATA_SERVER_DETECTION ??= "none";

// How the emulator container reaches the test process. docker-compose.yml maps
// host.docker.internal to the host gateway so this works on Linux runners too.
const PUSH_HOST = process.env.PUSH_HOST ?? "host.docker.internal";
export const PUSH_TOKEN = "push-token-0123456789";

export interface Stack {
  projectId: string;
  firestore: Firestore;
  pubsub: PubSub;
  store: OrderStore;
  bus: PubSubBus;
  names: InfraNames;
  app: FastifyInstance | null;
  baseUrl: string;
  close(): Promise<void>;
}

// A fresh project id gives a fresh, empty Firestore and Pub/Sub namespace on
// the emulators, so test files cannot see each other's data.
export function newProjectId(): string {
  return `t-${randomUUID().slice(0, 8)}`;
}

export interface StackOptions {
  serve?: boolean;
  maxAttempts?: number;
  processor?: AppDeps["processor"];
}

export async function startStack(opts: StackOptions = {}): Promise<Stack> {
  const projectId = newProjectId();
  const firestore = new Firestore({ projectId });
  const pubsub = new PubSub({ projectId });
  const store = new OrderStore(firestore);
  const bus = new PubSubBus(pubsub);
  const names = namesFor("orders", "orders-dead-letter");

  const stack: Stack = {
    projectId,
    firestore,
    pubsub,
    store,
    bus,
    names,
    app: null,
    baseUrl: "",
    async close() {
      await stack.app?.close();
      await pubsub.close();
      await firestore.terminate();
    },
  };

  if (opts.serve) {
    const app = buildApp({
      store,
      bus,
      ordersTopic: names.ordersTopic,
      deadLetterTopic: names.deadLetterTopic,
      maxAttempts: opts.maxAttempts ?? 5,
      pushToken: PUSH_TOKEN,
      adminToken: "admin-token-0123456789",
      processor: opts.processor,
    });
    await app.listen({ port: 0, host: "0.0.0.0" });
    const port = (app.server.address() as AddressInfo).port;
    stack.app = app;
    stack.baseUrl = `http://127.0.0.1:${port}`;
    await ensureInfra(pubsub, names, `http://${PUSH_HOST}:${port}/pubsub/push?token=${PUSH_TOKEN}`);
  } else {
    await ensureInfra(pubsub, names, "http://127.0.0.1:1/unused");
  }
  return stack;
}

export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 30000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

// Pull from a topic's pull subscription until n messages arrive.
export async function pullMessages(
  pubsub: PubSub,
  subscription: string,
  n: number,
  timeoutMs = 30000,
): Promise<{ data: string; attributes: Record<string, string> }[]> {
  const sub = pubsub.subscription(subscription);
  const got: { data: string; attributes: Record<string, string> }[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      void sub.close();
      reject(new Error(`pulled ${got.length} of ${n} from ${subscription}`));
    }, timeoutMs);
    sub.on("message", (m) => {
      got.push({ data: m.data.toString("utf8"), attributes: { ...m.attributes } });
      m.ack();
      if (got.length >= n) {
        clearTimeout(timer);
        void sub.close().then(() => resolve());
      }
    });
    sub.on("error", reject);
  });
  return got;
}
