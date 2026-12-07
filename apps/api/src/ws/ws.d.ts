/**
 * Minimal type declarations for `ws` 8.21.0 (the API's WebSocket server). Only the surface ws/hub.ts uses;
 * `@types/ws` is not a dependency (one fewer package to pin).
 */
declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';
  import { EventEmitter } from 'node:events';

  export class WebSocket extends EventEmitter {
    /** client side (tests): ws://… with optional headers (e.g. the session cookie) */
    constructor(url: string, options?: { headers?: Record<string, string> });
    static readonly OPEN: number;
    readonly readyState: number;
    send(data: string): void;
    ping(): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: 'message', listener: (data: Buffer) => void): this;
    on(event: 'close', listener: () => void): this;
    on(event: 'pong', listener: () => void): this;
    on(event: 'error', listener: (e: Error) => void): this;
    on(event: 'open', listener: () => void): this;
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options: { noServer: true; maxPayload?: number });
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      cb: (ws: WebSocket, req: IncomingMessage) => void,
    ): void;
    close(cb?: () => void): void;
  }
}
