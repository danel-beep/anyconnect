CREATE TABLE "key_rotations" (
	"target" text PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"cursor" text,
	"rotated" integer DEFAULT 0 NOT NULL,
	"unreadable" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
