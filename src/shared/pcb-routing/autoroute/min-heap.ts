/** Binary-key heap over node numbers; four children, no allocation per push. */
export class MinHeap {
  size = 0;
  private keys = new Float64Array(1 << 12);
  private items = new Int32Array(1 << 12);

  clear(): void {
    this.size = 0;
  }

  push(key: number, item: number): void {
    if (this.size === this.keys.length) {
      const grownKeys = new Float64Array(this.size * 2);
      grownKeys.set(this.keys);
      this.keys = grownKeys;
      const grownItems = new Int32Array(this.size * 2);
      grownItems.set(this.items);
      this.items = grownItems;
    }
    const { keys, items } = this;
    let i = this.size;
    this.size += 1;
    while (i > 0) {
      const parent = (i - 1) >> 2;
      if (keys[parent]! <= key) break;
      keys[i] = keys[parent]!;
      items[i] = items[parent]!;
      i = parent;
    }
    keys[i] = key;
    items[i] = item;
  }

  pop(): number {
    const { keys, items } = this;
    const top = items[0]!;
    this.size -= 1;
    const n = this.size;
    if (n === 0) return top;
    const key = keys[n]!;
    const item = items[n]!;
    let i = 0;
    for (;;) {
      const first = i * 4 + 1;
      if (first >= n) break;
      let best = first;
      const last = Math.min(first + 4, n);
      for (let c = first + 1; c < last; c += 1) {
        if (keys[c]! < keys[best]!) best = c;
      }
      if (keys[best]! >= key) break;
      keys[i] = keys[best]!;
      items[i] = items[best]!;
      i = best;
    }
    keys[i] = key;
    items[i] = item;
    return top;
  }
}
