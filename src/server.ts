import { Firestore } from "@google-cloud/firestore";
import { PubSub } from "@google-cloud/pubsub";
import { buildApp } from "./app.ts";
import { PubSubBus } from "./bus.ts";
import { loadConfig } from "./config.ts";
import { OrderStore } from "./store.ts";

const config = loadConfig(process.env);
const app = buildApp({
  store: new OrderStore(new Firestore({ projectId: config.projectId })),
  bus: new PubSubBus(new PubSub({ projectId: config.projectId })),
  ordersTopic: config.ordersTopic,
  deadLetterTopic: config.deadLetterTopic,
  maxAttempts: config.maxAttempts,
  pushToken: config.pushToken,
  adminToken: config.adminToken,
  logLevel: config.logLevel,
});

// Cloud Run sends SIGTERM and gives the instance ten seconds.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    app.close().finally(() => process.exit(0));
  });
}

await app.listen({ port: config.port, host: "0.0.0.0" });
