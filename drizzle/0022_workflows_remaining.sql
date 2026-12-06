CREATE TABLE `workflow_one_off_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workflow_id` text NOT NULL,
	`run_at` integer NOT NULL,
	`args` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`created_by` text DEFAULT 'user' NOT NULL,
	`fired_at` integer,
	`run_id` text,
	`cancelled_at` integer,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade
) STRICT;
--> statement-breakpoint
CREATE INDEX `workflow_one_off_runs_due` ON `workflow_one_off_runs` (`run_at`) WHERE "workflow_one_off_runs"."fired_at" is null and "workflow_one_off_runs"."cancelled_at" is null;--> statement-breakpoint
ALTER TABLE `skills` ADD `tool_budgets` text;--> statement-breakpoint
ALTER TABLE `screening_events` ADD `resolution` text;--> statement-breakpoint
ALTER TABLE `screening_events` ADD `resolved_at` integer;--> statement-breakpoint
ALTER TABLE `screening_events` ADD `resolution_note` text;--> statement-breakpoint
CREATE INDEX `screening_events_released` ON `screening_events` (`content_hash`) WHERE "screening_events"."resolution" = 'released';