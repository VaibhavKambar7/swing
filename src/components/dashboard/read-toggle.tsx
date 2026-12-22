"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { updateReadState } from "@/app/(workspace)/actions";
import type { ReadActionState } from "@/lib/dashboard/read-state";
import {
  AutoReadTracker,
  clearAutoReadState,
  createMemoryStorage,
  isAutoReadSuppressed,
  suppressAutoRead,
  type StorageLike,
} from "@/lib/dashboard/auto-read";

const EMPTY_RESULT: ReadActionState = { ok: false, message: "" };
const fallbackStorage = createMemoryStorage();

function reviewStorage(): StorageLike {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) return window.sessionStorage;
  } catch {}
  return fallbackStorage;
}

export function ReadToggle({ kind, id, version, isRead }: { kind: "announcement" | "movement" | "briefing"; id: string; version: string; isRead: boolean }) {
  const router = useRouter();
  const [localRead, setLocalRead] = useState<boolean | null>(null);
  const currentRead = localRead ?? isRead;
  const [result, setResult] = useState<ReadActionState>(EMPTY_RESULT);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);
  const trackerRef = useRef<AutoReadTracker | null>(null);
  const storage = reviewStorage();

  const submitState = (nextState: "read" | "unread", source: "manual" | "auto") => {
    if (inFlight.current) return;
    if (source === "auto" && currentRead) return;
    inFlight.current = true;
    setResult(EMPTY_RESULT);
    startTransition(async () => {
      const form = new FormData();
      form.set("kind", kind);
      form.set("id", id);
      form.set("version", version);
      form.set("state", nextState);
      try {
        const saved = await updateReadState(EMPTY_RESULT, form);
        setResult(saved);
        if (!saved.ok) return;
        const key = { kind, id, version };
        if (nextState === "read") {
          clearAutoReadState(storage, key);
          setLocalRead(true);
        } else {
          suppressAutoRead(storage, key);
          setLocalRead(false);
        }
        trackerRef.current?.dispose();
        router.refresh();
      } catch {
        setResult({ ok: false, message: "Could not save review state. Check the database connection and try again." });
      } finally {
        inFlight.current = false;
      }
    });
  };

  const autoReadRef = useRef<() => void>(() => {});
  useEffect(() => {
    autoReadRef.current = () => {
      if (currentRead || inFlight.current) return;
      submitState("read", "auto");
    };
  });

  useEffect(() => {
    const key = { kind, id, version };
    if (currentRead) {
      clearAutoReadState(storage, key);
      return;
    }
    if (isAutoReadSuppressed(storage, key)) return;
    const tracker = new AutoReadTracker({
      storage,
      key,
      isVisible: () => document.visibilityState === "visible",
      onDue: () => autoReadRef.current(),
    });
    trackerRef.current = tracker;
    tracker.start();
    const sync = () => tracker.sync();
    const pause = () => tracker.pause();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", pause);
    window.addEventListener("pageshow", sync);
    window.addEventListener("beforeunload", pause);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", sync);
      window.removeEventListener("beforeunload", pause);
      tracker.dispose();
      if (trackerRef.current === tracker) trackerRef.current = null;
    };
  }, [kind, id, version, currentRead, storage]);

  return <form className="read-controls" onSubmit={(event) => {
    event.preventDefault();
    submitState(currentRead ? "unread" : "read", "manual");
  }}>
    <input type="hidden" name="kind" value={kind} /><input type="hidden" name="id" value={id} />
    <input type="hidden" name="version" value={version} /><input type="hidden" name="state" value={currentRead ? "unread" : "read"} />
    <span className={`review-label ${currentRead ? "" : "unread"}`}>{currentRead ? "Read" : "Unread"}</span>
    <button className="button secondary" type="submit" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : currentRead ? "Mark unread" : "Mark read"}</button>
    <span role="status" className={result.ok ? "muted" : "action-error"}>{result.message}</span>
  </form>;
}
