CREATE TABLE "reader_cards" (
	"address" text PRIMARY KEY NOT NULL,
	"card" jsonb NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
