const encoder = new TextEncoder();
const KEEPALIVE_BYTES = encoder.encode(": keepalive\n\n");
const KEEPALIVE_MS = 15_000;

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
}

export class EventBroker {
  private clients = new Set<SseClient>();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  private ensureKeepalive(): void {
    if (this.keepaliveTimer !== null || this.clients.size === 0) return;
    this.keepaliveTimer = setInterval(() => {
      this.broadcastBytes(KEEPALIVE_BYTES);
    }, KEEPALIVE_MS);
  }

  private stopKeepaliveIfIdle(): void {
    if (this.clients.size === 0 && this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private removeClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    try {
      client.controller.close();
    } catch {
      // stream already closed
    }
    this.stopKeepaliveIfIdle();
  }

  private broadcastBytes(bytes: Uint8Array): void {
    for (const client of this.clients) {
      if (client.closed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.controller.enqueue(bytes);
      } catch {
        this.removeClient(client);
      }
    }
    this.stopKeepaliveIfIdle();
  }

  publish(event: string, payload: unknown): void {
    if (this.clients.size === 0) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    this.broadcastBytes(encoder.encode(msg));
  }

  createResponse(initialStatus: unknown, signal?: AbortSignal): Response {
    let clientRef: SseClient | null = null;

    const cleanup = () => {
      if (clientRef) {
        this.removeClient(clientRef);
        clientRef = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const client: SseClient = { controller, closed: false };
        clientRef = client;
        this.clients.add(client);
        this.ensureKeepalive();

        try {
          const initMsg = `event: status\ndata: ${JSON.stringify(initialStatus)}\n\n`;
          controller.enqueue(encoder.encode(initMsg));
        } catch {
          cleanup();
          return;
        }

        if (signal) {
          if (signal.aborted) {
            cleanup();
          } else {
            signal.addEventListener("abort", cleanup, { once: true });
          }
        }
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  closeAll(): void {
    for (const client of [...this.clients]) {
      this.removeClient(client);
    }
  }
}
