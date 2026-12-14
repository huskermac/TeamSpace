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

export type School = typeof schools.$inferSelect;
export type Era = typeof eras.$inferSelect;
export type User = typeof users.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type MembershipEra = typeof membershipEras.$inferSelect;
export type AuditLogEntry = typeof auditLog.$inferSelect;
