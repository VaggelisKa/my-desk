import { McpServer } from "@modelcontextprotocol/server";
import {
  differenceInCalendarDays,
  eachDayOfInterval,
  format,
  isWeekend,
  startOfDay,
} from "date-fns";
import { and, asc, count, eq, gt, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { CODE_LENGTH } from "~/components/auth-card";
import {
  addPersonAt,
  bookFor,
  clearBookings,
  loadAdminData,
  moveDesk,
  unassignDesk,
  type AdminOutcome,
} from "~/lib/admin.server";
import {
  bookDays,
  deletePicked,
  listUpcomingBookings,
  MAX_DESKS_PER_DAY,
} from "~/lib/bookings.server";
import {
  defaultDay,
  formatDate,
  isOpenForBooking,
  LAST_BOOKING_HOUR,
  officeNow,
  parseDate,
} from "~/lib/dates";
import { db } from "~/lib/db/drizzle.server";
import { desks, mcpAuditLog, reservations } from "~/lib/db/schema";
import { registerInsightTools } from "~/lib/mcp/insights.server";
import {
  answer,
  day,
  dayShape,
  deskId,
  findCaller,
  fromIso,
  fullName,
  gone,
  isoDate,
  refuse,
} from "~/lib/mcp/shared.server";
import { capitalize, deskLabel } from "~/lib/utils";

// The MCP server's tools: what Claude or ChatGPT can do for the person who
// connected it. Each request builds a server for that one person (from their
// token), so no tool takes a user ID: the caller is always the token's.
// Bookings go through the same functions the web app uses, rules included.
// The admin_ tools exist only for a token with the admin scope, and each call
// checks that the person is still an Admin.

/** Changes one person may make through assistants in an hour. */
export const WRITES_PER_HOUR = 30;

/** An audit entry whose change is still running. */
const PENDING = "Running";
/** The longest tool input the audit log keeps, in characters. */
const MAX_LOGGED_INPUT = 2000;
/** The longest name or user ID an admin tool takes. */
const MAX_TEXT = 80;
/** The most weekdays one list_desks call covers. */
const MAX_LIST_DAYS = 10;

export const SERVER_INSTRUCTIONS = [
  "MyDesk books desks in a shared office (Europe/Copenhagen time).",
  "Dates are YYYY-MM-DD. Call get_me first to learn today's date, your own desk and the booking rules.",
  "book_desk books your own desk unless you pass desk_id; use list_desks to see who is in and what is free on a day, or on several (pass to).",
  "For questions about how the office is used over time, get_office_stats has the daily numbers and get_booking_history what became of past bookings.",
].join(" ");

const ADMIN_INSTRUCTIONS =
  "The admin_ tools change other people's desks, bookings and accounts, as the Admin tab does. Say what you will change and get a yes before you call one.";

/**
 * Runs a change for `userId`, within the hourly limit, and records it in the
 * audit log, which the limit counts.
 */
async function change(
  caller: { userId: string; clientId: string },
  tool: string,
  input: unknown,
  run: () => Promise<{
    ok: boolean;
    message: string;
    result: ReturnType<typeof answer> | ReturnType<typeof refuse>;
  }>,
) {
  // Logged before it runs, so calls made at the same moment all count, and
  // an attempt that fails still leaves a trace. Every attempt uses up the
  // allowance, refused ones too, so writes can't be probed without limit.
  // Calls over the limit leave no entry, which keeps the log bounded.
  // Nothing changes without its audit entry.
  let entryId: number | undefined;
  let finish = async (ok: boolean, message: string) => {
    if (entryId === undefined) return;
    await db
      .update(mcpAuditLog)
      .set({ ok, message })
      .where(eq(mcpAuditLog.id, entryId));
  };

  try {
    let now = Date.now();
    let [entry] = await db
      .insert(mcpAuditLog)
      .values({
        userId: caller.userId,
        clientId: caller.clientId,
        tool,
        input: JSON.stringify(input).slice(0, MAX_LOGGED_INPUT),
        ok: false,
        message: PENDING,
        createdAt: now,
      })
      .returning({ id: mcpAuditLog.id });
    entryId = entry.id;

    let [{ recent }] = await db
      .select({ recent: count() })
      .from(mcpAuditLog)
      .where(
        and(
          eq(mcpAuditLog.userId, caller.userId),
          gt(mcpAuditLog.createdAt, now - 60 * 60 * 1000),
        ),
      );

    if (recent > WRITES_PER_HOUR) {
      await db.delete(mcpAuditLog).where(eq(mcpAuditLog.id, entryId));
      entryId = undefined;
      return refuse(
        "Too many changes in a short time. Try again in a while, or use the MyDesk app.",
      );
    }

    let { ok, message, result } = await run();
    await finish(ok, message);
    return result;
  } catch (error) {
    // The details go to the logs, not to the assistant.
    console.error(error);
    await finish(false, "Failed").catch(console.error);
    return refuse(
      "Something went wrong. Nothing may have changed; check with list_my_bookings.",
    );
  }
}

let notAdmin = refuse(
  "Only Admins can do this, and you are not an Admin any more. Connect again if that changes.",
);

/** As `change`, for someone who is an Admin right now. */
function asAdmin(
  caller: { userId: string; clientId: string },
  tool: string,
  input: unknown,
  run: Parameters<typeof change>[3],
) {
  return change(caller, tool, input, async () => {
    let user = await findCaller(caller.userId);
    if (!user) return { ok: false, message: "No account", result: gone };
    if (user.role !== "admin") {
      return { ok: false, message: "Not an admin", result: notAdmin };
    }
    return run();
  });
}

/** A change from the Admin tab: as `change`, for someone who is an Admin right now. */
function adminChange(
  caller: { userId: string; clientId: string },
  tool: string,
  input: unknown,
  run: () => Promise<AdminOutcome>,
) {
  return asAdmin(caller, tool, input, async () => {
    let outcome = await run();
    if (!outcome.ok) {
      let message = [outcome.message, outcome.description]
        .filter(Boolean)
        .map((part) => part!.replace(/\.$/, ""))
        .join(". ");
      return { ok: false, message, result: refuse(`${message}.`) };
    }

    return {
      ok: true,
      message: outcome.message,
      result: answer({
        message: outcome.message,
        warning: outcome.warning ?? null,
      }),
    };
  });
}

let adminOutput = z.object({
  message: z.string(),
  warning: z
    .string()
    .nullable()
    .describe("Set when the change happened with a catch"),
});

let deskShape = z.object({
  desk_id: deskId,
  label: z.string().describe("block.row.column, as the app shows it"),
});

/** The MCP server for one signed-in person, connected through `clientId`. */
export function createDeskServer(caller: {
  userId: string;
  clientId: string;
  /** The token has the admin scope: the admin_ tools are listed. */
  admin: boolean;
}) {
  let server = new McpServer(
    { name: "mydesk", title: "MyDesk", version: "1.0.0" },
    {
      capabilities: { tools: { listChanged: false } },
      instructions: caller.admin
        ? `${SERVER_INSTRUCTIONS} ${ADMIN_INSTRUCTIONS}`
        : SERVER_INSTRUCTIONS,
    },
  );

  server.registerTool(
    "get_me",
    {
      title: "Who am I",
      description:
        "Your name, role and own desk, the office's date and time now, and the booking rules. Call it first: other tools take dates as YYYY-MM-DD and you need today's.",
      outputSchema: z.object({
        user_id: z.string(),
        name: z.string(),
        role: z.enum(["user", "admin"]),
        desk: deskShape.nullable(),
        today: z.object({ ...dayShape, time: z.string() }),
        timezone: z.string(),
        rules: z.array(z.string()),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      let user = await findCaller(caller.userId);
      if (!user) return gone;

      let now = officeNow();

      return answer({
        user_id: user.id,
        name: fullName(user),
        role: user.role === "admin" ? ("admin" as const) : ("user" as const),
        desk: user.desk && {
          desk_id: user.desk.id,
          label: deskLabel(user.desk),
        },
        today: { ...day(now), time: format(now, "HH:mm") },
        timezone: "Europe/Copenhagen",
        rules: [
          "Only weekdays can be booked.",
          `Your own desk: any weekday of the current and the next work week (from Saturday on, the coming two). Today only until ${LAST_BOOKING_HOUR}:00.`,
          "Someone else's desk, or a desk nobody owns: today only.",
          `At most ${MAX_DESKS_PER_DAY} desks per person on the same day (your own plus one, for example for a guest).`,
          "You can only cancel your own bookings.",
        ],
      });
    },
  );

  let deskEntry = deskShape.extend({
    owner: z
      .string()
      .nullable()
      .describe("Name of the person the desk belongs to"),
    owner_id: z
      .string()
      .optional()
      .describe("The owner's user ID, for admin_ tools"),
    booked_by: z.array(
      z.object({
        name: z.string(),
        is_you: z.boolean(),
        user_id: z
          .string()
          .optional()
          .describe("Their user ID, for admin_ tools"),
      }),
    ),
    is_yours: z.boolean(),
    you_can_book: z.boolean(),
  });
  let deskDay = {
    ...dayShape,
    free_count: z
      .number()
      .int()
      .describe("Desks nobody has booked that day, whatever the filters"),
    desks: z.array(deskEntry),
  };

  server.registerTool(
    "list_desks",
    {
      title: "Desks on a day",
      description: [
        "Every desk on a day: who owns it, who booked it, and whether you can book it (you_can_book applies all the rules for you). Use it for 'who is in on Friday', 'is my desk free' or 'find me a free desk today'.",
        `Pass to for several days at once (at most ${MAX_LIST_DAYS} weekdays; weekends are skipped): the answer is then a days list, one entry per weekday.`,
        "Pass person to see only the desks someone owns or booked, for example 'when is Anna in this week'.",
        "Use only_free or person with to: every desk on ten days is a long answer.",
      ].join(" "),
      inputSchema: z.object({
        date: isoDate
          .optional()
          .describe(
            "The day, or the first day with to, YYYY-MM-DD. Defaults to today, or Monday on a weekend.",
          ),
        to: isoDate
          .optional()
          .describe(
            `The last day, YYYY-MM-DD, for a range of at most ${MAX_LIST_DAYS} weekdays. Leave out for one day.`,
          ),
        only_free: z
          .boolean()
          .optional()
          .describe("Only desks nobody has booked that day."),
        person: z
          .string()
          .trim()
          .min(1)
          .max(MAX_TEXT)
          .optional()
          .describe(
            "Only desks this person owns or booked: their first name, last name or part of 'First Last', any case. With Admin actions allowed, an exact user ID works too.",
          ),
      }),
      outputSchema: z.object({
        ...z.object(deskDay).partial().shape,
        days: z
          .array(z.object(deskDay))
          .optional()
          .describe("With to: each weekday of the range, in order"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ date, to, only_free, person }) => {
      let now = officeNow();
      // Midnight, as dates read from YYYY-MM-DD are, so ranges compare days.
      let picked = date ? fromIso(date) : startOfDay(defaultDay(now));
      if (!picked) return refuse(`${date} is not a real date.`);

      let days = [picked];
      if (to !== undefined) {
        let end = fromIso(to);
        if (!end) return refuse(`${to} is not a real date.`);
        if (end < picked) {
          return refuse(`to (${to}) is before date (${day(picked).date}).`);
        }
        // Ten weekdays never span more than 19 calendar days.
        let tooLong = `Ask for at most ${MAX_LIST_DAYS} weekdays at a time.`;
        if (differenceInCalendarDays(end, picked) > 20) return refuse(tooLong);
        days = eachDayOfInterval({ start: picked, end }).filter(
          (each) => !isWeekend(each),
        );
        if (days.length > MAX_LIST_DAYS) return refuse(tooLong);
        if (!days.length) {
          return refuse(
            `There are no weekdays from ${day(picked).date} to ${to}.`,
          );
        }
      }

      let stored = days.map((each) => formatDate(each));
      let [user, rows] = await Promise.all([
        findCaller(caller.userId),
        db.query.desks.findMany({
          columns: {
            id: true,
            block: true,
            row: true,
            column: true,
            userId: true,
          },
          with: {
            user: { columns: { firstName: true, lastName: true } },
            reservations: {
              columns: { userId: true, date: true },
              where: inArray(reservations.date, stored),
              with: { users: { columns: { firstName: true, lastName: true } } },
            },
          },
          orderBy: [asc(desks.block), asc(desks.row), asc(desks.column)],
        }),
      ]);
      if (!user) return gone;

      let today = formatDate(now);
      // User IDs sign people in, so only an Admin with the admin scope sees
      // them, and only they can find someone by one.
      let showIds = caller.admin && user.role === "admin";
      let wanted = person?.toLowerCase();
      let matches = (name: string | null, id: string | null) =>
        wanted === undefined ||
        (name !== null && name.toLowerCase().includes(wanted)) ||
        (showIds && id !== null && id === wanted);

      let deskDayOf = (when: Date, value: string) => {
        let mine = rows.reduce(
          (held, desk) =>
            held +
            desk.reservations.filter(
              (r) => r.date === value && r.userId === user.id,
            ).length,
          0,
        );
        let isToday = value === today;
        let all = rows.map((desk) => {
          let booked = desk.reservations.filter((r) => r.date === value);
          let isYours = desk.userId === user.id;
          let allowed = isYours
            ? isOpenForBooking(when, now)
            : isToday && !isWeekend(when);
          let owner = desk.user ? fullName(desk.user) : null;
          let bookers = booked.map((r) => ({
            name: r.users ? fullName(r.users) : null,
            userId: r.userId,
          }));

          return {
            relevant:
              matches(owner, desk.userId) ||
              bookers.some((b) => matches(b.name, b.userId)),
            desk: {
              desk_id: desk.id,
              label: deskLabel(desk),
              owner,
              ...(showIds && desk.userId ? { owner_id: desk.userId } : {}),
              booked_by: bookers.map((b) => ({
                name: b.name ?? "Someone",
                is_you: b.userId === user.id,
                ...(showIds ? { user_id: b.userId } : {}),
              })),
              is_yours: isYours,
              you_can_book:
                booked.length === 0 && allowed && mine < MAX_DESKS_PER_DAY,
            },
          };
        });

        return {
          ...day(when),
          free_count: all.filter(({ desk }) => desk.booked_by.length === 0)
            .length,
          desks: all
            .filter(
              ({ relevant, desk }) =>
                relevant && (!only_free || desk.booked_by.length === 0),
            )
            .map(({ desk }) => desk),
        };
      };

      let answers = days.map((each, i) => deskDayOf(each, stored[i]));
      return to === undefined ? answer(answers[0]) : answer({ days: answers });
    },
  );

  server.registerTool(
    "list_my_bookings",
    {
      title: "My bookings",
      description: "Your desk bookings from today on, soonest first.",
      outputSchema: z.object({
        bookings: z.array(
          deskShape.extend({
            ...dayShape,
            is_your_desk: z.boolean(),
            desk_owner: z
              .string()
              .nullable()
              .describe("First name of the desk's owner, when it is not you"),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      let bookings = await listUpcomingBookings(caller.userId);

      return answer({
        bookings: bookings.map((booking) => ({
          desk_id: booking.deskId,
          label: deskLabel(booking.desk),
          ...day(parseDate(booking.date)),
          is_your_desk: booking.mine,
          desk_owner:
            booking.mine || !booking.ownerName
              ? null
              : capitalize(booking.ownerName),
        })),
      });
    },
  );

  server.registerTool(
    "book_desk",
    {
      title: "Book a desk",
      description:
        "Books a desk on one or more days, all or none. Without desk_id it books your own desk. To book another desk (today only), find its desk_id with list_desks first.",
      inputSchema: z.object({
        dates: z
          .array(isoDate)
          .min(1)
          .max(10)
          .describe("The days to book, YYYY-MM-DD"),
        desk_id: deskId
          .optional()
          .describe("The desk to book. Leave out to book your own desk."),
      }),
      outputSchema: z.object({
        booked: z.array(deskShape.extend(dayShape)),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      change(caller, "book_desk", input, async () => {
        let fail = (message: string) => ({
          ok: false,
          message,
          result: refuse(message),
        });
        let user = await findCaller(caller.userId);
        if (!user) return { ok: false, message: "No account", result: gone };

        let deskId = input.desk_id ?? user.desk?.id;
        if (deskId === undefined) {
          return fail(
            "You have no desk of your own. Pick one with list_desks and pass its desk_id.",
          );
        }

        let dates = input.dates.map(fromIso);
        let bad = input.dates.filter((_, i) => !dates[i]);
        if (bad.length) return fail(`Not real dates: ${bad.join(", ")}.`);

        let result = await bookDays(
          user.id,
          deskId,
          dates.map((date) => formatDate(date!)),
        );
        if (!result.ok) {
          return fail(
            [result.message.replace(/!$/, "."), result.description]
              .filter(Boolean)
              .join(" "),
          );
        }

        let desk = await db.query.desks.findFirst({
          where: eq(desks.id, deskId),
          columns: { block: true, row: true, column: true },
        });
        let label = desk ? deskLabel(desk) : String(deskId);
        let booked = result.days.map((date) => ({
          desk_id: deskId,
          label,
          ...day(date),
        }));

        return {
          ok: true,
          message: `Booked desk ${label} on ${booked.map((b) => b.date).join(", ")}`,
          result: answer({ booked }),
        };
      }),
  );

  server.registerTool(
    "cancel_bookings",
    {
      title: "Cancel bookings",
      description:
        "Cancels one or more of your own bookings. Get them from list_my_bookings. Bookings that are not yours are never touched and come back in not_found; when none was found, nothing changed and the call fails.",
      inputSchema: z.object({
        bookings: z
          .array(z.object({ desk_id: deskId, date: isoDate }))
          .min(1)
          .max(20),
      }),
      outputSchema: z.object({
        removed: z.array(z.object({ desk_id: deskId, ...dayShape })),
        not_found: z.array(z.object({ desk_id: deskId, date: z.string() })),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) =>
      change(caller, "cancel_bookings", input, async () => {
        let picked = input.bookings.flatMap(({ desk_id, date }) => {
          let parsed = fromIso(date);
          return parsed ? [{ deskId: desk_id, date: formatDate(parsed) }] : [];
        });

        // Only the caller's own: the person is part of every match.
        let deleted = picked.length
          ? await db
              .delete(reservations)
              .where(
                and(
                  eq(reservations.userId, caller.userId),
                  or(
                    ...picked.map((booking) =>
                      and(
                        eq(reservations.deskId, booking.deskId),
                        eq(reservations.date, booking.date),
                      ),
                    ),
                  ),
                ),
              )
              .returning({
                deskId: reservations.deskId,
                date: reservations.date,
              })
          : [];

        let removedKeys = new Set(
          deleted.map((row) => `${row.deskId}@${row.date}`),
        );
        let removed = deleted.flatMap((row) =>
          row.deskId !== null && row.date
            ? [{ desk_id: row.deskId, ...day(parseDate(row.date)) }]
            : [],
        );
        let notFound = input.bookings.filter(({ desk_id, date }) => {
          let parsed = fromIso(date);
          return (
            !parsed || !removedKeys.has(`${desk_id}@${formatDate(parsed)}`)
          );
        });

        if (!removed.length) {
          let message = `None of these is one of your bookings: ${notFound
            .map(({ desk_id, date }) => `desk_id ${desk_id} on ${date}`)
            .join(
              ", ",
            )}. Nothing changed. Check list_my_bookings for the desk_id and date of each.`;
          return { ok: false, message: "None found", result: refuse(message) };
        }

        return {
          ok: true,
          message: `Removed ${removed.length}, not found ${notFound.length}`,
          result: answer({ removed, not_found: notFound }),
        };
      }),
  );

  registerInsightTools(server, caller);
  if (caller.admin) registerAdminTools(server, caller);

  return server;
}

function registerAdminTools(
  server: McpServer,
  caller: { userId: string; clientId: string },
) {
  server.registerTool(
    "admin_list_people",
    {
      title: "Admin: people",
      description:
        "Everyone in MyDesk: user ID, name, role, own desk and whether they have a weekly booking. Use the user IDs with the other admin_ tools.",
      outputSchema: z.object({
        people: z.array(
          z.object({
            user_id: z.string(),
            name: z.string(),
            role: z.enum(["user", "admin"]),
            desk: deskShape.nullable(),
            has_weekly_booking: z.boolean(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      let user = await findCaller(caller.userId);
      if (!user) return gone;
      if (user.role !== "admin") return notAdmin;

      let { desks: allDesks, people } = await loadAdminData();
      let byId = new Map(allDesks.map((desk) => [desk.id, desk]));

      return answer({
        people: people.map((person) => {
          let desk = person.deskId === null ? null : byId.get(person.deskId);
          return {
            user_id: person.id,
            name: fullName(person),
            role: person.role,
            desk: desk ? { desk_id: desk.id, label: deskLabel(desk) } : null,
            has_weekly_booking: person.hasRecurring,
          };
        }),
      });
    },
  );

  server.registerTool(
    "admin_assign_desk",
    {
      title: "Admin: give a desk to someone",
      description:
        "Makes a desk someone's own. Its old owner loses it and their bookings on it after today; the new owner gives up any desk they had, with their later bookings on it. Weekly bookings of both stop.",
      inputSchema: z.object({
        desk_id: deskId,
        user_id: z.string().max(MAX_TEXT).describe("The new owner's user ID"),
      }),
      outputSchema: adminOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) =>
      adminChange(caller, "admin_assign_desk", input, () =>
        moveDesk(input.desk_id, input.user_id),
      ),
  );

  server.registerTool(
    "admin_unassign_desk",
    {
      title: "Admin: unassign a desk",
      description:
        "Takes a desk from its owner, so nobody owns it. They lose their bookings on it after today, and their weekly booking stops.",
      inputSchema: z.object({ desk_id: deskId }),
      outputSchema: adminOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) =>
      adminChange(caller, "admin_unassign_desk", input, () =>
        unassignDesk(input.desk_id),
      ),
  );

  server.registerTool(
    "admin_book_for",
    {
      title: "Admin: book a desk for someone",
      description:
        "Books a desk for someone on one or more days, all or none, as Admin › Bookings › Add booking does: any desk, weekdays of this week and next, today all day. Their limit of two desks a day still holds. Get user IDs and their own desk from admin_list_people.",
      inputSchema: z.object({
        user_id: z.string().max(MAX_TEXT).describe("Who the booking is for"),
        desk_id: deskId,
        dates: z
          .array(isoDate)
          .min(1)
          .max(10)
          .describe("The days to book, YYYY-MM-DD"),
      }),
      outputSchema: adminOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      adminChange(caller, "admin_book_for", input, async () => {
        let dates = input.dates.map(fromIso);
        let bad = input.dates.filter((_, i) => !dates[i]);
        if (bad.length) {
          return {
            ok: false,
            status: 400,
            message: `Not real dates: ${bad.join(", ")}`,
          };
        }
        return bookFor(
          input.user_id,
          input.desk_id,
          dates.map((date) => formatDate(date!)),
        );
      }),
  );

  let adminBooking = z.object({
    desk_id: deskId,
    date: isoDate,
    user_id: z.string().max(MAX_TEXT).describe("Who booked it"),
  });

  server.registerTool(
    "admin_cancel_booking",
    {
      title: "Admin: cancel people's bookings",
      description:
        "Cancels bookings of anyone, each named by desk, day and who booked it, in one change. Get desk_id and booked_by[].user_id from list_desks. Bookings that aren't there come back in not_found; when none was found, nothing changed and the call fails.",
      inputSchema: z.object({
        bookings: z.array(adminBooking).min(1).max(50),
      }),
      outputSchema: z.object({
        message: z.string(),
        removed: z.array(
          z.object({ desk_id: deskId, ...dayShape, user_id: z.string() }),
        ),
        not_found: z.array(adminBooking),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      asAdmin(caller, "admin_cancel_booking", input, async () => {
        let key = (booking: { deskId: number; date: string; userId: string }) =>
          `${booking.deskId}@${booking.date}@${booking.userId}`;
        // Each booking once, so the counts below add up.
        let unique = [
          ...new Map(
            input.bookings.map((booking) => [
              `${booking.desk_id}@${booking.date}@${booking.user_id.trim().toLowerCase()}`,
              booking,
            ]),
          ).values(),
        ];
        let asked = unique.map((booking) => {
          let date = fromIso(booking.date);
          return {
            booking,
            picked: date && {
              deskId: booking.desk_id,
              date: formatDate(date),
              userId: booking.user_id.trim().toLowerCase(),
            },
          };
        });
        let picked = asked.flatMap(({ picked }) => (picked ? [picked] : []));

        let deleted = picked.length
          ? await deletePicked(picked, caller.userId)
          : [];
        let removedKeys = new Set(
          deleted.flatMap(({ deskId, date, userId }) =>
            deskId !== null && date ? [key({ deskId, date, userId })] : [],
          ),
        );
        let removed = deleted.flatMap(({ deskId, date, userId }) =>
          deskId !== null && date
            ? [{ desk_id: deskId, ...day(parseDate(date)), user_id: userId }]
            : [],
        );
        let notFound = asked
          .filter(({ picked }) => !picked || !removedKeys.has(key(picked)))
          .map(({ booking }) => booking);

        if (!removed.length) {
          let message =
            "None of these bookings is there. Nothing changed. Check list_desks for each day's desk_id and booked_by[].user_id.";
          return { ok: false, message: "None found", result: refuse(message) };
        }

        let message = `Cancelled ${removed.length} of ${unique.length}`;
        return {
          ok: true,
          message,
          result: answer({ message, removed, not_found: notFound }),
        };
      }),
  );

  server.registerTool(
    "admin_clear_bookings",
    {
      title: "Admin: clear bookings",
      description:
        "Cancels every booking from today on of one desk (desk_id), or of one person on any desk (user_id), as Clear bookings in the Admin tab does. Pass one of the two. A weekly booking keeps adding new days; it isn't stopped.",
      inputSchema: z.object({
        desk_id: deskId.optional(),
        user_id: z.string().max(MAX_TEXT).optional(),
      }),
      outputSchema: adminOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) =>
      adminChange(caller, "admin_clear_bookings", input, async () => {
        if ((input.desk_id === undefined) === (input.user_id === undefined)) {
          return {
            ok: false,
            status: 400,
            message: "Pass either desk_id or user_id",
          };
        }
        return clearBookings(
          input.desk_id === undefined
            ? { userId: input.user_id! }
            : { deskId: input.desk_id },
          caller.userId,
        );
      }),
  );

  server.registerTool(
    "admin_add_person",
    {
      title: "Admin: add a person",
      description:
        "Adds someone to MyDesk, optionally with a desk nobody owns. They sign in with the user ID, so it must be the six characters they will type.",
      inputSchema: z.object({
        user_id: z
          .string()
          .length(CODE_LENGTH)
          .describe("Six characters, as they will sign in"),
        first_name: z.string().max(MAX_TEXT),
        last_name: z.string().max(MAX_TEXT),
        desk_id: deskId
          .optional()
          .describe("A desk nobody owns, to make theirs"),
      }),
      outputSchema: adminOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      adminChange(caller, "admin_add_person", input, async () => {
        let added = await addPersonAt(
          {
            id: input.user_id,
            firstName: input.first_name,
            lastName: input.last_name,
          },
          input.desk_id ?? null,
        );
        return added.ok
          ? added
          : {
              ok: false,
              status: added.status,
              message: Object.values(added.errors)
                .map((error) => error.replace(/\.$/, ""))
                .join(". "),
            };
      }),
  );
}
