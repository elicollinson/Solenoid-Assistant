CREATE TABLE "finance_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"institution" text,
	"conn_id" text,
	"currency" text NOT NULL,
	"balance" double precision NOT NULL,
	"available_balance" double precision,
	"balance_date" timestamp with time zone,
	"synced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "finance_sync_state" (
	"id" text PRIMARY KEY NOT NULL,
	"last_attempt_at" timestamp with time zone NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_result" text,
	"last_error" text,
	"errors" jsonb,
	"api_message" text,
	"account_count" integer,
	"transaction_count" integer,
	CONSTRAINT "finance_sync_state_result_check" CHECK ("finance_sync_state"."last_result" in ('ok','error'))
);
--> statement-breakpoint
CREATE TABLE "finance_transactions" (
	"id" text NOT NULL,
	"account_id" text NOT NULL,
	"posted" timestamp with time zone,
	"transacted_at" timestamp with time zone,
	"amount" double precision NOT NULL,
	"currency" text NOT NULL,
	"description" text NOT NULL,
	"payee" text,
	"memo" text,
	"mcc" text,
	"pending" boolean DEFAULT false NOT NULL,
	"synced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transactions_account_id_finance_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "finance_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finance_accounts_institution" ON "finance_accounts" USING btree ("institution");--> statement-breakpoint
CREATE INDEX "finance_accounts_synced" ON "finance_accounts" USING btree ("synced_at");--> statement-breakpoint
CREATE UNIQUE INDEX "finance_transactions_simplefin" ON "finance_transactions" USING btree ("id","account_id");--> statement-breakpoint
CREATE INDEX "finance_transactions_account_posted" ON "finance_transactions" USING btree ("account_id","posted");--> statement-breakpoint
CREATE INDEX "finance_transactions_posted" ON "finance_transactions" USING btree ("posted");