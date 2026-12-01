CREATE TABLE "reply_messages" (
	"hash" text PRIMARY KEY NOT NULL,
	"id_hash" text NOT NULL,
	"sig" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reply_status" (
	"id_hash" text PRIMARY KEY NOT NULL,
	"envelope" text NOT NULL,
	"owner" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"opened_at" timestamp with time zone,
	CONSTRAINT "reply_status_envelope_unique" UNIQUE("envelope")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "show_opened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reply_messages" ADD CONSTRAINT "reply_messages_id_hash_reply_status_id_hash_fk" FOREIGN KEY ("id_hash") REFERENCES "public"."reply_status"("id_hash") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reply_messages_status" ON "reply_messages" USING btree ("id_hash","created_at");--> statement-breakpoint
CREATE INDEX "reply_status_owner" ON "reply_status" USING btree ("owner");--> statement-breakpoint
CREATE INDEX "reply_status_expires" ON "reply_status" USING btree ("expires_at");