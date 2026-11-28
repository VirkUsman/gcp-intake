import { PubSub } from "@google-cloud/pubsub";
import { loadConfig } from "./config.ts";
import { ensureInfra, namesFor } from "./infra.ts";

// Creates topics and subscriptions. Meant for the emulators; on real GCP use
// deploy/deploy.sh or your own Terraform.
const config = loadConfig(process.env);
const endpoint = process.env.PUSH_ENDPOINT;
if (!endpoint) {
  console.error("PUSH_ENDPOINT is required, for example http://localhost:8080/pubsub/push?token=...");
  process.exit(2);
}
const client = new PubSub({ projectId: config.projectId });
const names = namesFor(config.ordersTopic, config.deadLetterTopic);
await ensureInfra(client, names, endpoint);
await client.close();
console.log(`ready: ${names.ordersTopic}, ${names.deadLetterTopic}, ${names.pushSubscription}, ${names.deadLetterSubscription}`);
