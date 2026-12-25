// Ultra-thin ESM passthrough for Loom WebRTC DataChannel RPC transport (`p2p.js`).
// Zero business logic: all framing, flow control, backpressure, chunking & probes run in pure Sidra WasmGC via `js.sdr`.
import { _invoke } from "./pair.mjs";

export function createDataChannelTransport(channel) {
  return _invoke("p2p.createTransport", channel);
}
