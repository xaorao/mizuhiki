ALTER TABLE "orders" ADD COLUMN "slot_taken" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "refunded" text DEFAULT '0' NOT NULL;