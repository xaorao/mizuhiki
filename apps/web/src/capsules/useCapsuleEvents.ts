"use client";
/**
 * Reload when a capsule event arrives (an invite, an acceptance, a plan, a release). Shares the dashboard's one socket.
 * A burst of events (one action often sends several) becomes one reload, so the chain is read once, not once per event.
 */
import { useDebounced, useRoomEvents } from "@/rooms/useRoom";

export function useCapsuleEvents(reload: () => void): boolean {
  const soon = useDebounced(reload, 600);
  return useRoomEvents((kind) => {
    if (kind === "capsule") soon();
  });
}
