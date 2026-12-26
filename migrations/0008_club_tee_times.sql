ALTER TABLE "clubs" ADD COLUMN "first_tee_minutes" integer DEFAULT 480 NOT NULL;--> statement-breakpoint
ALTER TABLE "clubs" ADD COLUMN "last_tee_minutes" integer DEFAULT 960 NOT NULL;--> statement-breakpoint
ALTER TABLE "clubs" ADD COLUMN "tee_interval_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_first_tee_range" CHECK ("clubs"."first_tee_minutes" between 0 and 1439);--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_last_tee_range" CHECK ("clubs"."last_tee_minutes" between 0 and 1439);--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_last_tee_not_before_first" CHECK ("clubs"."last_tee_minutes" >= "clubs"."first_tee_minutes");--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_tee_interval_range" CHECK ("clubs"."tee_interval_minutes" between 1 and 60);