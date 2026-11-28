import type { PubSub } from "@google-cloud/pubsub";

export interface InfraNames {
  ordersTopic: string;
  deadLetterTopic: string;
  pushSubscription: string;
  deadLetterSubscription: string;
}

export function namesFor(ordersTopic: string, deadLetterTopic: string): InfraNames {
  return {
    ordersTopic,
    deadLetterTopic,
    pushSubscription: `${ordersTopic}-push`,
    deadLetterSubscription: `${deadLetterTopic}-pull`,
  };
}

const ALREADY_EXISTS = 6;

async function ignoreExisting(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (err) {
    if ((err as { code?: number }).code !== ALREADY_EXISTS) throw err;
  }
}

// Creates the topics and subscriptions this service expects. Safe to run
// twice. Against real GCP this is the Terraform or gcloud job instead.
export async function ensureInfra(client: PubSub, names: InfraNames, pushEndpoint: string): Promise<void> {
  await ignoreExisting(client.createTopic(names.ordersTopic));
  await ignoreExisting(client.createTopic(names.deadLetterTopic));
  await ignoreExisting(
    client.topic(names.ordersTopic).createSubscription(names.pushSubscription, {
      pushConfig: { pushEndpoint },
      ackDeadlineSeconds: 20,
      retryPolicy: { minimumBackoff: { seconds: 1 }, maximumBackoff: { seconds: 30 } },
    }),
  );
  await ignoreExisting(
    client.topic(names.deadLetterTopic).createSubscription(names.deadLetterSubscription, { ackDeadlineSeconds: 20 }),
  );
}
