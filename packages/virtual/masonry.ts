/**
 * The layout engine behind `VirtualMasonry` (`denext/virtual-masonry`): variable-height items
 * in N columns, each new item placed in the currently shortest column (column-balanced, as
 * Pinterest / `MasonryFlashList` do). An item keeps its column once placed — a late image load
 * only pushes the items below it in that column down, never reshuffles columns — and appends
 * are incremental. Each column's heights are backed by a {@linkcode SizeTree}, so `setSize()`
 * and `placement()` are O(log(N / C)) and `visible()` finds the first intersecting item per
 * column via `indexAt()` in O(C · log(N / C) + V).
 *
 * Costs: an append of k items is O(k · (columns + log(N / C))); a size change or placement
 * query is O(log(N / C)); a non-append data change re-places every item, carrying known sizes
 * over by key. Built for lists up to ~100k items (use `VirtualList` + `numColumns` for uniform
 * grids of millions).
 *
 * @module
 */

import { SizeTree } from "./size-tree.ts";

/** An item's placement. */
export interface MasonryPlacement {
  /** Its column. */
  readonly column: number;
  /** Px from the top of the layout. */
  readonly top: number;
  /** Its height. */
  readonly size: number;
}

/** A masonry layout over `count` items. */
export class MasonryLayout {
  #cols: number;
  #gap: number;
  #col: Int32Array = new Int32Array(0);
  #size: Float64Array = new Float64Array(0);
  #pos: Int32Array = new Int32Array(0);
  /** Per column: item indices in order. */
  #lists: number[][] = [];
  /** Per column: `SizeTree` storing `size + gap` per item for O(log(N/C)) offsets and updates. */
  #trees: SizeTree[] = [];
  #count = 0;

  /**
   * An empty layout.
   *
   * @param columns Number of columns (≥ 1).
   * @param rowGap Px between items in a column.
   */
  constructor(columns: number, rowGap = 0) {
    this.#cols = Math.max(1, Math.floor(columns));
    this.#gap = Math.max(0, rowGap);
    this.#reset();
  }

  /** Number of columns. */
  get columns(): number {
    return this.#cols;
  }

  /** Number of items placed. */
  get count(): number {
    return this.#count;
  }

  /** The layout's height (the tallest column). */
  get height(): number {
    let h = 0;
    for (const t of this.#trees) h = Math.max(h, t.total);
    return Math.max(0, h - (this.#count > 0 ? this.#gap : 0));
  }

  #reset(): void {
    this.#lists = Array.from({ length: this.#cols }, () => []);
    this.#trees = Array.from({ length: this.#cols }, () => new SizeTree(0, 0));
    this.#count = 0;
  }

  #grow(n: number): void {
    if (n <= this.#col.length) return;
    const cap = Math.max(n, this.#col.length * 2, 64);
    const col = new Int32Array(cap);
    col.set(this.#col);
    const size = new Float64Array(cap);
    size.set(this.#size);
    const pos = new Int32Array(cap);
    pos.set(this.#pos);
    this.#col = col;
    this.#size = size;
    this.#pos = pos;
  }

  /** Index of the currently shortest column. */
  #shortestColumn(): number {
    let c = 0;
    let min = this.#trees[0].total;
    for (let k = 1; k < this.#cols; k++) {
      const h = this.#trees[k].total;
      if (h < min) min = h, c = k;
    }
    return c;
  }

  /** Append items `[count, n)` with sizes from `sizeOf`, each into the shortest column. */
  append(n: number, sizeOf: (i: number) => number): void {
    this.#grow(n);
    for (let i = this.#count; i < n; i++) {
      const c = this.#shortestColumn();
      const size = Math.max(0, sizeOf(i));
      const pos = this.#lists[c].length;
      this.#col[i] = c;
      this.#size[i] = size;
      this.#pos[i] = pos;
      this.#lists[c].push(i);
      const tree = this.#trees[c];
      tree.resize(pos + 1);
      tree.set(pos, size + this.#gap);
    }
    this.#count = Math.max(this.#count, n);
  }

  /** Re-place every item (new data, new column count or gap). */
  rebuild(
    n: number,
    sizeOf: (i: number) => number,
    columns: number = this.#cols,
    rowGap: number = this.#gap,
  ): void {
    this.#cols = Math.max(1, Math.floor(columns));
    this.#gap = Math.max(0, rowGap);
    this.#reset();
    this.append(n, sizeOf);
  }

  /** Item `i`'s placement. */
  placement(i: number): MasonryPlacement {
    const c = this.#col[i];
    return { column: c, top: this.#trees[c].offsetOf(this.#pos[i]), size: this.#size[i] };
  }

  /** Item `i`'s current size. */
  sizeOf(i: number): number {
    return i >= 0 && i < this.#count ? this.#size[i] : 0;
  }

  /**
   * Set item `i`'s size; the items below it in its column move by the difference. Returns
   * the difference (0 when unchanged).
   */
  setSize(i: number, size: number): number {
    if (i < 0 || i >= this.#count || !(size >= 0)) return 0;
    const d = size - this.#size[i];
    if (d === 0) return 0;
    this.#size[i] = size;
    this.#trees[this.#col[i]].set(this.#pos[i], size + this.#gap);
    return d;
  }

  /** Push items of column `c` intersecting `[from, to)` into `out`. */
  #collectColumnVisible(c: number, from: number, to: number, out: number[]): void {
    const list = this.#lists[c];
    const tree = this.#trees[c];
    if (list.length === 0 || from >= tree.total) return;
    let k = from > 0 ? tree.indexAt(from) : 0;
    let top = k > 0 ? tree.offsetOf(k) : 0;
    while (k < list.length && top + this.#size[list[k]] <= from) {
      top += this.#size[list[k]] + this.#gap;
      k++;
    }
    for (; k < list.length && top < to; k++) {
      const i = list[k];
      out.push(i);
      top += this.#size[i] + this.#gap;
    }
  }

  /** Items intersecting `[from, to)`, in index order. */
  visible(from: number, to: number): number[] {
    if (to <= 0) return [];
    const out: number[] = [];
    for (let c = 0; c < this.#cols; c++) this.#collectColumnVisible(c, from, to, out);
    return out.sort((a, b) => a - b);
  }

  /** The column heights (for tests and diagnostics). */
  columnHeights(): number[] {
    return this.#trees.map((t, c) =>
      Math.max(0, t.total - (this.#lists[c].length > 0 ? this.#gap : 0))
    );
  }
}
