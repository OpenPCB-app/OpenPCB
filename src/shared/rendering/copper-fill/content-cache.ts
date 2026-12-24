/**
 * A bounded memory of answers that follow from their key alone: nothing but a
 * new key makes an entry wrong, so nothing ever clears it. The entry that was
 * used longest ago goes first.
 */
export class ContentCache<Value> {
  private readonly entries = new Map<string, { value: Value; bytes: number }>();
  private bytes = 0;

  constructor(
    private readonly limits: {
      maxBytes: number;
      /** These many of the last entries stay, however large they are. */
      minEntries: number;
    },
  ) {}

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): Value | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: Value, valueBytes: number): void {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
    const bytes = key.length + valueBytes;
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    for (const [old, entry] of this.entries) {
      if (
        this.bytes <= this.limits.maxBytes ||
        this.entries.size <= this.limits.minEntries
      ) {
        return;
      }
      this.entries.delete(old);
      this.bytes -= entry.bytes;
    }
  }
}
