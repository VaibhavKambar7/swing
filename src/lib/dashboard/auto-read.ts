export const AUTO_READ_DELAY_MS = 30 * 60 * 1000;
export const AUTO_READ_TICK_MS = 5 * 1000;

export type AutoReadKey = {
  kind: "announcement" | "movement" | "briefing";
  id: string;
  version: string;
};

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export function createMemoryStorage(): StorageLike {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

export function autoReadStorageKey(part: "elapsed" | "suppressed", key: AutoReadKey) {
  return `swing:auto-read:v1:${part}:${key.kind}:${key.id}:${key.version}`;
}

export function readAutoReadElapsed(storage: StorageLike, key: AutoReadKey) {
  try {
    const raw = storage.getItem(autoReadStorageKey("elapsed", key));
    if (!raw) return 0;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

export function writeAutoReadElapsed(storage: StorageLike, key: AutoReadKey, elapsedMs: number) {
  try {
    storage.setItem(autoReadStorageKey("elapsed", key), String(Math.max(0, Math.floor(elapsedMs))));
  } catch {}
}

export function isAutoReadSuppressed(storage: StorageLike, key: AutoReadKey) {
  try {
    return storage.getItem(autoReadStorageKey("suppressed", key)) === "1";
  } catch {
    return false;
  }
}

export function suppressAutoRead(storage: StorageLike, key: AutoReadKey) {
  try {
    storage.removeItem(autoReadStorageKey("elapsed", key));
    storage.setItem(autoReadStorageKey("suppressed", key), "1");
  } catch {}
}

export function clearAutoReadState(storage: StorageLike, key: AutoReadKey) {
  try {
    storage.removeItem(autoReadStorageKey("elapsed", key));
    storage.removeItem(autoReadStorageKey("suppressed", key));
  } catch {}
}

function defaultMonotonicNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

export type AutoReadTrackerOptions = {
  storage: StorageLike;
  key: AutoReadKey;
  isVisible: () => boolean;
  onDue: () => void;
  now?: () => number;
  delayMs?: number;
  tickMs?: number;
};

export class AutoReadTracker {
  private readonly storage: StorageLike;
  private readonly key: AutoReadKey;
  private readonly isVisible: () => boolean;
  private readonly onDue: () => void;
  private readonly now: () => number;
  private readonly delayMs: number;
  private readonly tickMs: number;
  private elapsedMs: number;
  private visibleSince: number | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private suppressed: boolean;
  private dueFired = false;
  private disposed = false;

  constructor(options: AutoReadTrackerOptions) {
    this.storage = options.storage;
    this.key = options.key;
    this.isVisible = options.isVisible;
    this.onDue = options.onDue;
    this.now = options.now ?? defaultMonotonicNow;
    this.delayMs = options.delayMs ?? AUTO_READ_DELAY_MS;
    this.tickMs = options.tickMs ?? AUTO_READ_TICK_MS;
    this.suppressed = isAutoReadSuppressed(this.storage, this.key);
    this.elapsedMs = this.suppressed ? 0 : readAutoReadElapsed(this.storage, this.key);
  }

  start() {
    if (this.disposed || this.dueFired) return;
    if (this.suppressed) {
      this.elapsedMs = 0;
      return;
    }
    if (this.interval === null) {
      this.interval = setInterval(() => this.tick(), this.tickMs);
    }
    this.tick();
  }

  sync() {
    this.tick();
  }

  pause() {
    if (this.disposed || this.dueFired) return;
    this.pauseAt(this.now());
  }

  tick() {
    if (this.disposed || this.dueFired) return;
    if (this.suppressed) {
      this.pauseAt(this.now());
      return;
    }
    const now = this.now();
    if (!this.isVisible()) {
      this.pauseAt(now);
      return;
    }
    if (this.visibleSince === null) {
      this.visibleSince = now;
    } else {
      const delta = Math.max(0, now - this.visibleSince);
      if (delta > 0) {
        this.visibleSince = now;
        this.addElapsed(delta);
      }
    }
    if (this.elapsedMs >= this.delayMs) this.fireDue();
  }

  suppress() {
    this.suppressed = true;
    this.elapsedMs = 0;
    this.visibleSince = null;
    this.clearInterval();
    suppressAutoRead(this.storage, this.key);
  }

  complete() {
    this.dueFired = true;
    this.elapsedMs = 0;
    this.visibleSince = null;
    this.clearInterval();
    clearAutoReadState(this.storage, this.key);
  }

  dispose() {
    if (this.disposed) return;
    if (!this.dueFired) this.pauseAt(this.now());
    this.disposed = true;
    this.clearInterval();
  }

  get elapsed() {
    return this.elapsedMs;
  }

  get isSuppressed() {
    return this.suppressed;
  }

  private pauseAt(now: number) {
    if (this.visibleSince === null) return;
    const delta = Math.max(0, now - this.visibleSince);
    this.visibleSince = null;
    if (delta > 0) this.addElapsed(delta);
  }

  private addElapsed(delta: number) {
    this.elapsedMs += delta;
    writeAutoReadElapsed(this.storage, this.key, this.elapsedMs);
  }

  private clearInterval() {
    if (this.interval === null) return;
    globalThis.clearInterval(this.interval);
    this.interval = null;
  }

  private fireDue() {
    if (this.dueFired) return;
    this.dueFired = true;
    this.visibleSince = null;
    this.clearInterval();
    this.onDue();
  }
}
