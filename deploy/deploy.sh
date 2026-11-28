#!/usr/bin/env bash
# NEVER RUN. Written from the gcloud documentation and not executed against a
# real project, because this service has only ever run on the emulators.
# Read every line and expect to fix it before the first real use.
#
#   PROJECT=my-project REGION=europe-west1 ./deploy/deploy.sh
set -euo pipefail

: "${PROJECT:?set PROJECT}"
: "${REGION:?set REGION}"
SERVICE=gcp-intake
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/apps/${SERVICE}:$(git rev-parse --short HEAD)"
PUSH_TOKEN="${PUSH_TOKEN:?set PUSH_TOKEN, 16 or more characters}"

gcloud services enable run.googleapis.com firestore.googleapis.com pubsub.googleapis.com --project "$PROJECT"

gcloud builds submit --tag "$IMAGE" --project "$PROJECT" .

gcloud run deploy "$SERVICE" \
  --image "$IMAGE" --region "$REGION" --project "$PROJECT" \
  --set-env-vars "GOOGLE_CLOUD_PROJECT=${PROJECT},PUSH_TOKEN=${PUSH_TOKEN}" \
  --allow-unauthenticated

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --project "$PROJECT" --format 'value(status.url)')"

gcloud pubsub topics create orders --project "$PROJECT" || true
gcloud pubsub topics create orders-dead-letter --project "$PROJECT" || true
gcloud pubsub subscriptions create orders-push \
  --topic orders --project "$PROJECT" \
  --push-endpoint "${URL}/pubsub/push?token=${PUSH_TOKEN}" \
  --min-retry-delay 1s --max-retry-delay 30s || true
gcloud pubsub subscriptions create orders-dead-letter-pull \
  --topic orders-dead-letter --project "$PROJECT" || true
