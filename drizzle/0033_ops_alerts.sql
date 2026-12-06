ALTER TABLE "error_groups" ADD COLUMN "alerted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_incidents" ADD COLUMN "alerted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_incidents" ADD COLUMN "recovery_alerted_at" timestamp with time zone;--> statement-breakpoint
-- What happened before alerts existed is not news: only what starts (or reopens) from now on is sent.
UPDATE "error_groups" SET "alerted_at" = now();--> statement-breakpoint
UPDATE "status_incidents" SET "alerted_at" = now(), "recovery_alerted_at" = now() WHERE "ended_at" IS NOT NULL;
