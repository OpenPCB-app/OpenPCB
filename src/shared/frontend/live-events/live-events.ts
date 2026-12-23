/**
 * Shared Server-Sent Events subscriptions for backend change streams.
 *
 * Browsers allow about six HTTP/1.1 connections per origin, so every
 * subscriber of one URL shares one `EventSource`. `onOpen` fires on every
 * (re)connect: events sent while no connection was open are gone, so a
 * subscriber must resync there.
 *
 * `EventSource` cannot send headers; this serves module routes outside the
 * app-token boundary only (`isPrivilegedLocalApiPath`).
 */
export interface LiveEventSubscriber {
  /** One parsed JSON data frame. */
  onEvent(event: unknown): void;
  onOpen(): void;
}

interface Stream {
  subscribers: Set<LiveEventSubscriber>;
  open: boolean;
  close(): void;
}

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

const streams = new Map<string, Stream>();

function openStream(url: string): Stream {
  let source: EventSource;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = RECONNECT_MIN_MS;
  const stream: Stream = {
    subscribers: new Set(),
    open: false,
    close() {
      source.close();
      if (timer) clearTimeout(timer);
    },
  };
  const connect = (): void => {
    timer = null;
    const current = new EventSource(url);
    source = current;
    current.onopen = () => {
      delay = RECONNECT_MIN_MS;
      stream.open = true;
      for (const subscriber of [...stream.subscribers]) subscriber.onOpen();
    };
    current.onmessage = (message: MessageEvent<string>) => {
      let event: unknown;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      for (const subscriber of [...stream.subscribers])
        subscriber.onEvent(event);
    };
    // The native retry never backs off and gives up on an HTTP error.
    current.onerror = () => {
      if (source !== current || timer) return;
      stream.open = false;
      current.close();
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    };
  };
  connect();
  return stream;
}

/** Returns the unsubscriber; the connection closes with its last subscriber. */
export function subscribeLiveEvents(
  url: string,
  subscriber: LiveEventSubscriber,
): () => void {
  let stream = streams.get(url);
  if (!stream) {
    stream = openStream(url);
    streams.set(url, stream);
  }
  const joined = stream;
  joined.subscribers.add(subscriber);
  if (joined.open) subscriber.onOpen();
  return () => {
    if (!joined.subscribers.delete(subscriber) || joined.subscribers.size > 0)
      return;
    joined.close();
    streams.delete(url);
  };
}
