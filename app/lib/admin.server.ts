import { format } from "date-fns";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
} from "drizzle-orm";
import { data } from "react-router";
import { dataWithError, dataWithSuccess, redirectWithError } from "remix-toast";
import { requireUser, type AuthArgs } from "~/cookies.server";
import { bookDays, deletePicked, pickedBookings } from "~/lib/bookings.server";
import { CronError, deleteCron } from "~/lib/cron";
import { todayStart } from "~/lib/dates";
import { db } from "~/lib/db/drizzle.server";
import { desks, reservations, users } from "~/lib/db/schema";
import { markRemovedByAdmin, removedBooking } from "~/lib/history.server";
import {
  addPerson,
  checkNewPerson,
  personWithId,
  type NewPersonErrors,
} from "~/lib/people.server";
import { capitalize, deskLabel, plural } from "~/lib/utils";

// The Admin tab: who owns which desk, who is who, and what is booked. Every
// loader and action here checks the role itself; hiding the tab is not enough.

export async function requireAdmin(args: AuthArgs) {
  let session = await requireUser(args);

  if (session.role !== "admin") {
    throw await redirectWithError("/", {
      message: "Unauthorized!",
      description: "You cannot access admin routes as a normal user.",
    });
  }

  return session;
}

export type AdminDesk = {
  id: number;
  block: number;
  row: number;
  column: number;
  owner: { id: string; firstName: string; lastName: string } | null;
};

export type AdminPerson = {
  id: string;
  firstName: string;
  lastName: string;
  role: "user" | "admin";
  deskId: number | null;
  hasRecurring: boolean;
};

export type AdminBooking = {
  deskId: number;
  userId: string;
  date: string;
  dateTimestamp: number;
};

/** Everything the three lists need, from today on. The office is small. */
export async function loadAdminData() {
  let [deskRows, userRows, bookingRows] = await Promise.all([
    db.query.desks.findMany({
      columns: { id: true, block: true, row: true, column: true },
      with: {
        user: { columns: { id: true, firstName: true, lastName: true } },
      },
      orderBy: [asc(desks.block), asc(desks.row), asc(desks.column)],
    }),
    db.query.users.findMany({
      columns: {
        id: true,
        firstName: true,
        lastName: true,
        role: true,
        autoReservationsCronId: true,
      },
      orderBy: [asc(users.firstName), asc(users.lastName)],
    }),
    db
      .select({
        deskId: reservations.deskId,
        userId: reservations.userId,
        date: reservations.date,
        dateTimestamp: reservations.dateTimestamp,
      })
      .from(reservations)
      .where(
        and(
          gte(reservations.dateTimestamp, todayStart()),
          isNotNull(reservations.deskId),
          isNotNull(reservations.date),
        ),
      )
      .orderBy(asc(reservations.dateTimestamp)),
  ]);

  let deskOf = new Map<string, number>();
  for (let desk of deskRows) {
    // A person should have one desk. Older data may have given someone two;
    // the first one wins here and reassigning either desk sorts it out.
    if (desk.user && !deskOf.has(desk.user.id)) {
      deskOf.set(desk.user.id, desk.id);
    }
  }

  let adminDesks: AdminDesk[] = deskRows.map((desk) => ({
    id: desk.id,
    block: desk.block,
    row: desk.row,
    column: desk.column,
    owner: desk.user,
  }));

  let people: AdminPerson[] = userRows.map((user) => ({
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role === "admin" ? "admin" : "user",
    deskId: deskOf.get(user.id) ?? null,
    hasRecurring: !!user.autoReservationsCronId,
  }));

  let bookings: AdminBooking[] = bookingRows.flatMap((row) =>
    row.deskId !== null && row.date && row.dateTimestamp !== null
      ? [
          {
            deskId: row.deskId,
            userId: row.userId,
            date: row.date,
            dateTimestamp: row.dateTimestamp,
          },
        ]
      : [],
  );

  return { desks: adminDesks, people, bookings };
}

/**
 * Stops someone's weekly booking, if they have one. The job stays saved on
 * them until cron-job.org confirms it is gone, so a stop that did not happen
 * is never reported as done and can be tried again. Returns false then.
 */
async function stopRecurring(userId: string) {
  let user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { autoReservationsCronId: true },
  });
  let cronId = user?.autoReservationsCronId;

  if (!cronId) {
    return true;
  }

  try {
    await deleteCron({ cronId });
  } catch (error) {
    if (!(error instanceof CronError)) throw error;
    console.error(error);
    return false;
  }

  await db
    .update(users)
    .set({ autoReservationsCronId: null })
    .where(and(eq(users.id, userId), eq(users.autoReservationsCronId, cronId)));

  return true;
}

/**
 * Takes desks away from their owner: they lose them, and so do the days they
 * booked on them after today. Today stays, since they may already be sitting
 * there. Only while the desks are still theirs, in case someone else moved
 * them meanwhile. Pass the transaction when it is part of a move.
 */
async function releaseDesks(
  deskIds: number[],
  ownerId: string,
  tx: Pick<typeof db, "update" | "delete" | "select"> = db,
) {
  await tx
    .update(desks)
    .set({ userId: null })
    .where(and(inArray(desks.id, deskIds), eq(desks.userId, ownerId)));
  let removed = await tx
    .delete(reservations)
    .where(
      and(
        inArray(reservations.deskId, deskIds),
        eq(reservations.userId, ownerId),
        gt(reservations.dateTimestamp, todayStart()),
      ),
    )
    .returning(removedBooking);
  await markRemovedByAdmin(removed, tx);
}

/** Thrown inside a move's transaction to undo it when the desk changed meanwhile. */
class DeskChanged extends Error {}

/** Thrown inside the add-person transaction when the ID is taken. */
class IdTaken extends Error {}

/** Said when a desk moved but the scheduler could not be reached to stop a weekly job. */
let stopLater =
  "The scheduler could not be reached, so the weekly booking stops on its next run instead.";

/** What a successful action returns, so a sheet knows it may close. */
let done = { ok: true } as const;

/** What the add-person form says is wrong, field by field. */
export type AddPersonErrors = NewPersonErrors & { deskId?: string };

export type AdminActionData =
  typeof done | { ok: false; errors: AddPersonErrors } | null;

function field(formData: FormData, name: string) {
  let value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

let deskName = (desk: { block: number; row: number; column: number }) =>
  `desk ${deskLabel(desk)}`;

/**
 * How an admin change went, for the web app's toasts and the assistants'
 * answers alike. `warning` is a change that happened with a catch.
 */
export type AdminOutcome =
  | { ok: true; message: string; warning?: string }
  | { ok: false; status: number; message: string; description?: string };

function toToast(outcome: AdminOutcome) {
  if (!outcome.ok) {
    let { status, message, description } = outcome;
    return dataWithError(
      null,
      description ? { message, description } : { message },
      { status },
    );
  }

  return outcome.warning
    ? dataWithError(done, {
        message: outcome.message,
        description: outcome.warning,
      })
    : dataWithSuccess(done, { message: outcome.message });
}

/**
 * Gives a desk to someone. The new owner gives up any desk they had, so
 * nobody ends up with two, and the old owner loses the desk's later days.
 */
export async function moveDesk(
  deskId: number,
  ownerId: string,
): Promise<AdminOutcome> {
  let newOwnerId = ownerId.trim().toLowerCase();
  let [desk, newOwner] = await Promise.all([
    db.query.desks.findFirst({ where: eq(desks.id, deskId) }),
    db.query.users.findFirst({ where: eq(users.id, newOwnerId) }),
  ]);

  if (!desk || !newOwner) {
    return {
      ok: false,
      status: 404,
      message: desk ? "Person not found" : "Desk not found",
    };
  }
  if (desk.userId === newOwner.id) {
    return {
      ok: true,
      message: `${capitalize(newOwner.firstName)} already has this desk`,
    };
  }

  // One transaction, so if someone else took the desk meanwhile the whole
  // move is undone and nobody loses a desk or a booking.
  let previousDesks = await db.query.desks.findMany({
    where: and(eq(desks.userId, newOwner.id), ne(desks.id, deskId)),
    columns: { id: true },
  });
  let previousIds = previousDesks.map((previous) => previous.id);

  try {
    await db.transaction(async (tx) => {
      if (desk.userId) await releaseDesks([deskId], desk.userId, tx);
      let claimed = await tx
        .update(desks)
        .set({ userId: newOwner.id })
        .where(and(eq(desks.id, deskId), isNull(desks.userId)))
        .returning({ id: desks.id });

      if (claimed.length === 0) throw new DeskChanged();
      if (previousIds.length) {
        await releaseDesks(previousIds, newOwner.id, tx);
      }
    });
  } catch (error) {
    if (!(error instanceof DeskChanged)) throw error;

    return {
      ok: false,
      status: 409,
      message: "The desk changed meanwhile",
      description: "Nothing was moved. Look again and try once more.",
    };
  }

  // Their weekly jobs were for the desks they no longer have.
  let stopped = await Promise.all([
    previousIds.length ? stopRecurring(newOwner.id) : true,
    desk.userId ? stopRecurring(desk.userId) : true,
  ]);
  let message = `Moved ${deskName(desk)} to ${capitalize(newOwner.firstName)}`;

  return stopped.every(Boolean)
    ? { ok: true, message }
    : { ok: true, message, warning: stopLater };
}

/** Takes a desk from its owner, with their later days on it. */
export async function unassignDesk(deskId: number): Promise<AdminOutcome> {
  let desk = await db.query.desks.findFirst({ where: eq(desks.id, deskId) });

  if (!desk) {
    return { ok: false, status: 404, message: "Desk not found" };
  }
  let message = `${capitalize(deskName(desk))} is unclaimed now`;
  let ownerId = desk.userId;

  if (!ownerId) {
    return { ok: true, message };
  }

  await db.transaction((tx) => releaseDesks([deskId], ownerId, tx));

  return (await stopRecurring(ownerId))
    ? { ok: true, message }
    : { ok: true, message, warning: stopLater };
}

/**
 * Cancels one person's booking of a desk on a day (`date` as stored). The
 * person too: the row may be old, and the day taken by someone else since.
 * Their booking is not the one the admin asked to cancel.
 */
export async function cancelBookingOf(
  deskId: number,
  date: string,
  userId: string,
  /** The Admin cancelling it: their own booking is theirs to cancel. */
  adminId: string,
): Promise<AdminOutcome> {
  // With its history flag, or neither: unflagged it would read as theirs.
  let deleted = await db.transaction(async (tx) => {
    let removed = await tx
      .delete(reservations)
      .where(
        and(
          eq(reservations.deskId, deskId),
          eq(reservations.date, date),
          eq(reservations.userId, userId),
        ),
      )
      .returning(removedBooking);
    if (userId !== adminId) await markRemovedByAdmin(removed, tx);
    return removed;
  });

  return deleted.length
    ? { ok: true, message: "Booking cancelled" }
    : { ok: false, status: 404, message: "Booking not found" };
}

/**
 * Cancels every booking from today on of one desk, or of one person, on any
 * desk. Bookings the Admin made for themselves stay theirs in the history.
 */
export async function clearBookings(
  of: { deskId: number } | { userId: string },
  adminId: string,
): Promise<AdminOutcome> {
  let where;
  if ("deskId" in of) {
    let desk = Number.isInteger(of.deskId)
      ? await db.query.desks.findFirst({
          where: eq(desks.id, of.deskId),
          columns: { id: true },
        })
      : undefined;
    if (!desk) return { ok: false, status: 404, message: "Desk not found" };
    where = eq(reservations.deskId, desk.id);
  } else {
    let person = await db.query.users.findFirst({
      where: eq(users.id, of.userId.trim().toLowerCase()),
      columns: { id: true },
    });
    if (!person) return { ok: false, status: 404, message: "Person not found" };
    where = eq(reservations.userId, person.id);
  }

  let deleted = await db.transaction(async (tx) => {
    let removed = await tx
      .delete(reservations)
      .where(and(where, gte(reservations.dateTimestamp, todayStart())))
      .returning(removedBooking);
    await markRemovedByAdmin(
      removed.filter((booking) => booking.userId !== adminId),
      tx,
    );
    return removed;
  });

  return { ok: true, message: `Cleared ${plural(deleted.length, "booking")}` };
}

/**
 * Books a desk for someone on days (`dd.MM.yyyy`), all or none, with the same
 * limits as their own booking, except that any desk and today after 11:00
 * are open.
 */
export async function bookFor(
  userId: string,
  deskId: number,
  dates: string[],
): Promise<AdminOutcome> {
  if (!Number.isInteger(deskId)) {
    return { ok: false, status: 404, message: "Desk not found" };
  }

  let [person, desk] = await Promise.all([
    db.query.users.findFirst({
      where: eq(users.id, userId.trim().toLowerCase()),
      columns: { id: true, firstName: true },
    }),
    db.query.desks.findFirst({ where: eq(desks.id, deskId) }),
  ]);

  if (!person || !desk) {
    return {
      ok: false,
      status: 404,
      message: desk ? "Person not found" : "Desk not found",
    };
  }

  let name = capitalize(person.firstName);
  let booked = await bookDays(person.id, desk.id, dates, {
    onBehalfOf: name,
  });

  if (!booked.ok) {
    let { status, message, description } = booked;
    return { ok: false, status, message, description };
  }

  let days = booked.days.map((day) => format(day, "EEE d MMM")).join(", ");
  return {
    ok: true,
    message: `Booked ${deskName(desk)} for ${name} on ${days}`,
  };
}

/**
 * Adds a person, optionally at a desk. Only an unclaimed desk: taking a desk
 * from someone is a move, with its own confirm.
 */
export async function addPersonAt(
  input: { id: string; firstName: string; lastName: string },
  deskId: number | null,
): Promise<
  | { ok: true; message: string }
  | { ok: false; status: number; errors: AddPersonErrors }
> {
  let { person, errors } = checkNewPerson(input);

  if (errors) {
    return { ok: false, status: 400, errors };
  }

  let desk =
    deskId !== null
      ? await db.query.desks.findFirst({ where: eq(desks.id, deskId) })
      : undefined;

  if (deskId !== null && !desk) {
    return { ok: false, status: 404, errors: { deskId: "Desk not found" } };
  }

  // One transaction, so a desk someone took meanwhile adds nobody.
  try {
    await db.transaction(async (tx) => {
      if (!(await addPerson(person, tx))) throw new IdTaken();
      if (deskId === null) return;

      let claimed = await tx
        .update(desks)
        .set({ userId: person.id })
        .where(and(eq(desks.id, deskId), isNull(desks.userId)))
        .returning({ id: desks.id });
      if (claimed.length === 0) throw new DeskChanged();
    });
  } catch (error) {
    if (error instanceof IdTaken) {
      let owner = await personWithId(person.id);
      return {
        ok: false,
        status: 409,
        errors: {
          id: owner
            ? `Already used by ${capitalize(owner.firstName)} ${capitalize(owner.lastName)}`
            : "This user ID is already used",
        },
      };
    }
    if (error instanceof DeskChanged) {
      return {
        ok: false,
        status: 409,
        errors: { deskId: "Someone took this desk meanwhile. Pick another." },
      };
    }
    throw error;
  }

  let name = `${capitalize(person.firstName)} ${capitalize(person.lastName)}`;
  return {
    ok: true,
    message: desk ? `Added ${name} at ${deskName(desk)}` : `Added ${name}`,
  };
}

export async function handleAdminAction(args: AuthArgs) {
  let { userId: adminId } = await requireAdmin(args);
  let formData = await args.request.formData();
  let intent = field(formData, "intent");

  switch (intent) {
    case "reassign":
      return toToast(
        await moveDesk(
          Number(field(formData, "deskId")),
          field(formData, "userId"),
        ),
      );

    case "unassign":
      return toToast(await unassignDesk(Number(field(formData, "deskId"))));

    case "cancel":
      return toToast(
        await cancelBookingOf(
          Number(field(formData, "deskId")),
          field(formData, "date"),
          field(formData, "userId"),
          adminId,
        ),
      );

    case "book":
      return toToast(
        await bookFor(
          field(formData, "userId"),
          Number(field(formData, "deskId")),
          [field(formData, "date")],
        ),
      );

    case "cancel-many": {
      let picked = pickedBookings(formData);

      if (!picked) {
        return dataWithError(
          null,
          { message: "No bookings picked" },
          { status: 400 },
        );
      }

      let deleted = (await deletePicked(picked, adminId)).length;

      if (!deleted) {
        return dataWithError(
          null,
          { message: "Bookings not found" },
          { status: 404 },
        );
      }

      return dataWithSuccess(done, {
        message: `Removed ${plural(deleted, "booking")}`,
      });
    }

    case "clear-desk":
      return toToast(
        await clearBookings(
          { deskId: Number(field(formData, "deskId")) },
          adminId,
        ),
      );

    case "clear-person":
      return toToast(
        await clearBookings({ userId: field(formData, "userId") }, adminId),
      );

    case "stop-recurring": {
      let userId = field(formData, "userId");

      if (!(await stopRecurring(userId))) {
        return dataWithError(
          null,
          {
            message: "Could not reach the scheduler",
            description:
              "The weekly booking is still on. Try again in a moment.",
          },
          { status: 502 },
        );
      }

      return dataWithSuccess(done, { message: "Recurring booking stopped" });
    }

    case "add-person": {
      let pickedDesk = field(formData, "deskId");
      let added = await addPersonAt(
        {
          id: field(formData, "userId"),
          firstName: field(formData, "firstName"),
          lastName: field(formData, "lastName"),
        },
        pickedDesk ? Number(pickedDesk) : null,
      );

      return added.ok
        ? dataWithSuccess(done, { message: added.message })
        : data(
            { ok: false as const, errors: added.errors },
            { status: added.status },
          );
    }

    case "rename": {
      let userId = field(formData, "userId");
      let firstName = field(formData, "firstName");
      let lastName = field(formData, "lastName");

      if (!firstName || !lastName) {
        return dataWithError(
          null,
          { message: "First and last name are both needed" },
          { status: 400 },
        );
      }

      await db
        .update(users)
        .set({ firstName, lastName })
        .where(eq(users.id, userId));

      return dataWithSuccess(done, {
        message: `Saved ${firstName} ${lastName}`,
      });
    }

    case "set-role": {
      let userId = field(formData, "userId");
      let role: "admin" | "user" =
        field(formData, "role") === "admin" ? "admin" : "user";

      // Keeps at least one admin around: you cannot demote yourself.
      if (userId === adminId && role !== "admin") {
        return dataWithError(
          null,
          { message: "You cannot remove your own admin role" },
          { status: 400 },
        );
      }

      let updated = await db
        .update(users)
        .set({ role })
        .where(eq(users.id, userId))
        .returning({ firstName: users.firstName });

      if (!updated.length) {
        return dataWithError(
          null,
          { message: "Person not found" },
          { status: 404 },
        );
      }

      let name = capitalize(updated[0].firstName);
      return dataWithSuccess(done, {
        message:
          role === "admin"
            ? `${name} is an admin now`
            : `${name} is no longer an admin`,
      });
    }

    default:
      return dataWithError(
        null,
        { message: "Unknown action" },
        { status: 400 },
      );
  }
}
