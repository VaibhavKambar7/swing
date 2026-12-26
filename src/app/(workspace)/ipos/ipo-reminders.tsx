import Link from "next/link";
import { getDatabase } from "@/lib/db";
import { loadRead } from "@/lib/dashboard/queries";
import { time } from "@/components/dashboard/components";
import {
  getIpoFollowState,
  getIpoReminders,
  type IpoReminderBoard,
  type IpoReminderEventType,
  type IpoReminderView,
} from "@/lib/ipo/reminders";
import { updateIpoFollow, updateIpoReminderRead } from "../ipo-reminder-actions";
import styles from "./ipo-reminders.module.css";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function eventLabel(type: IpoReminderEventType): string {
  if (type === "new_dated_issue") return "New dated IPO";
  if (type === "date_changed") return "Date change";
  if (type === "opens_tomorrow") return "Opens tomorrow";
  return "Closes today";
}

function detailHref(item: Pick<IpoReminderView, "issueId" | "board">): string {
  return `/ipos/${item.issueId}?board=${item.board === "SME" ? "sme" : "mainboard"}`;
}

function ReminderRow({ item }: { item: IpoReminderView }) {
  const href = detailHref(item);
  return (
    <li className={`${styles.item} ${item.isRead ? styles.read : styles.unread}`}>
      <div className={styles.itemHead}>
        <span className={styles.type}>{eventLabel(item.eventType)}</span>
        {item.sourceConflict && <span className={styles.conflict}>Sources disagree · verify</span>}
        <span className={styles.when}>{time(item.scheduledFor)}</span>
      </div>
      <Link className={styles.link} href={href}>{item.title}</Link>
      <p className={styles.detail}>{item.detail}</p>
      <form action={updateIpoReminderRead} className={styles.readForm}>
        <input type="hidden" name="eventId" value={item.id} />
        <input type="hidden" name="state" value={item.isRead ? "unread" : "read"} />
        <span className={styles.state}>{item.isRead ? "Read" : "Unread"}</span>
        <button type="submit" className={styles.readButton}>{item.isRead ? "Mark unread" : "Mark read"}</button>
      </form>
    </li>
  );
}

export async function IpoReminderPanel({
  board = "mainboard",
  limit = 8,
}: {
  board?: IpoReminderBoard;
  limit?: number;
}) {
  const at = new Date();
  const loaded = await loadRead(() => getIpoReminders(getDatabase(), { board, limit }, at));
  if (loaded.ok && loaded.data.items.length === 0) return null;
  const boardLabel = board === "sme" ? "SME" : "Mainboard";
  return (
    <section className={styles.reminders} aria-labelledby="ipo-reminders-heading">
      <div className={styles.head}>
        <div>
          <span className={styles.eyebrow}>IPO reminders · {boardLabel}</span>
          <h2 id="ipo-reminders-heading" className={styles.title}>Last 7 days</h2>
        </div>
        {loaded.ok && (
          <span className={styles.counts}>{loaded.data.unread} unread · {loaded.data.total} in view</span>
        )}
      </div>
      {!loaded.ok ? (
        <p className={styles.empty}>IPO reminders are unavailable right now.</p>
      ) : loaded.data.items.length === 0 ? (
        <p className={styles.empty}>No IPO reminders in the last 7 days for {boardLabel}.</p>
      ) : (
        <ul className={styles.list}>
          {loaded.data.items.map((item) => <ReminderRow key={item.id} item={item} />)}
        </ul>
      )}
      {loaded.ok && loaded.data.total > loaded.data.items.length && (
        <p className={styles.more}>Showing {loaded.data.items.length} of {loaded.data.total} reminders.</p>
      )}
    </section>
  );
}

export async function IpoFollowButton({ issueId }: { issueId: string }) {
  if (!UUID_PATTERN.test(issueId)) return null;
  const loaded = await loadRead(async () => {
    const db = getDatabase();
    const [issue, followed] = await Promise.all([
      db.ipoIssue.findUnique({ where: { id: issueId }, select: { board: true } }),
      getIpoFollowState(db, issueId),
    ]);
    return issue ? { board: issue.board, followed } : null;
  });
  if (!loaded.ok || !loaded.data) return null;
  const { board, followed } = loaded.data;
  return (
    <div className={styles.follow}>
      <form action={updateIpoFollow} className={styles.followForm}>
        <input type="hidden" name="issueId" value={issueId} />
        <input type="hidden" name="followed" value={followed ? "false" : "true"} />
        <button type="submit" className={styles.followButton}>{followed ? "Unfollow IPO" : "Follow IPO"}</button>
        <span
          className={styles.followState}
          title={board === "SME"
            ? "SME is information only. Follow adds deadline reminders only; no AI review or GMP."
            : "Follow adds deadline reminders: opens tomorrow and closes today."}
        >
          {followed ? "Following · deadline reminders on" : "Not followed · deadline reminders off"}
        </span>
      </form>
    </div>
  );
}
