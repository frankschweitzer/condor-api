CREATE TYPE "public"."caddie_status" AS ENUM('active', 'inactive', 'suspended');--> statement-breakpoint
CREATE TABLE "caddies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text,
	"photo_url" text,
	"bio" text,
	"years_experience" integer DEFAULT 0 NOT NULL,
	"rating_avg" numeric(3, 2) DEFAULT 0 NOT NULL,
	"rating_count" integer DEFAULT 0 NOT NULL,
	"status" "caddie_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caddies_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "caddies_years_experience_nonnegative" CHECK ("caddies"."years_experience" >= 0),
	CONSTRAINT "caddies_rating_avg_range" CHECK ("caddies"."rating_avg" between 0 and 5),
	CONSTRAINT "caddies_rating_count_nonnegative" CHECK ("caddies"."rating_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "clubs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"address" text NOT NULL,
	"zipcode" text NOT NULL,
	"timezone" text NOT NULL,
	"logo_url" text,
	"caddie_response_window_minutes" integer DEFAULT 120 NOT NULL,
	"default_round_minutes" integer DEFAULT 270 NOT NULL,
	"max_loops_per_caddie_per_day" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clubs_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "clubs_response_window_positive" CHECK ("clubs"."caddie_response_window_minutes" > 0),
	CONSTRAINT "clubs_default_round_positive" CHECK ("clubs"."default_round_minutes" > 0),
	CONSTRAINT "clubs_max_loops_positive" CHECK ("clubs"."max_loops_per_caddie_per_day" > 0)
);
--> statement-breakpoint
CREATE TABLE "golfer_favorite_caddies" (
	"golfer_id" uuid NOT NULL,
	"caddie_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "golfer_favorite_caddies_golfer_id_caddie_id_pk" PRIMARY KEY("golfer_id","caddie_id")
);
--> statement-breakpoint
CREATE TABLE "golfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"zipcode" text NOT NULL,
	"handicap" numeric(3, 1),
	"home_club_id" uuid,
	"photo_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "golfers_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "golfers_handicap_range" CHECK ("golfers"."handicap" between -10 and 54)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"firebase_uid" text NOT NULL,
	"email" text,
	"phone" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_firebase_uid_unique" UNIQUE("firebase_uid")
);
--> statement-breakpoint
ALTER TABLE "caddies" ADD CONSTRAINT "caddies_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "golfer_favorite_caddies" ADD CONSTRAINT "golfer_favorite_caddies_golfer_id_golfers_id_fk" FOREIGN KEY ("golfer_id") REFERENCES "public"."golfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "golfer_favorite_caddies" ADD CONSTRAINT "golfer_favorite_caddies_caddie_id_caddies_id_fk" FOREIGN KEY ("caddie_id") REFERENCES "public"."caddies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "golfers" ADD CONSTRAINT "golfers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "golfers" ADD CONSTRAINT "golfers_home_club_id_clubs_id_fk" FOREIGN KEY ("home_club_id") REFERENCES "public"."clubs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "golfer_favorite_caddies_caddie_id_idx" ON "golfer_favorite_caddies" USING btree ("caddie_id");--> statement-breakpoint
CREATE INDEX "golfers_home_club_id_idx" ON "golfers" USING btree ("home_club_id");