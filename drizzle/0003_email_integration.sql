CREATE TABLE "email_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"label" text NOT NULL,
	"provider" text,
	"last_attempt_at" timestamp with time zone NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_result" text,
	"last_error" text,
	"message_count" integer DEFAULT 0 NOT NULL,
	"coverage_from" timestamp with time zone,
	"coverage_to" timestamp with time zone,
	"backfill_complete" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_accounts_result_check" CHECK ("email_accounts"."last_result" is null or "email_accounts"."last_result" in ('ok','error'))
);
--> statement-breakpoint
CREATE TABLE "email_search_chunks" (
	"message_id" text NOT NULL,
	"config_id" text NOT NULL,
	"input_hash" text NOT NULL,
	"input" text NOT NULL,
	"excerpt" text NOT NULL,
	"vector" vector,
	"dim" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"owner" text,
	"lease_until" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"error" text,
	CONSTRAINT "email_search_chunks_message_id_config_id_input_hash_pk" PRIMARY KEY("message_id","config_id","input_hash")
);
--> statement-breakpoint
CREATE TABLE "email_spam_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"pattern" text NOT NULL,
	"reason" text,
	"source" text DEFAULT 'user' NOT NULL,
	"match_count" integer DEFAULT 0 NOT NULL,
	"last_matched_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_spam_rules_kind_check" CHECK ("email_spam_rules"."kind" in ('address','domain','subject')),
	CONSTRAINT "email_spam_rules_source_check" CHECK ("email_spam_rules"."source" in ('user','screening','agent','collector'))
);
--> statement-breakpoint
DROP INDEX "ingestion_queue_claim";--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "from_name" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "account" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "mailbox" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "is_bulk" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "flags" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "email_search_chunks" ADD CONSTRAINT "email_search_chunks_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_search_chunks_claim" ON "email_search_chunks" USING btree ("config_id","state","next_attempt","lease_until");--> statement-breakpoint
CREATE UNIQUE INDEX "email_spam_rules_kind_pattern" ON "email_spam_rules" USING btree ("kind","pattern");--> statement-breakpoint
CREATE INDEX "email_spam_rules_created" ON "email_spam_rules" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "email_messages_account" ON "email_messages" USING btree ("account");--> statement-breakpoint
CREATE INDEX "email_messages_from_addr" ON "email_messages" USING btree ("from_addr");--> statement-breakpoint
CREATE INDEX "email_messages_rfc_message_id" ON "email_messages" USING btree ("rfc_message_id");--> statement-breakpoint
CREATE INDEX "ingestion_queue_claim" ON "ingestion_queue" USING btree ("status","next_retry_at","lease_until","occurred_at","enqueued_at");