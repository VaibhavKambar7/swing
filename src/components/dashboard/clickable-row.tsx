"use client";

import { useRouter } from "next/navigation";
import type { MouseEvent, ReactNode } from "react";

export function ClickableRow({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const router = useRouter();
  const open = (event: MouseEvent<HTMLTableRowElement>) => {
    const target = event.target as HTMLElement;
    // Keep built-in link, button and form behaviour intact.
    if (target.closest("a, button, input, select, textarea, label")) return;
    if (event.defaultPrevented || event.button !== 0) return;
    if (globalThis.getSelection()?.toString()) return;
    if (event.metaKey || event.ctrlKey) {
      globalThis.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    if (event.shiftKey || event.altKey) return;
    router.push(href);
  };
  return <tr className={`clickable-row${className ? ` ${className}` : ""}`} onClick={open}>{children}</tr>;
}
