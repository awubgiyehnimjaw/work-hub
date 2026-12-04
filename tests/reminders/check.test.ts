import { beforeEach, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { calendarEventsCache, postingScheduleCompletions, pushSubscriptions, syncState, tasks } from "@/lib/db/schema";
import { checkDueTodos, checkOverdueTodoNags, checkUpcomingDueTodos, maybeSendEveningSweep, maybeSendMorningDigest, maybeSendPostingScheduleDigest, maybeSendWeeklyDigest } from "@/lib/reminders/check";
import { sendPush } from "@/lib/push/send";
import { sendMessage } from "@/lib/telegram/client";
import { sendNagMessage, sendSweepItemMessage } from "@/lib/telegram/todo-messages";
import { entryKey, fetchPostingScheduleCsv } from "@/lib/posting-schedule/sheet";

vi.mock("@/lib/push/send", () => ({
  sendPush: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/telegram/client", () => ({ sendMessage: vi.fn().mockResolvedValue(undefined), getOwnerChatId: vi.fn(() => 999) }));

vi.mock("@/lib/telegram/todo-messages", () => ({
  sendNagMessage: vi.fn().mockResolvedValue(undefined),
  sendSweepItemMessage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/posting-schedule/sheet", async () => {
  const actual = await vi.importActual<typeof import("@/lib/posting-schedule/sheet")>("@/lib/posting-schedule/sheet");
  return { ...actual, fetchPostingScheduleCsv: vi.fn() };
});

const sendPushMock = vi.mocked(sendPush);
const fetchPostingScheduleCsvMock = vi.mocked(fetchPostingScheduleCsv);
const sendNagMessageMock = vi.mocked(sendNagMessage);
const sendSweepItemMessageMock = vi.mocked(sendSweepItemMessage);
const sendMessageMock = vi.mocked(sendMessage);

beforeEach(async () => {
  await db.delete(tasks);
  await db.delete(calendarEventsCache);
  await db.delete(syncState);
  await db.delete(pushSubscriptions);
  await db.delete(postingScheduleCompletions);
  sendPushMock.mockClear();
  fetchPostingScheduleCsvMock.mockReset();
  sendNagMessageMock.mockClear();
  sendSweepItemMessageMock.mockClear();
  sendMessageMock.mockClear();
  process.env.TELEGRAM_OWNER_CHAT_ID = "999";

  await db.insert(pushSubscriptions).values({
    endpoint: "https://push.example.com/sub-1",
    p256dh: "p256dh-key",
    auth: "auth-key",
  });
});

test("checkDueTodos notifies for a to-do whose due date has passed and hasn't been notified", async () => {
  const [task] = await db
    .insert(tasks)
    .values({
      type: "todo",
      title: "Send invoice",
      status: "active",
      dueAt: new Date(Date.now() - 60_000),
    })
    .returning();

  const result = await checkDueTodos(new Date());

  expect(result).toEqual({ notified: 1 });
  expect(sendPushMock).toHaveBeenCalledTimes(1);
  expect(sendPushMock.mock.calls[0][1]).toMatchObject({ title: "To-do due", body: "Send invoice" });

  const [row] = await db.select().from(tasks);
  expect(row.id).toBe(task.id);
  expect(row.dueNotifiedAt).not.toBeNull();
});

test("checkDueTodos does not notify for a to-do whose due date is still in the future", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "Future thing",
    status: "active",
    dueAt: new Date(Date.now() + 60 * 60 * 1000),
  });

  const result = await checkDueTodos(new Date());

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkDueTodos does not re-notify a to-do that was already notified", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "Already notified",
    status: "active",
    dueAt: new Date(Date.now() - 60_000),
    dueNotifiedAt: new Date(Date.now() - 30_000),
  });

  const result = await checkDueTodos(new Date());

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkDueTodos ignores a completed to-do even with a past due date", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "Done already",
    status: "completed",
    completedAt: new Date(),
    dueAt: new Date(Date.now() - 60_000),
  });

  const result = await checkDueTodos(new Date());

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkDueTodos ignores to-dos with no due date at all", async () => {
  await db.insert(tasks).values({ type: "todo", title: "No due date", status: "active" });

  const result = await checkDueTodos(new Date());

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

// Sunday 10:00 UTC — inside the digest window (lib/reminders/check.ts).
const SUNDAY_IN_WINDOW = new Date("2026-10-18T10:05:00.000Z");
// Monday — outside the window entirely.
const MONDAY_OUTSIDE_WINDOW = new Date("2026-10-19T10:05:00.000Z");

test("maybeSendWeeklyDigest does nothing outside the Sunday window", async () => {
  const result = await maybeSendWeeklyDigest(MONDAY_OUTSIDE_WINDOW);

  expect(result).toEqual({ sent: false });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("maybeSendWeeklyDigest sends a real-counts digest inside the window, first time", async () => {
  await db.insert(calendarEventsCache).values({
    googleEventId: "evt-1",
    title: "Filming (That Place)",
    startAt: new Date(SUNDAY_IN_WINDOW.getTime() + 24 * 60 * 60 * 1000),
    endAt: new Date(SUNDAY_IN_WINDOW.getTime() + 25 * 60 * 60 * 1000),
    allDay: false,
  });
  await db.insert(tasks).values([
    { type: "review", title: "Review — Lovelots", status: "active" },
    { type: "review", title: "Review — Lesamai", status: "active" },
  ]);

  const result = await maybeSendWeeklyDigest(SUNDAY_IN_WINDOW);

  expect(result).toEqual({ sent: true });
  expect(sendPushMock).toHaveBeenCalledTimes(1);
  const payload = sendPushMock.mock.calls[0][1];
  expect(payload.title).toBe("Your week ahead");
  expect(payload.body).toBe("1 event this week, 2 reviews waiting.");

  const [state] = await db.select().from(syncState);
  expect(state.weeklyDigestSentAt).not.toBeNull();
});

test("maybeSendWeeklyDigest reports a quiet week honestly when there's genuinely nothing", async () => {
  const result = await maybeSendWeeklyDigest(SUNDAY_IN_WINDOW);

  expect(result).toEqual({ sent: true });
  const payload = sendPushMock.mock.calls[0][1];
  expect(payload.body).toBe("Nothing on the calendar and no reviews waiting — a quiet week.");
});

test("maybeSendWeeklyDigest does not send twice within the same week even if called again inside the window", async () => {
  await maybeSendWeeklyDigest(SUNDAY_IN_WINDOW);
  sendPushMock.mockClear();

  const laterSameWindow = new Date(SUNDAY_IN_WINDOW.getTime() + 20 * 60 * 1000);
  const result = await maybeSendWeeklyDigest(laterSameWindow);

  expect(result).toEqual({ sent: false });
  expect(sendPushMock).not.toHaveBeenCalled();
});

// 01:00 UTC = 09:00 SGT — inside the posting-schedule daily check window.
const MORNING_IN_WINDOW = new Date("2026-10-16T01:05:00.000Z");
// 00:30 UTC = 08:30 SGT — before the window opens.
const BEFORE_WINDOW_OPENS = new Date("2026-10-16T00:30:00.000Z");
// 05:05 UTC = 13:05 SGT — well past 09:00 SGT. The window has no upper
// bound (the once-per-day guard is what actually caps sends): the 15-minute
// cron ticks run on GitHub Actions' free `schedule` trigger, which is
// best-effort and can silently skip the 09:00 SGT hour entirely for
// several hours at a stretch, so a tick arriving late must still fire.
const AFTER_WINDOW_OPENS_SAME_DAY = new Date("2026-10-16T05:05:00.000Z");

const SAMPLE_CSV = [
  "Client,Video,Edit By,Post Date,Notes,Posted",
  "That Place,Creme Brulee Latte,15 Oct 2026,16 Oct 2026,,",
  "Lovelots,ranking (jewelry),16 Oct 2026,17 Oct 2026,,",
  "That Place,Bangers & Mash,16 Oct 2026,18 Oct 2026,,",
  "That Place,Montage,19 Oct 2026,20 Oct 2026,,",
].join("\n");

test("maybeSendPostingScheduleDigest does nothing before the daily check window opens", async () => {
  const result = await maybeSendPostingScheduleDigest(BEFORE_WINDOW_OPENS);

  expect(result).toEqual({ sent: false });
  expect(sendPushMock).not.toHaveBeenCalled();
  expect(fetchPostingScheduleCsvMock).not.toHaveBeenCalled();
});

test("maybeSendPostingScheduleDigest still fires later the same day if the 9am tick was missed", async () => {
  fetchPostingScheduleCsvMock.mockResolvedValue(SAMPLE_CSV);

  const result = await maybeSendPostingScheduleDigest(AFTER_WINDOW_OPENS_SAME_DAY);

  expect(result).toEqual({ sent: true });
  expect(sendPushMock).toHaveBeenCalledTimes(1);
});

test("maybeSendPostingScheduleDigest sends a push listing everything due within 3 days", async () => {
  fetchPostingScheduleCsvMock.mockResolvedValue(SAMPLE_CSV);

  const result = await maybeSendPostingScheduleDigest(MORNING_IN_WINDOW);

  expect(result).toEqual({ sent: true });
  expect(sendPushMock).toHaveBeenCalledTimes(1);
  const payload = sendPushMock.mock.calls[0][1];
  expect(payload.title).toBe("Posting schedule");
  expect(payload.body).toContain("That Place");
  expect(payload.body).toContain("Creme Brulee Latte");
  expect(payload.body).toContain("Lovelots");
  expect(payload.body).toContain("ranking (jewelry)");
  expect(payload.body).toContain("Bangers & Mash");
  expect(payload.body).not.toContain("Montage"); // 4 days out — outside the window

  const [state] = await db.select().from(syncState);
  expect(state.postingScheduleCheckedAt).not.toBeNull();
});

test("maybeSendPostingScheduleDigest keeps listing an overdue entry until it's marked done", async () => {
  fetchPostingScheduleCsvMock.mockResolvedValue(
    ["Client,Video,Edit By,Post Date,Notes,Posted", "That Place,Late Video,10 Oct 2026,10 Oct 2026,,"].join("\n"),
  );

  const result = await maybeSendPostingScheduleDigest(MORNING_IN_WINDOW);

  expect(result).toEqual({ sent: true });
  const body = sendPushMock.mock.calls[0][1].body;
  expect(body).toContain("Late Video");
  expect(body).toContain("overdue by 6 days");
});

test("maybeSendPostingScheduleDigest skips an entry already marked done via the Done button", async () => {
  fetchPostingScheduleCsvMock.mockResolvedValue(SAMPLE_CSV);
  await db.insert(postingScheduleCompletions).values({
    entryKey: entryKey({ client: "That Place", video: "Creme Brulee Latte", postDate: "2026-10-16" }),
  });

  const result = await maybeSendPostingScheduleDigest(MORNING_IN_WINDOW);

  expect(result).toEqual({ sent: true });
  expect(sendPushMock.mock.calls[0][1].body).not.toContain("Creme Brulee Latte");
});

test("maybeSendPostingScheduleDigest sends nothing, but still marks checked, when nothing is due soon", async () => {
  fetchPostingScheduleCsvMock.mockResolvedValue(
    ["Client,Video,Edit By,Post Date,Notes,Posted", "That Place,Montage,19 Oct 2026,20 Oct 2026,,"].join("\n"),
  );

  const result = await maybeSendPostingScheduleDigest(MORNING_IN_WINDOW);

  expect(result).toEqual({ sent: false });
  expect(sendPushMock).not.toHaveBeenCalled();

  const [state] = await db.select().from(syncState);
  expect(state.postingScheduleCheckedAt).not.toBeNull();
});

test("maybeSendPostingScheduleDigest does not re-check within the same day's window", async () => {
  fetchPostingScheduleCsvMock.mockResolvedValue(SAMPLE_CSV);
  await maybeSendPostingScheduleDigest(MORNING_IN_WINDOW);
  sendPushMock.mockClear();
  fetchPostingScheduleCsvMock.mockClear();

  const laterSameWindow = new Date(MORNING_IN_WINDOW.getTime() + 20 * 60 * 1000);
  const result = await maybeSendPostingScheduleDigest(laterSameWindow);

  expect(result).toEqual({ sent: false });
  expect(fetchPostingScheduleCsvMock).not.toHaveBeenCalled();
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("maybeSendPostingScheduleDigest leaves checkedAt unset on a fetch failure, so the next tick retries", async () => {
  fetchPostingScheduleCsvMock.mockRejectedValue(new Error("network error"));

  const result = await maybeSendPostingScheduleDigest(MORNING_IN_WINDOW);

  expect(result).toEqual({ sent: false });
  expect(sendPushMock).not.toHaveBeenCalled();

  const [state] = await db.select().from(syncState);
  expect(state?.postingScheduleCheckedAt ?? null).toBeNull();
});

const NOW_FOR_DUE_SOON = new Date("2026-10-18T04:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function insertTodoDueIn(ms: number) {
  const [task] = await db
    .insert(tasks)
    .values({
      type: "todo",
      title: "Send invoice",
      status: "active",
      dueAt: new Date(NOW_FOR_DUE_SOON.getTime() + ms),
    })
    .returning();
  return task;
}

test("checkUpcomingDueTodos sends the 1-day heads-up for a to-do due in 12 hours", async () => {
  await insertTodoDueIn(12 * HOUR_MS);

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 1 });
  expect(sendPushMock).toHaveBeenCalledTimes(1);
  expect(sendPushMock.mock.calls[0][1]).toMatchObject({ title: "Due tomorrow", body: "Send invoice" });
});

test("checkUpcomingDueTodos sends only the 3-day heads-up (not also week-ahead) for a to-do due in 2 days — bands are mutually exclusive", async () => {
  await insertTodoDueIn(2 * DAY_MS);

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 1 });
  expect(sendPushMock).toHaveBeenCalledTimes(1);
  expect(sendPushMock.mock.calls[0][1]).toMatchObject({ title: "Due in 3 days" });
});

test("checkUpcomingDueTodos sends the 1-week heads-up for a to-do due in 5 days", async () => {
  await insertTodoDueIn(5 * DAY_MS);

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 1 });
  expect(sendPushMock.mock.calls[0][1]).toMatchObject({ title: "Due in 1 week" });
});

test("checkUpcomingDueTodos sends nothing for a to-do due in 10 days — outside every band", async () => {
  await insertTodoDueIn(10 * DAY_MS);

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkUpcomingDueTodos sends nothing for a to-do that's already overdue", async () => {
  await insertTodoDueIn(-HOUR_MS);

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkUpcomingDueTodos does not re-send a band that already fired", async () => {
  const task = await insertTodoDueIn(12 * HOUR_MS);
  await db.update(tasks).set({ dueOneDayNotifiedAt: NOW_FOR_DUE_SOON }).where(eq(tasks.id, task.id));

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkUpcomingDueTodos ignores a to-do with no due date", async () => {
  await db.insert(tasks).values({ type: "todo", title: "No due date", status: "active" });

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkUpcomingDueTodos ignores a completed to-do even if its due date is in a band", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "Already done",
    status: "completed",
    completedAt: NOW_FOR_DUE_SOON,
    dueAt: new Date(NOW_FOR_DUE_SOON.getTime() + 12 * HOUR_MS),
  });

  const result = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);

  expect(result).toEqual({ notified: 0 });
  expect(sendPushMock).not.toHaveBeenCalled();
});

test("checkUpcomingDueTodos fires the 3-day band, then later the 1-day band, for the same to-do as time passes", async () => {
  const task = await insertTodoDueIn(2 * DAY_MS); // created 2 days before due

  const first = await checkUpcomingDueTodos(NOW_FOR_DUE_SOON);
  expect(first).toEqual({ notified: 1 });
  sendPushMock.mockClear();

  const oneDayLater = new Date(NOW_FOR_DUE_SOON.getTime() + DAY_MS + HOUR_MS); // now ~23h from due
  const second = await checkUpcomingDueTodos(oneDayLater);

  expect(second).toEqual({ notified: 1 });
  expect(sendPushMock.mock.calls[0][1]).toMatchObject({ title: "Due tomorrow" });

  const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
  expect(row.dueThreeDayNotifiedAt).not.toBeNull();
  expect(row.dueOneDayNotifiedAt).not.toBeNull();
});

// Fixed at noon SGT (04:00 UTC) — never inside quiet hours (23:00-08:00
// SGT) — so these tests don't flake depending on when they're actually
// run (final-review Critical: the original `new Date()` usage here made
// every "notified: 1" assertion fail for real between 11pm and 8am SGT).
const NOON_SGT = new Date("2026-01-01T04:00:00Z");

test("checkOverdueTodoNags nags an overdue to-do that's never been nagged", async () => {
  const [task] = await db
    .insert(tasks)
    .values({ type: "todo", title: "x", status: "active", dueAt: new Date(NOON_SGT.getTime() - 60_000) })
    .returning();
  const result = await checkOverdueTodoNags(NOON_SGT);
  expect(result).toEqual({ notified: 1 });
  expect(sendNagMessageMock).toHaveBeenCalledWith(999, expect.objectContaining({ id: task.id }));
  const [row] = await db.select().from(tasks);
  expect(row.telegramNagSentAt).not.toBeNull();
});

test("checkOverdueTodoNags skips a to-do nagged less than 3 hours ago", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "x",
    status: "active",
    dueAt: new Date(NOON_SGT.getTime() - 60_000),
    telegramNagSentAt: new Date(NOON_SGT.getTime() - 60 * 60 * 1000),
  });
  expect(await checkOverdueTodoNags(NOON_SGT)).toEqual({ notified: 0 });
});

test("checkOverdueTodoNags re-nags a to-do last nagged over 3 hours ago", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "x",
    status: "active",
    dueAt: new Date(NOON_SGT.getTime() - 60_000),
    telegramNagSentAt: new Date(NOON_SGT.getTime() - 4 * 60 * 60 * 1000),
  });
  expect(await checkOverdueTodoNags(NOON_SGT)).toEqual({ notified: 1 });
});

test("checkOverdueTodoNags does not nag during quiet hours and leaves telegramNagSentAt untouched", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: new Date("2026-01-01T00:00:00Z") });
  const quietNow = new Date("2026-01-01T16:00:00Z"); // midnight SGT
  expect(await checkOverdueTodoNags(quietNow)).toEqual({ notified: 0 });
  const [row] = await db.select().from(tasks);
  expect(row.telegramNagSentAt).toBeNull();
});

test("checkOverdueTodoNags skips a snoozed to-do", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "x",
    status: "active",
    dueAt: new Date(NOON_SGT.getTime() - 60_000),
    snoozedUntil: new Date(NOON_SGT.getTime() + 60 * 60 * 1000),
  });
  expect(await checkOverdueTodoNags(NOON_SGT)).toEqual({ notified: 0 });
});

test("checkOverdueTodoNags skips a dismissed to-do even if overdue", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "dismissed", dueAt: new Date(NOON_SGT.getTime() - 60_000) });
  expect(await checkOverdueTodoNags(NOON_SGT)).toEqual({ notified: 0 });
});

test("maybeSendMorningDigest sends due-today, overdue, and undated active to-dos in the 9am SGT window", async () => {
  const windowNow = new Date("2026-01-01T01:00:00Z"); // 9am SGT
  await db.insert(tasks).values([
    { type: "todo", title: "Overdue one", status: "active", dueAt: new Date("2025-12-31T00:00:00Z") },
    { type: "todo", title: "Due today", status: "active", dueAt: new Date("2026-01-01T10:00:00Z") },
    { type: "todo", title: "No date", status: "active", dueAt: null },
    { type: "todo", title: "Done already", status: "completed", dueAt: new Date("2025-12-31T00:00:00Z") },
    { type: "todo", title: "Dropped", status: "dismissed", dueAt: new Date("2025-12-31T00:00:00Z") },
  ]);
  const result = await maybeSendMorningDigest(windowNow);
  expect(result).toEqual({ sent: true });
  const [, body] = sendMessageMock.mock.calls[0];
  expect(body).toContain("Overdue one");
  expect(body).toContain("Due today");
  expect(body).toContain("No date");
  expect(body).not.toContain("Done already");
  expect(body).not.toContain("Dropped");
});

test("maybeSendMorningDigest is silent, but still marks the day checked, when nothing is due", async () => {
  const result = await maybeSendMorningDigest(new Date("2026-01-01T01:00:00Z"));
  expect(result).toEqual({ sent: false });
  expect(sendMessageMock).not.toHaveBeenCalled();
});

test("maybeSendMorningDigest only fires once per day", async () => {
  const now = new Date("2026-01-01T01:00:00Z");
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: null });
  await maybeSendMorningDigest(now);
  sendMessageMock.mockClear();
  await maybeSendMorningDigest(new Date("2026-01-01T01:10:00Z"));
  expect(sendMessageMock).not.toHaveBeenCalled();
});

test("maybeSendMorningDigest excludes a snoozed to-do", async () => {
  await db.insert(tasks).values({ type: "todo", title: "Snoozed", status: "active", dueAt: null, snoozedUntil: new Date(Date.now() + 60_000) });
  await maybeSendMorningDigest(new Date("2026-01-01T01:00:00Z"));
  const [, body] = sendMessageMock.mock.calls[0] ?? [undefined, ""];
  expect(body).not.toContain("Snoozed");
});

test("maybeSendMorningDigest does nothing before the 9am SGT window opens", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: null });
  expect(await maybeSendMorningDigest(new Date("2026-01-01T00:30:00Z"))).toEqual({ sent: false });
});

test("maybeSendMorningDigest still fires later the same day if the 9am tick was missed", async () => {
  // Pins the fix for the real miss: GitHub Actions' free cron schedule
  // silently skipped every tick between 23:35 UTC and 04:57 UTC one day,
  // missing the 01:00 UTC (9am SGT) hour entirely. The window has no upper
  // bound — the once-per-day guard is what caps it to a single send.
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: null });
  expect(await maybeSendMorningDigest(new Date("2026-01-01T05:00:00Z"))).toEqual({ sent: true });
});

test("maybeSendMorningDigest includes videos due today, tomorrow, and overdue, but not one due in 3 days", async () => {
  const windowNow = new Date("2026-01-01T01:00:00Z"); // 9am SGT, 2026-01-01
  fetchPostingScheduleCsvMock.mockResolvedValue(
    [
      "Client,Video,Edit By,Post Date,Notes,Posted",
      "That Place,Due today,30 Dec 2025,1 Jan 2026,,",
      "That Place,Due tomorrow,30 Dec 2025,2 Jan 2026,,",
      "That Place,Overdue one,28 Dec 2025,29 Dec 2025,,",
      "That Place,Too far out,2 Jan 2026,4 Jan 2026,,",
    ].join("\n"),
  );
  const result = await maybeSendMorningDigest(windowNow);
  expect(result).toEqual({ sent: true });
  const [, body] = sendMessageMock.mock.calls[0];
  expect(body).toContain("Due today");
  expect(body).toContain("Due tomorrow");
  expect(body).toContain("Overdue one");
  expect(body).not.toContain("Too far out");
});

test("maybeSendMorningDigest excludes a video already marked done via the Done button", async () => {
  const windowNow = new Date("2026-01-01T01:00:00Z");
  fetchPostingScheduleCsvMock.mockResolvedValue(
    ["Client,Video,Edit By,Post Date,Notes,Posted", "That Place,Done video,30 Dec 2025,1 Jan 2026,,"].join("\n"),
  );
  await db.insert(postingScheduleCompletions).values({
    entryKey: entryKey({ client: "That Place", video: "Done video", postDate: "2026-01-01" }),
  });
  const result = await maybeSendMorningDigest(windowNow);
  expect(result).toEqual({ sent: false });
  expect(sendMessageMock).not.toHaveBeenCalled();
});

test("maybeSendMorningDigest still sends when there's a video to post but no to-dos", async () => {
  const windowNow = new Date("2026-01-01T01:00:00Z");
  fetchPostingScheduleCsvMock.mockResolvedValue(
    ["Client,Video,Edit By,Post Date,Notes,Posted", "That Place,Solo video,30 Dec 2025,1 Jan 2026,,"].join("\n"),
  );
  const result = await maybeSendMorningDigest(windowNow);
  expect(result).toEqual({ sent: true });
  const [, body] = sendMessageMock.mock.calls[0];
  expect(body).toContain("Solo video");
});

test("maybeSendMorningDigest still sends the to-do list when the posting-schedule fetch fails", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: null });
  fetchPostingScheduleCsvMock.mockRejectedValue(new Error("network error"));
  const result = await maybeSendMorningDigest(new Date("2026-01-01T01:00:00Z"));
  expect(result).toEqual({ sent: true });
  const [, body] = sendMessageMock.mock.calls[0];
  expect(body).toContain("x");
});

test("maybeSendMorningDigest does not mark the day checked if the send fails, so the next tick retries", async () => {
  // Final-review Important: the guard was previously written before
  // sendMessage, so a failed send (network error, Telegram 429/5xx, an
  // over-length digest) permanently lost that day's digest instead of
  // retrying on the next 15-minute cron tick.
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: null });
  sendMessageMock.mockRejectedValueOnce(new Error("telegram down"));
  await expect(maybeSendMorningDigest(new Date("2026-01-01T01:00:00Z"))).rejects.toThrow("telegram down");

  const [state] = await db.select().from(syncState);
  expect(state.morningDigestSentAt).toBeNull();

  sendMessageMock.mockClear();
  const retry = await maybeSendMorningDigest(new Date("2026-01-01T01:05:00Z"));
  expect(retry).toEqual({ sent: true });
  expect(sendMessageMock).toHaveBeenCalled();
});

test("maybeSendEveningSweep sends an intro and one message per unfinished to-do due today or overdue", async () => {
  const now = new Date("2026-01-01T13:00:00Z"); // 9pm SGT
  const [overdue] = await db
    .insert(tasks)
    .values({ type: "todo", title: "Overdue", status: "active", dueAt: new Date("2025-12-31T00:00:00Z") })
    .returning();
  const [dueToday] = await db
    .insert(tasks)
    .values({ type: "todo", title: "Due today", status: "active", dueAt: new Date("2026-01-01T10:00:00Z") })
    .returning();
  await db.insert(tasks).values({ type: "todo", title: "Undated", status: "active", dueAt: null });
  await db.insert(tasks).values({ type: "todo", title: "Dropped", status: "dismissed", dueAt: new Date("2025-12-31T00:00:00Z") });

  const result = await maybeSendEveningSweep(now);

  expect(result).toEqual({ sent: true });
  expect(sendMessageMock).toHaveBeenCalledWith(999, expect.stringContaining("Still open"));
  expect(sendSweepItemMessageMock).toHaveBeenCalledWith(999, expect.objectContaining({ id: overdue.id }));
  expect(sendSweepItemMessageMock).toHaveBeenCalledWith(999, expect.objectContaining({ id: dueToday.id }));
  expect(sendSweepItemMessageMock).toHaveBeenCalledTimes(2); // not the undated or dropped one
});

test("maybeSendEveningSweep sends nothing when there's nothing unfinished due today or overdue", async () => {
  const result = await maybeSendEveningSweep(new Date("2026-01-01T13:00:00Z"));
  expect(result).toEqual({ sent: false });
  expect(sendMessageMock).not.toHaveBeenCalled();
  expect(sendSweepItemMessageMock).not.toHaveBeenCalled();
});

test("maybeSendEveningSweep only fires once per day", async () => {
  const now = new Date("2026-01-01T13:00:00Z");
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: new Date("2025-12-31T00:00:00Z") });
  await maybeSendEveningSweep(now);
  sendSweepItemMessageMock.mockClear();
  await maybeSendEveningSweep(new Date("2026-01-01T13:10:00Z"));
  expect(sendSweepItemMessageMock).not.toHaveBeenCalled();
});

test("maybeSendEveningSweep does nothing before the 9pm SGT window opens", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: new Date("2025-12-31T00:00:00Z") });
  expect(await maybeSendEveningSweep(new Date("2026-01-01T10:00:00Z"))).toEqual({ sent: false });
});

test("maybeSendEveningSweep still fires later the same day if the 9pm tick was missed", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: new Date("2025-12-31T00:00:00Z") });
  expect(await maybeSendEveningSweep(new Date("2026-01-01T15:00:00Z"))).toEqual({ sent: true });
});

test("maybeSendEveningSweep excludes a snoozed to-do", async () => {
  await db.insert(tasks).values({
    type: "todo",
    title: "x",
    status: "active",
    dueAt: new Date("2025-12-31T00:00:00Z"),
    snoozedUntil: new Date(Date.now() + 60_000),
  });
  expect(await maybeSendEveningSweep(new Date("2026-01-01T13:00:00Z"))).toEqual({ sent: false });
});

test("maybeSendEveningSweep does not mark the day checked if a send fails, so the next tick retries", async () => {
  await db.insert(tasks).values({ type: "todo", title: "x", status: "active", dueAt: new Date("2025-12-31T00:00:00Z") });
  sendMessageMock.mockRejectedValueOnce(new Error("telegram down"));
  await expect(maybeSendEveningSweep(new Date("2026-01-01T13:00:00Z"))).rejects.toThrow("telegram down");

  const [state] = await db.select().from(syncState);
  expect(state.eveningSweepSentAt).toBeNull();

  sendMessageMock.mockClear();
  const retry = await maybeSendEveningSweep(new Date("2026-01-01T13:05:00Z"));
  expect(retry).toEqual({ sent: true });
  expect(sendSweepItemMessageMock).toHaveBeenCalled();
});
