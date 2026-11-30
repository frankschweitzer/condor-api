CREATE TYPE "public"."booking_status" AS ENUM('requested', 'confirmed', 'declined', 'cancelled', 'checked_in', 'completed', 'no_show');--> statement-breakpoint
CREATE TYPE "public"."review_author" AS ENUM('golfer', 'caddie');--> statement-breakpoint
CREATE TABLE "bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"club_id" uuid NOT NULL,
	"golfer_id" uuid NOT NULL,
	"caddie_id" uuid NOT NULL,
	"tee_time" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"players" integer DEFAULT 1 NOT NULL,
	"status" "booking_status" DEFAULT 'requested' NOT NULL,
	"suggested_rate_cents" integer,
	"notes" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bookings_ends_after_tee_time" CHECK ("bookings"."ends_at" > "bookings"."tee_time"),
	CONSTRAINT "bookings_players_range" CHECK ("bookings"."players" between 1 and 4),
	CONSTRAINT "bookings_rate_nonnegative" CHECK ("bookings"."suggested_rate_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"booking_id" uuid NOT NULL,
	"author" "review_author" NOT NULL,
	"rating" integer NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reviews_booking_author_unique" UNIQUE("booking_id","author"),
	CONSTRAINT "reviews_rating_range" CHECK ("reviews"."rating" between 1 and 5)
);
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_club_id_clubs_id_fk" FOREIGN KEY ("club_id") REFERENCES "public"."clubs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_golfer_id_golfers_id_fk" FOREIGN KEY ("golfer_id") REFERENCES "public"."golfers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_caddie_id_caddies_id_fk" FOREIGN KEY ("caddie_id") REFERENCES "public"."caddies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bookings_club_tee_time_idx" ON "bookings" USING btree ("club_id","tee_time");--> statement-breakpoint
CREATE INDEX "bookings_caddie_tee_time_idx" ON "bookings" USING btree ("caddie_id","tee_time");--> statement-breakpoint
CREATE INDEX "bookings_golfer_tee_time_idx" ON "bookings" USING btree ("golfer_id","tee_time");