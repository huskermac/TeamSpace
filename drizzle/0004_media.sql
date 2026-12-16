CREATE TYPE "public"."media_kind" AS ENUM('photo', 'video');--> statement-breakpoint
CREATE TYPE "public"."media_status" AS ENUM('uploading', 'processing', 'ready', 'failed', 'removed');--> statement-breakpoint
CREATE TABLE "media_eras" (
	"school_id" uuid NOT NULL,
	"media_id" uuid NOT NULL,
	"era_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_eras_media_id_era_id_pk" PRIMARY KEY("media_id","era_id")
);
--> statement-breakpoint
CREATE TABLE "media_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"school_id" uuid NOT NULL,
	"uploader_id" uuid NOT NULL,
	"kind" "media_kind" NOT NULL,
	"status" "media_status" DEFAULT 'uploading' NOT NULL,
	"original_key" text NOT NULL,
	"original_filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"upload_id" text,
	"width" integer,
	"height" integer,
	"duration_s" real,
	"taken_at" timestamp with time zone,
	"taken_year" integer,
	"caption" text,
	"thumb_key" text,
	"display_key" text,
	"mux_asset_id" text,
	"mux_playback_id" text,
	"checksum_sha256" text,
	"keep_location" boolean DEFAULT false NOT NULL,
	"had_location" boolean,
	"failure_reason" text,
	"processed_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_items_school_id_id_key" UNIQUE("school_id","id"),
	CONSTRAINT "media_items_original_key" CHECK ("media_items"."original_key" = 'schools/' || "media_items"."school_id" || '/media/' || "media_items"."id" || '/original'),
	CONSTRAINT "media_items_derived_keys" CHECK (("media_items"."thumb_key" is null or "media_items"."thumb_key" like 'schools/' || "media_items"."school_id" || '/media/' || "media_items"."id" || '/%')
      and ("media_items"."display_key" is null or "media_items"."display_key" like 'schools/' || "media_items"."school_id" || '/media/' || "media_items"."id" || '/%')),
	CONSTRAINT "media_items_content_type" CHECK (("media_items"."kind" = 'photo' and "media_items"."content_type" like 'image/%') or ("media_items"."kind" = 'video' and "media_items"."content_type" like 'video/%')),
	CONSTRAINT "media_items_size" CHECK ("media_items"."size_bytes" > 0 and "media_items"."size_bytes" <= case "media_items"."kind" when 'photo' then 104857600::bigint else 4294967296::bigint end),
	CONSTRAINT "media_items_taken_year" CHECK ("media_items"."taken_year" is null or "media_items"."taken_year" between 1850 and 2200),
	CONSTRAINT "media_items_caption_length" CHECK (length("media_items"."caption") <= 2000),
	CONSTRAINT "media_items_filename_length" CHECK (length("media_items"."original_filename") between 1 and 255)
);
--> statement-breakpoint
ALTER TABLE "media_eras" ADD CONSTRAINT "media_eras_media_fk" FOREIGN KEY ("school_id","media_id") REFERENCES "public"."media_items"("school_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_eras" ADD CONSTRAINT "media_eras_era_fk" FOREIGN KEY ("school_id","era_id") REFERENCES "public"."eras"("school_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_items" ADD CONSTRAINT "media_items_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_items" ADD CONSTRAINT "media_items_uploader_id_users_id_fk" FOREIGN KEY ("uploader_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_items" ADD CONSTRAINT "media_items_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_eras_era_id_idx" ON "media_eras" USING btree ("era_id");--> statement-breakpoint
CREATE INDEX "media_eras_school_id_idx" ON "media_eras" USING btree ("school_id");--> statement-breakpoint
CREATE UNIQUE INDEX "media_items_mux_asset_id_key" ON "media_items" USING btree ("mux_asset_id");--> statement-breakpoint
CREATE INDEX "media_items_gallery_idx" ON "media_items" USING btree ("school_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "media_items_school_year_idx" ON "media_items" USING btree ("school_id","taken_year");--> statement-breakpoint
CREATE INDEX "media_items_uploader_created_idx" ON "media_items" USING btree ("uploader_id","created_at");