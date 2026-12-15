/**
 * TeamSpace database schema (Drizzle ORM).
 *
 * This file is the source of truth for tables and columns. `npm run db:generate`
 * turns changes here into a reviewed SQL migration under /drizzle.
 *
 * Tenancy rules (see docs/architecture.md section 4):
 * - A school is a tenant. Every row that belongs to a school carries `school_id`.
 * - Rows that link two school-owned things (for example a membership to an era)
 *   use *composite* foreign keys on (school_id, id), so the database itself
 *   refuses to link a Hastings membership to another school's era.
 * - Row-Level Security policies live in hand-written SQL migrations
 *   (drizzle/0001_security.sql and later), not here, so they can be reviewed as
 *   plain SQL. A test fails if any table is created without RLS turned on.
 */
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const schoolStatus = pgEnum("school_status", ["active", "archived"]);
export const membershipRole = pgEnum("membership_role", ["member", "moderator", "admin"]);
export const membershipStatus = pgEnum("membership_status", ["pending", "active", "suspended"]);

/** A school is a tenant: a walled-off community (for example Hastings College). */
export const schools = pgTable(
  "schools",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Short, URL-safe name used in links: /s/hastings */
    slug: text("slug").notNull(),
    status: schoolStatus("status").notNull().default("active"),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("schools_slug_key").on(t.slug),
    check("schools_slug_format", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
  ],
);

/** An era within a school, for example "Football 1976–1981". Eras may overlap. */
export const eras = pgTable(
  "eras",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    schoolId: uuid("school_id")
      .notNull()
      .references(() => schools.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    startYear: integer("start_year").notNull(),
    endYear: integer("end_year").notNull(),
    description: text("description"),
    ...timestamps,
  },
  (t) => [
    // Target for composite foreign keys from other school-owned tables.
    unique("eras_school_id_id_key").on(t.schoolId, t.id),
    index("eras_school_id_idx").on(t.schoolId),
    check("eras_year_range", sql`${t.endYear} >= ${t.startYear}`),
    check("eras_year_sane", sql`${t.startYear} between 1850 and 2200`),
  ],
);

/**
 * A person who can sign in. Identity (email codes, sessions) is handled by
 * Clerk; we only keep Clerk's user ID and a copy of basic profile fields.
 * Users are global (not per school): one person can belong to several schools.
 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The sign-in provider's user ID (Clerk "user_..."). */
    authProviderId: text("auth_provider_id").notNull(),
    email: text("email"),
    displayName: text("display_name").notNull().default(""),
    avatarUrl: text("avatar_url"),
    /** TeamSpace operators (Steve). Can see every school for support. */
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("users_auth_provider_id_key").on(t.authProviderId),
    index("users_email_lower_idx").on(sql`lower(${t.email})`),
  ],
);

/** Links a user to a school, with a role and a status. */
export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    schoolId: uuid("school_id")
      .notNull()
      .references(() => schools.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: membershipRole("role").notNull().default("member"),
    status: membershipStatus("status").notNull().default("pending"),
    approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique("memberships_school_id_user_id_key").on(t.schoolId, t.userId),
    unique("memberships_school_id_id_key").on(t.schoolId, t.id),
    index("memberships_user_id_idx").on(t.userId),
  ],
);

/** Which era(s) a member belongs to ("I played 1977–1980"). */
export const membershipEras = pgTable(
  "membership_eras",
  {
    schoolId: uuid("school_id").notNull(),
    membershipId: uuid("membership_id").notNull(),
    eraId: uuid("era_id").notNull(),
    /** Free text, for example "1977–1980" or "Senior year only". */
    yearsText: text("years_text"),
    /** Playing position, for example "Linebacker". */
    position: text("position"),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.membershipId, t.eraId] }),
    // Composite keys: the membership and the era must be in the SAME school.
    foreignKey({
      name: "membership_eras_membership_fk",
      columns: [t.schoolId, t.membershipId],
      foreignColumns: [memberships.schoolId, memberships.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "membership_eras_era_fk",
      columns: [t.schoolId, t.eraId],
      foreignColumns: [eras.schoolId, eras.id],
    }).onDelete("cascade"),
    index("membership_eras_school_id_idx").on(t.schoolId),
    index("membership_eras_era_id_idx").on(t.eraId),
  ],
);

/**
 * Append-only record of sensitive actions (approvals, role changes, removals).
 * The application database role may insert and read, never update or delete.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** Null for platform-level actions that are not about one school. */
    schoolId: uuid("school_id").references(() => schools.id, { onDelete: "set null" }),
    /** Null when the system (a background job) acted. */
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_log_school_id_created_at_idx").on(t.schoolId, t.createdAt)],
);

export const invitationChannel = pgEnum("invitation_channel", ["email", "share_link"]);
export const invitationStatus = pgEnum("invitation_status", ["pending", "accepted", "revoked"]);
export const joinRequestStatus = pgEnum("join_request_status", ["pending", "approved", "declined"]);

/**
 * An invitation to join a school. The link carries a token; we store only a
 * SHA-256 hash of it (token_hash), so a database leak does not leak working
 * links. The token itself is derived from the invitation ID with a server-side
 * secret (src/server/enrollment/tokens.ts), so the worker can rebuild the link
 * for the email without it ever being stored anywhere.
 *
 * The era foreign keys on invitations and join_requests are composite (same
 * school) and are redefined in drizzle/0003_enrollment_security.sql as
 * ON DELETE SET NULL (era_id), which Drizzle cannot express: deleting an era
 * clears the suggestion instead of blocking the delete or touching school_id.
 *
 * Expiry is a timestamp, not a status: an invitation is "expired" when it is
 * still pending and expires_at has passed.
 */
export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    schoolId: uuid("school_id")
      .notNull()
      .references(() => schools.id, { onDelete: "cascade" }),
    /** email: TeamSpace emails the link. share_link: the inviter sends it themselves. */
    channel: invitationChannel("channel").notNull(),
    email: text("email"),
    inviteeName: text("invitee_name"),
    /** The era the invitee will be placed in when they accept (optional). */
    eraId: uuid("era_id"),
    invitedBy: uuid("invited_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    status: invitationStatus("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Set by the worker once the email provider accepted the message. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: uuid("accepted_by").references(() => users.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    unique("invitations_school_id_id_key").on(t.schoolId, t.id),
    uniqueIndex("invitations_token_hash_key").on(t.tokenHash),
    foreignKey({
      name: "invitations_era_fk",
      columns: [t.schoolId, t.eraId],
      foreignColumns: [eras.schoolId, eras.id],
    }),
    index("invitations_school_id_created_at_idx").on(t.schoolId, t.createdAt),
    index("invitations_invited_by_created_at_idx").on(t.invitedBy, t.createdAt),
    // At most one open invitation per email address per school.
    uniqueIndex("invitations_open_email_key")
      .on(t.schoolId, sql`lower(${t.email})`)
      .where(sql`${t.status} = 'pending' and ${t.email} is not null`),
    check("invitations_email_channel", sql`${t.channel} <> 'email' or ${t.email} is not null`),
    check(
      "invitations_email_format",
      sql`${t.email} is null or ${t.email} ~ '^[^@\\s]+@[^@\\s]+$'`,
    ),
  ],
);

/**
 * "Let me in": a signed-in person asks to join a school. Creating one also
 * creates a PENDING membership (so the person sees "pending" on their home
 * page); a moderator or admin approves (membership becomes active) or declines
 * (the pending membership is removed, the request is kept for the record).
 */
export const joinRequests = pgTable(
  "join_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    schoolId: uuid("school_id")
      .notNull()
      .references(() => schools.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The era the person says they belong to (optional; moderators can change it). */
    eraId: uuid("era_id"),
    /** Free text, for example "1977–1980". */
    yearsText: text("years_text"),
    position: text("position"),
    message: text("message"),
    status: joinRequestStatus("status").notNull().default("pending"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    ...timestamps,
  },
  (t) => [
    unique("join_requests_school_id_id_key").on(t.schoolId, t.id),
    foreignKey({
      name: "join_requests_era_fk",
      columns: [t.schoolId, t.eraId],
      foreignColumns: [eras.schoolId, eras.id],
    }),
    // One open request per person per school.
    uniqueIndex("join_requests_open_key")
      .on(t.schoolId, t.userId)
      .where(sql`${t.status} = 'pending'`),
    index("join_requests_school_id_status_idx").on(t.schoolId, t.status),
    index("join_requests_user_id_idx").on(t.userId),
    check("join_requests_message_length", sql`length(${t.message}) <= 2000`),
  ],
);

export type School = typeof schools.$inferSelect;
export type Era = typeof eras.$inferSelect;
export type User = typeof users.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type MembershipEra = typeof membershipEras.$inferSelect;
export type AuditLogEntry = typeof auditLog.$inferSelect;
