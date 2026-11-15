import type { OutputEvent } from "./protocol.ts";

export interface StoredOutputEvent {
  sequence: number;
  event: OutputEvent;
}
