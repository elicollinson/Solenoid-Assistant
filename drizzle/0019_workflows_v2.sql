CREATE TABLE `agent_run_keys` (
	`workflow_id` text NOT NULL,
	`skill` text NOT NULL,
	`key` text NOT NULL,
	`outcome` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workflow_id`, `skill`, `key`),
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_run_keys_outcome_check" CHECK("agent_run_keys"."outcome" in ('done','failed','dead'))
) STRICT;
--> statement-breakpoint
CREATE TABLE `agent_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`role` text NOT NULL,
	`root_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`batch_id` text,
	`skill` text NOT NULL,
	`skill_revision` integer NOT NULL,
	`key` text NOT NULL,
	`params` text DEFAULT '{}' NOT NULL,
	`items` text DEFAULT '[]' NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`session_id` text,
	`resume` text,
	`output` text,
	`error` text,
	`pause` text,
	`private` integer DEFAULT false NOT NULL,
	`reported` integer DEFAULT false NOT NULL,
	`worker` text,
	`staged_state` text,
	`grants` text DEFAULT '{}' NOT NULL,
	`trace_id` text,
	`span_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	FOREIGN KEY (`root_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_runs_state_check" CHECK("agent_runs"."state" in ('queued','running','sleeping','paused','stopped','done','failed','cancelled','dead')),
	CONSTRAINT "agent_runs_role_check" CHECK("agent_runs"."role" in ('parent','child'))
) STRICT;
--> statement-breakpoint
CREATE INDEX `agent_runs_claim` ON `agent_runs` (`role`,`state`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_root` ON `agent_runs` (`root_id`,`role`,`state`);--> statement-breakpoint
CREATE INDEX `agent_runs_batch` ON `agent_runs` (`root_id`,`batch_id`);--> statement-breakpoint
CREATE TABLE `reference_lists` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text,
	`items` text NOT NULL,
	`count` integer NOT NULL,
	`private` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade
) STRICT;
--> statement-breakpoint
CREATE INDEX `reference_lists_root` ON `reference_lists` (`root_id`);--> statement-breakpoint
CREATE TABLE `scratch_content` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text,
	`text` text NOT NULL,
	`private` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade
) STRICT;
--> statement-breakpoint
CREATE INDEX `scratch_content_root` ON `scratch_content` (`root_id`);--> statement-breakpoint
-- `skills` already exists (0017). drizzle-kit has no snapshot of that migration
-- and wanted to create the table again; these are the columns it gained.
ALTER TABLE `skills` ADD `capabilities` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `skills` ADD `inputs` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `skills` ADD `output` text;--> statement-breakpoint
ALTER TABLE `skills` ADD `max_steps` integer DEFAULT 25 NOT NULL;--> statement-breakpoint
ALTER TABLE `skills` ADD `subagent_skills` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `skills` ADD `revision` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE TABLE `tool_idempotency` (
	`key` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`tool` text NOT NULL,
	`result` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade
) STRICT;
--> statement-breakpoint
CREATE INDEX `tool_idempotency_root` ON `tool_idempotency` (`root_id`);--> statement-breakpoint
CREATE TABLE `workflow_state` (
	`workflow_id` text PRIMARY KEY NOT NULL,
	`value` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade
) STRICT;
--> statement-breakpoint
ALTER TABLE `workflows` ADD `skill_id` text REFERENCES skills(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `workflows` ADD `params` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `workflows` ADD `approved_tree` text;--> statement-breakpoint
ALTER TABLE `workflows` ADD `approved_at` integer;--> statement-breakpoint
-- Web search has been a read since Tavily became a local tool group: nothing
-- asks for `tavily.write` any more, and a rule for it governs nothing.
DELETE FROM `workflow_permissions` WHERE `capability` = 'tavily.write';
