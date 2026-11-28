const PUBSUB = process.env.PUBSUB_EMULATOR_HOST ?? "localhost:8085";
const FIRESTORE = process.env.FIRESTORE_EMULATOR_HOST ?? "localhost:8080";

async function up(hostPort: string): Promise<boolean> {
  try {
    const res = await fetch(`http://${hostPort}/`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

// The integration tests need both emulators. Failing here, with the command to
// run, beats forty tests each timing out on a connection error.
export default async function setup(): Promise<void> {
  const missing: string[] = [];
  if (!(await up(PUBSUB))) missing.push(`Pub/Sub emulator at ${PUBSUB}`);
  if (!(await up(FIRESTORE))) missing.push(`Firestore emulator at ${FIRESTORE}`);
  if (missing.length > 0) {
    throw new Error(`Not reachable: ${missing.join(", ")}. Start them with: npm run emulators`);
  }
}
