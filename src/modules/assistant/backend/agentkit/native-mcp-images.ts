/** AgentKit returns text only. A tool leaves its picture here and the endpoint puts it into the answer. */
export type McpImages = Map<string, Uint8Array>;

const IMAGE_KEY = "image_block";
/** An answer that never went out must not keep its picture for ever. */
const MAX_WAITING = 8;

/** Field for the tool's `modelData`; `withImages` swaps it for the picture. */
export function imageField(images: McpImages, png: Uint8Array): Record<string, string> {
  const id = crypto.randomUUID();
  images.set(id, png);
  for (const old of [...images.keys()].slice(0, -MAX_WAITING)) images.delete(old);
  return { [IMAGE_KEY]: id };
}

type Block = { type: string; text?: string };

/** One JSON-RPC message; anything without a waiting picture stays as it is, byte for byte. */
function insertImage(json: string, images: McpImages): string {
  const id = [...images.keys()].find((key) => json.includes(key));
  if (!id) return json;
  const png = images.get(id)!;
  images.delete(id);
  const message = JSON.parse(json) as { result?: { content?: Block[] } };
  const content = message.result?.content;
  const text = content?.find((block) => block.type === "text" && block.text?.includes(id));
  if (!content || !text) return json;
  const { [IMAGE_KEY]: _id, ...data } = JSON.parse(text.text!) as Record<string, unknown>;
  text.text = JSON.stringify(data);
  // Codex scales pictures down unless told otherwise; pad numbers and pin names would be lost.
  content.push({ type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png", _meta: { "codex/imageDetail": "original" } } as Block);
  return JSON.stringify(message);
}

const EVENT_END = "\n\n";

/** The transport answers a call as an event stream, and the tool runs while that stream is open. */
export function withImages(response: Response, images: McpImages): Response {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  let waiting = "";
  const events = new TransformStream<string, string>({
    transform(chunk, controller) {
      const parts = (waiting + chunk).split(EVENT_END);
      waiting = parts.pop()!;
      for (const event of parts) controller.enqueue(event.replace(/^data: ?(.+)$/m, (_line, json: string) => `data: ${insertImage(json, images)}`) + EVENT_END);
    },
    flush(controller) { if (waiting) controller.enqueue(waiting); },
  });
  const body = response.body.pipeThrough(new TextDecoderStream() as TransformStream<Uint8Array, string>).pipeThrough(events).pipeThrough(new TextEncoderStream());
  return new Response(body, { status: response.status, headers: response.headers });
}
