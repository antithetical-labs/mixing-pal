import { invoke } from "@tauri-apps/api/core";
import { Bullet, Note } from "../notes/note";
import { Outcome } from "../notes/outcomes";
import { Exchange } from "../ui/thread";
import { ThreadKey } from "../ui/threadStore";

export interface BounceView {
  name: string;
  exists: boolean;
}

/** What Rust saved for a set: see src-tauri/src/threads.rs. */
export interface SavedThread {
  exchanges: Exchange[];
  /** null or empty means no goal set for this project yet (editable in the Set panel). */
  goal: string | null;
  /** Seconds since the epoch. */
  saved_at: number;
  note: Bullet[];
  next_bullet: number;
  outcomes: Outcome[];
  bounce?: BounceView | null;
  reference_ids?: string[];
}

export function loadThread(key: ThreadKey): Promise<SavedThread | null> {
  return invoke<SavedThread | null>("load_thread", { setId: key.id, setPath: key.path });
}

export function pickBounce(): Promise<BounceView | null> {
  return invoke<BounceView | null>("pick_bounce");
}

export function clearBounce(): Promise<void> {
  return invoke<void>("clear_bounce");
}

let writesLocked = false;
const pending = new Set<Promise<void>>();
const retry = new Map<string, () => Promise<void>>();
export function lockThreadSaves(locked: boolean): void { writesLocked = locked; }
export async function flushThreadSaves(): Promise<void> {
  await Promise.all([...pending]);
  for (const write of [...retry.values()]) await write();
}

export function saveThread(
  key: ThreadKey,
  exchanges: Exchange[],
  note: Note,
  outcomes: Outcome[],
  goal: string | null,
  rekeyFrom: ThreadKey | null = null,
  referenceIds?: string[],
): Promise<void> {
  if (writesLocked) return Promise.reject(new Error("Mixing Pal is preparing to restart."));
  // Only the caller knows when the displayed thread adopts a new ID.
  // A shared path alone cannot distinguish it from another indexed thread.
  if (rekeyFrom) retry.delete(rekeyFrom.id);
  const id = key.id;
  const write = (): Promise<void> => {
    const payload: Record<string, unknown> = {
      setId: key.id,
      setPath: key.path,
      exchanges,
      goal,
      note: note.bullets,
      nextBullet: note.next,
      outcomes,
    };
    if (referenceIds !== undefined) payload.referenceIds = referenceIds;
    const request = invoke<void>("save_thread", payload);
    pending.add(request);
    retry.set(id, write);
    void request.then(() => {
      pending.delete(request);
      if (retry.get(id) === write) retry.delete(id);
    }, () => { pending.delete(request); });
    return request;
  };
  return write();
}
