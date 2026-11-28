import { PubSub } from "@google-cloud/pubsub";

export interface Bus {
  publish(topic: string, payload: object, attributes?: Record<string, string>): Promise<string>;
}

export class PubSubBus implements Bus {
  constructor(private readonly client: PubSub) {}

  async publish(topic: string, payload: object, attributes: Record<string, string> = {}): Promise<string> {
    const t = this.client.topic(topic, { batching: { maxMilliseconds: 1, maxMessages: 1 } });
    return t.publishMessage({ data: Buffer.from(JSON.stringify(payload)), attributes });
  }
}

export interface OrderEvent {
  type: "order.accepted";
  version: 1;
  orderId: string;
}

export function orderEvent(orderId: string): OrderEvent {
  return { type: "order.accepted", version: 1, orderId };
}
