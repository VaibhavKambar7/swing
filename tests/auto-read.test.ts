import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_READ_DELAY_MS,
  AutoReadTracker,
  clearAutoReadState,
  createMemoryStorage,
  isAutoReadSuppressed,
  readAutoReadElapsed,
  type AutoReadKey,
  type StorageLike,
} from "../src/lib/dashboard/auto-read";

const announcement: AutoReadKey = {
  kind: "announcement",
  id: "11111111-1111-4111-8111-111111111111",
  version: "22222222-2222-4222-8222-222222222222",
};

function setup(options: { storage?: StorageLike; key?: AutoReadKey; visible?: () => boolean } = {}) {
  const storage = options.storage ?? createMemoryStorage();
  const key = options.key ?? announcement;
  const onDue = vi.fn();
  const tracker = new AutoReadTracker({
    storage,
    key,
    isVisible: options.visible ?? (() => true),
    onDue,
    now: () => Date.now(),
  });
  return { storage, key, onDue, tracker };
}

describe("delayed visible auto-read tracking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("becomes due after 30 minutes of visible time and fires only once", () => {
    const { tracker, onDue } = setup();
    tracker.start();
    vi.advanceTimersByTime(AUTO_READ_DELAY_MS - 1000);
    expect(onDue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(onDue).toHaveBeenCalledTimes(1);
    expect(tracker.elapsed).toBeGreaterThanOrEqual(AUTO_READ_DELAY_MS);
    vi.advanceTimersByTime(AUTO_READ_DELAY_MS);
    expect(onDue).toHaveBeenCalledTimes(1);
    tracker.dispose();
  });

  it("pauses when the document is hidden and resumes without counting hidden time", () => {
    let visible = true;
    const { tracker, onDue } = setup({ visible: () => visible });
    tracker.start();
    vi.advanceTimersByTime(10 * 60 * 1000);
    visible = false;
    tracker.sync();
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(onDue).not.toHaveBeenCalled();
    expect(tracker.elapsed).toBe(10 * 60 * 1000);
    visible = true;
    tracker.sync();
    vi.advanceTimersByTime(20 * 60 * 1000 - 1000);
    expect(onDue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(onDue).toHaveBeenCalledTimes(1);
    tracker.dispose();
  });

  it("preserves accumulated visible time across unmount and remount for the same version", () => {
    const storage = createMemoryStorage();
    const first = setup({ storage });
    first.tracker.start();
    vi.advanceTimersByTime(15 * 60 * 1000);
    first.tracker.dispose();
    expect(readAutoReadElapsed(storage, announcement)).toBe(15 * 60 * 1000);
    const second = setup({ storage });
    second.tracker.start();
    vi.advanceTimersByTime(15 * 60 * 1000 - 1000);
    expect(second.onDue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(second.onDue).toHaveBeenCalledTimes(1);
    second.tracker.dispose();
  });

  it("isolates elapsed time and manual-unread suppression by content version", () => {
    const storage = createMemoryStorage();
    const first = setup({ storage });
    first.tracker.start();
    vi.advanceTimersByTime(20 * 60 * 1000);
    first.tracker.suppress();
    first.tracker.dispose();
    expect(isAutoReadSuppressed(storage, announcement)).toBe(true);
    expect(readAutoReadElapsed(storage, announcement)).toBe(0);

    const sameVersion = setup({ storage });
    sameVersion.tracker.start();
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(sameVersion.onDue).not.toHaveBeenCalled();
    sameVersion.tracker.dispose();

    const newVersion: AutoReadKey = { ...announcement, version: "33333333-3333-4333-8333-333333333333" };
    const next = setup({ storage, key: newVersion });
    next.tracker.start();
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(next.onDue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20 * 60 * 1000);
    expect(next.onDue).toHaveBeenCalledTimes(1);
    next.tracker.dispose();
  });

  it("clears saved viewing time after a confirmed read so a new unread state starts fresh", () => {
    const storage = createMemoryStorage();
    const first = setup({ storage });
    first.tracker.start();
    vi.advanceTimersByTime(10 * 60 * 1000);
    first.tracker.complete();
    first.tracker.dispose();
    expect(readAutoReadElapsed(storage, announcement)).toBe(0);
    expect(isAutoReadSuppressed(storage, announcement)).toBe(false);
    const second = setup({ storage });
    second.tracker.start();
    vi.advanceTimersByTime(AUTO_READ_DELAY_MS - 1000);
    expect(second.onDue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(second.onDue).toHaveBeenCalledTimes(1);
    second.tracker.dispose();
    clearAutoReadState(storage, announcement);
  });
});
