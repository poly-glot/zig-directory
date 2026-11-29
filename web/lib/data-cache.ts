export interface CacheOptions<T = unknown> {
  ttlMs: number;
  staleMs: number;
  isAuthoritative?: (error: unknown) => boolean;
  isStorable?: (value: T) => boolean;
}

export type Clock = () => number;

interface Entry<T> {
  value: T;
  loadedAt: number;
  checkedAt: number;
}

export const NEVER_EXPIRES: CacheOptions = {
  ttlMs: Infinity,
  staleMs: Infinity,
};

export class DataCache<T> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #loading = new Map<string, Promise<T>>();

  constructor(
    private readonly maxEntries: number,
    private readonly now: Clock = () => Date.now(),
  ) {}

  get size(): number {
    return this.#entries.size;
  }

  cached(
    key: string,
    options: CacheOptions<T>,
    loader: () => Promise<T>,
  ): Promise<T> {
    const entry = this.#entries.get(key);
    if (!entry) return this.#load(key, options, loader);

    const now = this.now();
    if (now - entry.loadedAt >= options.staleMs) {
      this.#entries.delete(key);
      return this.#load(key, options, loader);
    }

    this.#entries.delete(key);
    this.#entries.set(key, entry);

    if (now - entry.checkedAt >= options.ttlMs) {
      entry.checkedAt = now;
      this.#load(key, options, loader).catch((e) => {
        console.error(`refresh of ${key} failed:`, e);
      });
    }
    return Promise.resolve(entry.value);
  }

  refreshed(
    key: string,
    options: CacheOptions<T>,
    loader: () => Promise<T>,
  ): Promise<T> {
    return this.#load(key, options, loader);
  }

  #load(
    key: string,
    options: CacheOptions<T>,
    loader: () => Promise<T>,
  ): Promise<T> {
    const inFlight = this.#loading.get(key);
    if (inFlight) return inFlight;

    const load = Promise.resolve().then(loader).then((value) => {
      if (options.isStorable?.(value) ?? true) this.#store(key, value);
      return value;
    }, (e) => {
      if (options.isAuthoritative?.(e)) this.#entries.delete(key);
      throw e;
    }).finally(() => this.#loading.delete(key));

    this.#loading.set(key, load);
    return load;
  }

  #store(key: string, value: T): void {
    const now = this.now();
    this.#entries.delete(key);
    this.#entries.set(key, { value, loadedAt: now, checkedAt: now });

    if (this.#entries.size <= this.maxEntries) return;

    const oldest = this.#entries.keys().next().value;
    if (oldest !== undefined) this.#entries.delete(oldest);
  }
}
