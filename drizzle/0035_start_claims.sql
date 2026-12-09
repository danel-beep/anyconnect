CREATE TABLE "start_claims" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "started_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- Existing workspaces started when they were created.
UPDATE "workspaces" SET "started_at" = "created_at";--> statement-breakpoint
CREATE INDEX "workspaces_personal_started_idx" ON "workspaces" USING btree ("started_at") WHERE "workspaces"."kind" = 'personal';
