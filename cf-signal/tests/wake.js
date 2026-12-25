// Simulate eviction between every event. Only the runtime's sockets and alarm survive.
import { Room as Implementation } from "./worker.mjs";
export { default } from "./worker.mjs";

export class Room {
  constructor(ctx) {
    this.ctx = ctx;
  }
  fetch(req) {
    return new Implementation(this.ctx).fetch(req);
  }
  webSocketMessage(ws, message) {
    if (message === '{"t":"ping"}') throw Error("ping woke the DO");
    return new Implementation(this.ctx).webSocketMessage(ws, message);
  }
  webSocketClose(ws, code, reason, clean) {
    return new Implementation(this.ctx).webSocketClose(ws, code, reason, clean);
  }
  webSocketError(ws, error) {
    return new Implementation(this.ctx).webSocketError(ws, error);
  }
  alarm() {
    return new Implementation(this.ctx).alarm();
  }
}
