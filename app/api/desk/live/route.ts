import { json, guarded } from "@/lib/desk";
import { liveInfo } from "@/lib/livepub";

/**
 * GET /api/desk/live: where the desk's live channel is (lib/livepub.ts). { on: false } while it is off; else the relays,
 * the public key that signs its events, their kind and tag. tools/oma.sh listen reads it, then waits on those relays for
 * the next event of its problem and runs a beat.
 */
async function get() {
  return json(liveInfo(), 200);
}

export const GET = guarded(get);
