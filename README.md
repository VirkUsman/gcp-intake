# gcp-intake

An order intake service shaped for Cloud Run, in TypeScript on Node 24 with Fastify.
`POST /orders` stores the order in Firestore and publishes an event to Pub/Sub.
The same service has a push endpoint that Pub/Sub calls for each event.
That endpoint marks the order processed once, retries failures, and sends what it cannot process to a dead-letter topic.

**Never deployed to real GCP.**
Everything here ran against Google's Pub/Sub and Firestore emulators in Docker, and nowhere else.
`deploy/deploy.sh` was written from the gcloud docs and has never been executed.

## Request path

```
client --POST /orders (Idempotency-Key)--> intake
   1. Firestore transaction: idempotency doc + order doc (publishState "pending")
   2. publish order.accepted to topic "orders"
   3. mark order publishState "published"

Pub/Sub --push--> POST /pubsub/push?token=...
   Firestore transaction: processed/{orderId} exists? ack as duplicate
                          otherwise mark order processed, create processed/{orderId}
   200 = ack. 500 = nack, Pub/Sub redelivers.
   After MAX_ATTEMPTS failures for one message id: publish to "orders-dead-letter", ack.
```

Routes: `POST /orders`, `GET /orders/:id`, `POST /pubsub/push`, `POST /internal/republish` (needs `ADMIN_TOKEN`), `GET /healthz`.

Responses from `POST /orders`: 201 created and published, 202 stored but the publish failed, 200 replay of a key already seen, 400 invalid body or missing key, 422 the key was used with a different body.

## Try it locally

Needs Node 22 or newer and Docker.

```
npm ci
npm run emulators          # Pub/Sub on :8085, Firestore on :8080
npm test                   # unit + integration
npm run emulators:down
```

To run the service itself against the emulators:

```
npm run build
export GOOGLE_CLOUD_PROJECT=local-dev PUBSUB_EMULATOR_HOST=localhost:8085 FIRESTORE_EMULATOR_HOST=localhost:8080
export PUSH_TOKEN=local-push-token-0123 PORT=8081
PUSH_ENDPOINT="http://host.docker.internal:8081/pubsub/push?token=$PUSH_TOKEN" npm run provision
npm start
```

`host.docker.internal` is how the emulator container reaches a process on the host.
`docker-compose.yml` maps it to the host gateway, so it also works on Linux.

Cloud Run settings: `PORT` is read from the environment (default 8080), `SIGTERM` closes the server, and the image runs as the `node` user.

## What the tests cover

87 tests (M, `npx vitest run`): 53 unit, 34 integration.
The full run takes about 25 seconds against warm emulators (M, one laptop).

| File | Tests | Runs against |
|---|---|---|
| `test/unit/order.test.ts` | 19 | nothing: schema limits, integer totals, canonical hashing, key format |
| `test/unit/config.test.ts` | 5 | nothing: defaults, `PORT`, refusing bad config |
| `test/unit/worker.test.ts` | 12 | in-memory store and fake bus: ack codes, duplicates, attempt counting, dead-lettering |
| `test/unit/app.test.ts` | 17 | Fastify `inject` with fakes: status codes, token checks, log redaction |
| `test/integration/store.test.ts` | 16 | Firestore emulator: transactions, 12 racing requests with one key, 10 racing deliveries |
| `test/integration/bus.test.ts` | 6 | Pub/Sub emulator: topics, subscriptions, publish and pull |
| `test/integration/intake.test.ts` | 5 | both: publish failure leaves the order pending, sweep, replay |
| `test/integration/push.test.ts` | 7 | both, with a real push subscription calling the server over HTTP |

The push tests include the retry path.
A processor that always throws is delivered three times by the emulator, then the message is in the dead-letter subscription and the order is `failed`.
That took about 3.6 seconds on the emulator.

Each integration file uses a new random project id, which gives it an empty Firestore and Pub/Sub on the emulators, so files do not see each other's data.
`test/global-setup.ts` stops the run with the command to start the emulators if either one is unreachable, instead of letting every test time out.

CI (`.github/workflows/ci.yml`) starts the same two containers with `docker compose up --wait`, then runs lint, typecheck, unit tests, integration tests, the build and a `docker build`.

## Decisions

**Write first, publish second.**
The order and its idempotency record commit together, then the publish happens.
If the publish fails the order stays `pending` and the client gets 202.
A retry of the same request publishes it, and `POST /internal/republish` sweeps all pending orders.
The other order, publish then write, can announce an order that does not exist.

**Two dedupe layers.**
The `Idempotency-Key` header stops a client retry from making a second order.
The `processed/{orderId}` document, created in the same transaction that marks the order processed, stops a redelivered or double-published event from being worked twice.
Deduping on order id rather than message id means a republish after an ambiguous failure, which gets a new message id, is also caught.

**Attempts are counted in Firestore.**
Pub/Sub has its own `deadLetterPolicy`, but it needs IAM grants on the subscription and I could not check how the emulator treats it.
The service counts failures per message id in an `attempts` collection instead, and publishes to the dead-letter topic itself.
If that publish fails, the handler answers 500 so the message comes back and nothing is lost.
An unreadable payload goes to the dead-letter topic on the first delivery, since retrying it cannot help.

**The processor runs inside a transaction.**
Firestore may run a transaction body more than once under contention, so the processor passed to `store.process` must have no side effects.
Here it picks a warehouse from the currency.
Real work (a call to another service) would belong after the commit, driven by the processed state.

**Plain Firestore queries.**
`listPending` filters on one field with no `orderBy`, so production Firestore would not ask for a composite index.
The emulator does not enforce indexes, so that is a design choice I could not test.

## Known gaps

- Not run on real GCP. Cold starts, IAM, Firestore indexes, quotas and real Pub/Sub timing are all untested.
- The emulator's retry timing is not Pub/Sub's. The subscription is created with a 1 to 30 second retry policy, and I did not check whether the emulator applies it.
- Push authentication is a shared token in the query string, redacted in logs. Pub/Sub can sign its pushes with an OIDC token, and verifying that is the proper check. It is not implemented.
- Nothing calls `/internal/republish` on a schedule. On GCP that would be Cloud Scheduler, which is not set up here.
- No replay tool for the dead-letter topic. Messages sit in `orders-dead-letter-pull` until someone reads them.
- `processed` and `attempts` documents never expire. A Firestore TTL policy would be needed to cap them.
- Timestamps are stored as ISO strings, not Firestore timestamps.
- Under heavy contention on one document the emulator is slow: 12 requests with one key took about 3.5 seconds (M). Real Firestore behaves differently.
- No ordering guarantee between events for different orders, and none is needed here.
- `deploy/deploy.sh` has never been executed.

## Layout

```
src/config.ts     environment parsing
src/order.ts      schema, totals, canonical JSON hash, key rules
src/store.ts      Firestore transactions: accept, process, attempts
src/intake.ts     write then publish, republish sweep
src/worker.ts     push envelope handling, dead-lettering
src/app.ts        Fastify routes
src/infra.ts      topics and subscriptions for the emulators
src/server.ts     Cloud Run entry point
src/provision.ts  npm run provision
test/             unit/, integration/, fakes.ts
deploy/deploy.sh  gcloud commands, never run
```

MIT licence.
