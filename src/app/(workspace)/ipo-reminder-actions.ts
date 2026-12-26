"use server";
import { revalidatePath } from "next/cache";
import { requireAccess } from "@/lib/auth/require-access";
import { getDatabase } from "@/lib/db";
import { setIpoFollow, setIpoReminderReadState } from "@/lib/ipo/reminders";

export async function updateIpoFollow(formData: FormData): Promise<void> {
  await requireAccess();
  try {
    const issueId = formData.get("issueId");
    const followed = formData.get("followed");
    if (typeof issueId !== "string" || (followed !== "true" && followed !== "false")) return;
    const result = await setIpoFollow(getDatabase(), { issueId, followed: followed === "true" });
    if (!result.ok) return;
    revalidatePath("/ipos");
    revalidatePath(`/ipos/${issueId}`);
    revalidatePath("/alerts");
  } catch {
    // Server actions never expose database or provider errors to the browser.
  }
}

export async function updateIpoReminderRead(formData: FormData): Promise<void> {
  await requireAccess();
  try {
    const eventId = formData.get("eventId");
    const state = formData.get("state");
    if (typeof eventId !== "string" || (state !== "read" && state !== "unread")) return;
    const result = await setIpoReminderReadState(getDatabase(), { eventId, state });
    if (!result.ok) return;
    revalidatePath("/ipos");
    revalidatePath("/alerts");
  } catch {
    // Server actions never expose database or provider errors to the browser.
  }
}
