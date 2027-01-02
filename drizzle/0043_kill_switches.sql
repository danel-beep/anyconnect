CREATE TABLE "kill_switches" (
	"key" text PRIMARY KEY NOT NULL,
	"connector_id" text,
	"action" text,
	"mode" text NOT NULL,
	"reason" text NOT NULL,
	"set_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone
);
