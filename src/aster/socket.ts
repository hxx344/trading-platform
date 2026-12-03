// Shared by the ASTER account stream (service/stream.ts) and the public depth stream (depth-stream.ts). The listen key and
// its renewal stay with the account stream.
/** The parts of a WebSocket the ASTER streams use, so tests can stand in for the venue. */
export interface SocketLike {
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'close', listener: (event: { code?: unknown; reason?: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: { message?: unknown }) => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}
