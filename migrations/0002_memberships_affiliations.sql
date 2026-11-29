CREATE TYPE "public"."caddie_affiliation_status" AS ENUM('pending', 'approved', 'removed');--> statement-breakpoint
CREATE TYPE "public"."club_membership_role" AS ENUM('member', 'guest');--> statement-breakpoint
CREATE TYPE "public"."club_membership_status" AS ENUM('pending', 'active', 'revoked');--> statement-breakpoint
CREATE TABLE "caddie_affiliations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"caddie_id" uuid NOT NULL,
	"club_id" uuid NOT NULL,
	"level" text,
	"status" "caddie_affiliation_status" DEFAULT 'pending' NOT NULL,
	"suggested_rate_cents" integer NOT NULL,
	"loops_completed" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caddie_affiliations_caddie_club_unique" UNIQUE("caddie_id","club_id"),
	CONSTRAINT "caddie_affiliations_rate_nonnegative" CHECK ("caddie_affiliations"."suggested_rate_cents" >= 0),
	CONSTRAINT "caddie_affiliations_loops_nonnegative" CHECK ("caddie_affiliations"."loops_completed" >= 0)
);
--> statement-breakpoint
CREATE TABLE "club_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"golfer_id" uuid NOT NULL,
	"club_id" uuid NOT NULL,
	"role" "club_membership_role" DEFAULT 'member' NOT NULL,
	"member_number" text,
	"status" "club_membership_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "club_memberships_golfer_club_unique" UNIQUE("golfer_id","club_id")
);
--> statement-breakpoint
ALTER TABLE "caddie_affiliations" ADD CONSTRAINT "caddie_affiliations_caddie_id_caddies_id_fk" FOREIGN KEY ("caddie_id") REFERENCES "public"."caddies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caddie_affiliations" ADD CONSTRAINT "caddie_affiliations_club_id_clubs_id_fk" FOREIGN KEY ("club_id") REFERENCES "public"."clubs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_memberships" ADD CONSTRAINT "club_memberships_golfer_id_golfers_id_fk" FOREIGN KEY ("golfer_id") REFERENCES "public"."golfers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "club_memberships" ADD CONSTRAINT "club_memberships_club_id_clubs_id_fk" FOREIGN KEY ("club_id") REFERENCES "public"."clubs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "caddie_affiliations_club_id_idx" ON "caddie_affiliations" USING btree ("club_id");--> statement-breakpoint
CREATE INDEX "club_memberships_club_id_idx" ON "club_memberships" USING btree ("club_id");