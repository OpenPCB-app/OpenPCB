/**
 * Design change notifications: ids and revisions only, published after commit
 * and relayed by `GET /events`. Consumers refetch; an event never carries
 * design data.
 */
export interface DesignEvent {
  type:
    | "design.created"
    | "design.changed"
    | "design.renamed"
    | "design.deleted";
  designId: string;
  /** Head revision after the change; null once the design is gone. */
  revision: number | null;
}

interface Subscriber {
  listener: (event: DesignEvent) => void;
  onEnd?: () => void;
}

export class DesignEventBus {
  private readonly subscribers = new Set<Subscriber>();

  /** The write is already durable here, so a listener failure must not reach the writer. */
  publish(event: DesignEvent): void {
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.listener(event);
      } catch {
        // Isolated per subscriber.
      }
    }
  }

  subscribe(
    listener: (event: DesignEvent) => void,
    onEnd?: () => void,
  ): () => void {
    const subscriber: Subscriber = { listener, onEnd };
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  /** Release every subscriber; an open stream would otherwise hold the HTTP server open on shutdown. */
  endAll(): void {
    for (const subscriber of [...this.subscribers]) {
      this.subscribers.delete(subscriber);
      subscriber.onEnd?.();
    }
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }
}

const buses = new WeakMap<object, DesignEventBus>();

/** One bus per database client: the routes store and the SDK store share it. */
export function designEventsFor(db: object): DesignEventBus {
  let bus = buses.get(db);
  if (!bus) {
    bus = new DesignEventBus();
    buses.set(db, bus);
  }
  return bus;
}

const HEARTBEAT_MS = 15_000;
/** Frames a client may leave unread before its stream is ended. */
const MAX_BUFFERED_FRAMES = 256;

/**
 * The bus as an SSE response. A client that stops reading is disconnected
 * rather than buffered for: it resyncs when it reconnects, so dropped events
 * cost it nothing.
 */
export function designEventStream(
  bus: DesignEventBus,
  signal: AbortSignal,
  options: { heartbeatMs?: number; maxBufferedFrames?: number } = {},
): Response {
  const encoder = new TextEncoder();
  let release = (): void => {};
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false;
        const close = (): void => {
          if (closed) return;
          closed = true;
          unsubscribe();
          clearInterval(heartbeat);
          signal.removeEventListener("abort", close);
          try {
            controller.close();
          } catch {
            // Already cancelled by the reader.
          }
        };
        const send = (frame: string): void => {
          if (closed) return;
          if ((controller.desiredSize ?? 0) <= 0) return close();
          controller.enqueue(encoder.encode(frame));
        };
        const unsubscribe = bus.subscribe(
          (event) => send(`data: ${JSON.stringify(event)}\n\n`),
          close,
        );
        const heartbeat = setInterval(
          () => send(": heartbeat\n\n"),
          options.heartbeatMs ?? HEARTBEAT_MS,
        );
        release = close;
        send(": connected\n\n");
        if (signal.aborted) close();
        else signal.addEventListener("abort", close);
      },
      cancel() {
        release();
      },
    },
    { highWaterMark: options.maxBufferedFrames ?? MAX_BUFFERED_FRAMES },
  );
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
