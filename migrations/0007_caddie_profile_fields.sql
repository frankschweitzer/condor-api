ALTER TABLE "caddies" ADD COLUMN "birth_date" date;--> statement-breakpoint
ALTER TABLE "caddies" ADD COLUMN "handicap" numeric(3, 1);--> statement-breakpoint
ALTER TABLE "caddies" ADD COLUMN "trained_at" text;--> statement-breakpoint
ALTER TABLE "caddies" ADD CONSTRAINT "caddies_birth_date_range" CHECK ("caddies"."birth_date" between date '1900-01-01' and current_date - interval '14 years');--> statement-breakpoint
ALTER TABLE "caddies" ADD CONSTRAINT "caddies_handicap_range" CHECK ("caddies"."handicap" between -10 and 54);--> statement-breakpoint
ALTER TABLE "caddies" ADD CONSTRAINT "caddies_trained_at_length" CHECK (char_length("caddies"."trained_at") between 1 and 120);