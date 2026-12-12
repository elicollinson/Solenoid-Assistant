-- Extensions are created first so the generated tables can reference them.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS unaccent;
--> statement-breakpoint

CREATE TABLE "entities" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "entities_kind_check" CHECK ("entities"."kind" in ('workflow','workflow_run','run_step','activity_item','decision','reminder','calendar_item','okf_object','okf_field','recommendation','conversation','message','screenshot','web_document','participant','attachment'))
);
--> statement-breakpoint
CREATE TABLE "attributes" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"group_slot" text DEFAULT 'meta' NOT NULL,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"value" text NOT NULL,
	"value_kind" text DEFAULT 'text' NOT NULL,
	"ref_id" text,
	CONSTRAINT "attributes_group_check" CHECK ("attributes"."group_slot" in ('meta','effect','stats','counts')),
	CONSTRAINT "attributes_value_kind_check" CHECK ("attributes"."value_kind" in ('text','count','duration','money','timestamp','ref'))
);
--> statement-breakpoint
CREATE TABLE "evidence_links" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"source_id" text NOT NULL,
	"ordinal" integer DEFAULT 0 NOT NULL,
	"title" text,
	"why" text,
	"pin_kind" text DEFAULT 'whole' NOT NULL,
	"pin_start" integer,
	"pin_end" integer,
	"pin_quote" text,
	"pin_ref_id" text,
	"analysis_id" text,
	"relevance" double precision,
	"added_by" text DEFAULT 'agent' NOT NULL,
	"added_at" timestamp with time zone NOT NULL,
	CONSTRAINT "evidence_links_pin_kind_check" CHECK ("evidence_links"."pin_kind" in ('whole','range','region','field')),
	CONSTRAINT "evidence_links_added_by_check" CHECK ("evidence_links"."added_by" in ('agent','user'))
);
--> statement-breakpoint
CREATE TABLE "links" (
	"id" text PRIMARY KEY NOT NULL,
	"from_id" text NOT NULL,
	"to_id" text NOT NULL,
	"rel" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text DEFAULT 'agent' NOT NULL,
	CONSTRAINT "links_rel_check" CHECK ("links"."rel" in ('blocks','derived_from','references','supersedes','about','scoped_to','triggered_by','duplicate_of','answers')),
	CONSTRAINT "links_created_by_check" CHECK ("links"."created_by" in ('agent','user','system'))
);
--> statement-breakpoint
CREATE TABLE "narratives" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"slot" text NOT NULL,
	"surface" text DEFAULT 'any' NOT NULL,
	"ordinal" integer DEFAULT 0 NOT NULL,
	"text" text NOT NULL,
	"authored_by" text DEFAULT 'agent' NOT NULL,
	"model" text,
	"generated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "narratives_slot_check" CHECK ("narratives"."slot" in ('blurb','account','summary','restraint','lede','sheet','rule','conflict','why','outcome')),
	CONSTRAINT "narratives_surface_check" CHECK ("narratives"."surface" in ('any','desktop','phone')),
	CONSTRAINT "narratives_authored_by_check" CHECK ("narratives"."authored_by" in ('agent','user'))
);
--> statement-breakpoint
CREATE TABLE "safety_screenings" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"screened_at" timestamp with time zone NOT NULL,
	"screener" text NOT NULL,
	"model" text,
	"score" double precision,
	"threshold" double precision,
	"flagged" boolean DEFAULT false NOT NULL,
	"concern" text,
	"chunk_count" integer,
	"disposition" text NOT NULL,
	"overridden_by" text,
	"overridden_at" timestamp with time zone,
	CONSTRAINT "safety_screener_check" CHECK ("safety_screenings"."screener" in ('prompt_guard','llm_classifier','heuristic')),
	CONSTRAINT "safety_disposition_check" CHECK ("safety_screenings"."disposition" in ('clean','quarantined','rejected','overridden'))
);
--> statement-breakpoint
CREATE TABLE "subject_events" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"actor" text DEFAULT 'agent' NOT NULL,
	"event_kind" text DEFAULT 'note' NOT NULL,
	"text" text NOT NULL,
	"data" jsonb,
	"run_id" text,
	CONSTRAINT "subject_events_actor_check" CHECK ("subject_events"."actor" in ('agent','user','system'))
);
--> statement-breakpoint
CREATE TABLE "surface_notes" (
	"id" text PRIMARY KEY NOT NULL,
	"screen" text NOT NULL,
	"surface" text NOT NULL,
	"slot" text NOT NULL,
	"on_date" text,
	"text" text NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	"model" text,
	CONSTRAINT "surface_notes_screen_check" CHECK ("surface_notes"."screen" in ('home','chat','activity','workflows','calendar','reminders','knowledge','recommendations','settings')),
	CONSTRAINT "surface_notes_surface_check" CHECK ("surface_notes"."surface" in ('desktop','phone')),
	CONSTRAINT "surface_notes_slot_check" CHECK ("surface_notes"."slot" in ('line','restraint','gate_title','gate_body'))
);
--> statement-breakpoint
CREATE TABLE "actions" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"decision_id" text,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"stance" text DEFAULT 'neutral' NOT NULL,
	"effect_kind" text NOT NULL,
	"effect" jsonb DEFAULT '{}' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"destructive" boolean DEFAULT false NOT NULL,
	"requires_confirmation" boolean DEFAULT false NOT NULL,
	"idempotency_key" text,
	"authored_by" text DEFAULT 'agent' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"invoked_at" timestamp with time zone,
	"invoked_by" text,
	"invoke_state" text,
	"invoke_result" jsonb,
	"invoke_error" text,
	CONSTRAINT "actions_stance_check" CHECK ("actions"."stance" in ('affirm','neutral','quiet','danger','bare')),
	CONSTRAINT "actions_effect_kind_check" CHECK ("actions"."effect_kind" in ('tool_call','navigate','resolve','set_policy','run_workflow','snooze','custom'))
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text,
	"title" text NOT NULL,
	"body" text,
	"state" text DEFAULT 'open' NOT NULL,
	"blocking" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"due_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"chosen_action_id" text,
	"superseded_by_id" text,
	CONSTRAINT "decisions_state_check" CHECK ("decisions"."state" in ('open','resolved','dismissed','expired','superseded'))
);
--> statement-breakpoint
CREATE TABLE "participant_handles" (
	"id" text PRIMARY KEY NOT NULL,
	"participant_id" text NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp with time zone,
	CONSTRAINT "participant_handles_kind_check" CHECK ("participant_handles"."kind" in ('phone','email','imessage','handle','other'))
);
--> statement-breakpoint
CREATE TABLE "participants" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"display_name" text NOT NULL,
	"okf_uri" text,
	"org_label" text,
	"trust_state" text DEFAULT 'unknown' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "participants_kind_check" CHECK ("participants"."kind" in ('person','org','agent','system','self')),
	CONSTRAINT "participants_trust_check" CHECK ("participants"."trust_state" in ('trusted','known','unknown','blocked'))
);
--> statement-breakpoint
CREATE TABLE "attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text,
	"size_bytes" integer,
	"path" text,
	"sha256" text,
	"screenshot_id" text,
	"extracted_text" text
);
--> statement-breakpoint
CREATE TABLE "conversation_participants" (
	"conversation_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"role" text DEFAULT 'them' NOT NULL,
	CONSTRAINT "conversation_participants_conversation_id_participant_id_role_pk" PRIMARY KEY("conversation_id","participant_id","role"),
	CONSTRAINT "conversation_participants_role_check" CHECK ("conversation_participants"."role" in ('me','them','agent','cc','bcc','organizer'))
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"channel" text NOT NULL,
	"external_id" text,
	"title" text,
	"subject" text,
	"counterparty_label" text,
	"is_group" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone,
	"last_message_at" timestamp with time zone,
	"message_count" integer DEFAULT 0 NOT NULL,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"trust_state" text DEFAULT 'unknown' NOT NULL,
	"safety_state" text DEFAULT 'unscreened' NOT NULL,
	"model" text,
	"voice_invoked" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "conversations_channel_check" CHECK ("conversations"."channel" in ('imessage','sms','email','agent_chat','call','other')),
	CONSTRAINT "conversations_trust_check" CHECK ("conversations"."trust_state" in ('trusted','known','unknown','blocked')),
	CONSTRAINT "conversations_safety_check" CHECK ("conversations"."safety_state" in ('unscreened','clean','flagged','quarantined'))
);
--> statement-breakpoint
CREATE TABLE "email_messages" (
	"message_id" text PRIMARY KEY NOT NULL,
	"rfc_message_id" text,
	"in_reply_to" text,
	"references_hdr" text,
	"from_addr" text NOT NULL,
	"to_addrs" jsonb DEFAULT '[]' NOT NULL,
	"cc_addrs" jsonb DEFAULT '[]' NOT NULL,
	"bcc_addrs" jsonb DEFAULT '[]' NOT NULL,
	"subject" text,
	"snippet" text,
	"quoted_text" text,
	"provider" text,
	"provider_id" text,
	"labels" jsonb DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"external_id" text,
	"seq" integer NOT NULL,
	"sender_id" text,
	"direction" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"body_format" text DEFAULT 'text' NOT NULL,
	"service" text,
	"has_attachments" boolean DEFAULT false NOT NULL,
	"reply_to_id" text,
	"is_draft" boolean DEFAULT false NOT NULL,
	"drafted_by_run_id" text,
	"sent_by" text,
	"safety_state" text DEFAULT 'unscreened' NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "messages_direction_check" CHECK ("messages"."direction" in ('inbound','outbound','system')),
	CONSTRAINT "messages_body_format_check" CHECK ("messages"."body_format" in ('text','html','markdown')),
	CONSTRAINT "messages_safety_check" CHECK ("messages"."safety_state" in ('unscreened','clean','flagged','quarantined'))
);
--> statement-breakpoint
CREATE TABLE "agent_turns" (
	"message_id" text PRIMARY KEY NOT NULL,
	"decision_id" text,
	"run_id" text,
	"tool_summary" text,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "chat_checkpoints" (
	"session_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"device_id" text NOT NULL,
	"device_name" text NOT NULL,
	"committed" boolean DEFAULT false NOT NULL,
	"turn_start_seq" integer NOT NULL,
	"transcript" jsonb NOT NULL,
	"thread" jsonb NOT NULL,
	"pending" jsonb,
	"created_at" text NOT NULL,
	CONSTRAINT "chat_checkpoints_session_id_seq_pk" PRIMARY KEY("session_id","seq"),
	CONSTRAINT "chat_checkpoints_kind_check" CHECK ("chat_checkpoints"."kind" in ('turn_start','step_assistant','step_tools','interrupt','turn_end'))
);
--> statement-breakpoint
CREATE TABLE "chat_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"parent_id" text,
	"title" text NOT NULL,
	"status" text NOT NULL,
	"origin_device_id" text NOT NULL,
	"origin_device_name" text NOT NULL,
	"last_device_id" text NOT NULL,
	"last_device_name" text NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "chat_sessions_status_check" CHECK ("chat_sessions"."status" in ('idle','running','waiting_approval','failed','closed'))
);
--> statement-breakpoint
CREATE TABLE "screenshot_analyses" (
	"id" text PRIMARY KEY NOT NULL,
	"screenshot_id" text NOT NULL,
	"version" integer NOT NULL,
	"is_current" boolean DEFAULT true NOT NULL,
	"summary" text,
	"ocr_text" text,
	"app_guess" text,
	"doc_kind" text,
	"entities_json" jsonb DEFAULT '[]' NOT NULL,
	"model" text,
	"prompt_version" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "screenshot_regions" (
	"id" text PRIMARY KEY NOT NULL,
	"analysis_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"note" text NOT NULL,
	"bbox" jsonb
);
--> statement-breakpoint
CREATE TABLE "screenshots" (
	"id" text PRIMARY KEY NOT NULL,
	"photos_uuid" text,
	"path" text,
	"path_edited" text,
	"original_filename" text NOT NULL,
	"file_sha256" text,
	"captured_at" timestamp with time zone NOT NULL,
	"added_at" timestamp with time zone,
	"width" integer,
	"height" integer,
	"uti" text,
	"size_bytes" integer,
	"origin" text DEFAULT 'photos_library' NOT NULL,
	"capture_context" text,
	"captured_by" text DEFAULT 'user' NOT NULL,
	"captured_in_run_id" text,
	"is_missing" boolean DEFAULT false NOT NULL,
	"in_trash" boolean DEFAULT false NOT NULL,
	"apple_labels" jsonb DEFAULT '[]' NOT NULL,
	"persons" jsonb DEFAULT '[]' NOT NULL,
	"albums" jsonb DEFAULT '[]' NOT NULL,
	"safety_state" text DEFAULT 'unscreened' NOT NULL,
	"ingest_state" text DEFAULT 'pending' NOT NULL,
	"ingest_error" text,
	CONSTRAINT "screenshots_origin_check" CHECK ("screenshots"."origin" in ('photos_library','agent_capture','attachment','manual')),
	CONSTRAINT "screenshots_ingest_check" CHECK ("screenshots"."ingest_state" in ('pending','ingested','quarantined','rejected','failed','skipped')),
	CONSTRAINT "screenshots_safety_check" CHECK ("screenshots"."safety_state" in ('unscreened','clean','flagged','quarantined'))
);
--> statement-breakpoint
CREATE TABLE "web_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"canonical_url" text,
	"site_label" text,
	"headline" text,
	"byline" text,
	"retrieved_at" timestamp with time zone NOT NULL,
	"word_count" integer,
	"body_text" text DEFAULT '' NOT NULL,
	"raw_path" text,
	"http_status" integer,
	"content_sha256" text,
	"safety_state" text DEFAULT 'unscreened' NOT NULL,
	CONSTRAINT "web_documents_safety_check" CHECK ("web_documents"."safety_state" in ('unscreened','clean','flagged','quarantined'))
);
--> statement-breakpoint
CREATE TABLE "inference_holds" (
	"id" text PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "run_effects" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"text" text NOT NULL,
	"effect_kind" text DEFAULT 'note' NOT NULL,
	"target_id" text,
	"reversible" boolean DEFAULT false NOT NULL,
	"reverted_at" timestamp with time zone,
	CONSTRAINT "run_effects_kind_check" CHECK ("run_effects"."effect_kind" in ('created','updated','sent','filed','held','moved','skipped','note'))
);
--> statement-breakpoint
CREATE TABLE "run_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"frac_us" integer DEFAULT 0 NOT NULL,
	"seq" integer NOT NULL,
	"level" text NOT NULL,
	"text" text NOT NULL,
	"data" jsonb,
	"step_id" text,
	CONSTRAINT "run_logs_level_check" CHECK ("run_logs"."level" in ('debug','info','ok','warn','error'))
);
--> statement-breakpoint
CREATE TABLE "run_queue" (
	"run_id" text PRIMARY KEY NOT NULL,
	"args" jsonb DEFAULT '{}' NOT NULL,
	"guidance" text,
	"queued_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"parent_id" text,
	"ordinal" integer NOT NULL,
	"depth" integer DEFAULT 0 NOT NULL,
	"name" text NOT NULL,
	"detail" text,
	"note" text,
	"state" text DEFAULT 'ok' NOT NULL,
	"is_tool" boolean DEFAULT false NOT NULL,
	"tool_name" text,
	"tool_args" jsonb,
	"tool_result_ref" text,
	"tool_result" jsonb,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"duration_ms" integer,
	"span_id" text,
	"retry_of_id" text,
	CONSTRAINT "run_steps_state_check" CHECK ("run_steps"."state" in ('ok','running','failed','waiting','skipped'))
);
--> statement-breakpoint
CREATE TABLE "workflow_instructions" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text,
	"text" text NOT NULL,
	"okf_uri" text,
	"source_message_id" text,
	"authored_by" text DEFAULT 'user' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"retired_at" timestamp with time zone,
	"supersedes_id" text
);
--> statement-breakpoint
CREATE TABLE "workflow_one_off_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text NOT NULL,
	"run_at" timestamp with time zone NOT NULL,
	"args" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text DEFAULT 'user' NOT NULL,
	"fired_at" timestamp with time zone,
	"run_id" text,
	"cancelled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "workflow_permissions" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text,
	"capability" text NOT NULL,
	"mode" text NOT NULL,
	"limit_amount_cents" integer,
	"limit_json" jsonb DEFAULT '{}' NOT NULL,
	"okf_policy_uri" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text DEFAULT 'user' NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "workflow_permissions_mode_check" CHECK ("workflow_permissions"."mode" in ('allow','ask','deny'))
);
--> statement-breakpoint
CREATE TABLE "workflow_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text NOT NULL,
	"version_id" text,
	"ordinal" integer NOT NULL,
	"trigger" text NOT NULL,
	"triggered_by" text,
	"parent_run_id" text,
	"state" text NOT NULL,
	"step_index" integer,
	"step_total" integer,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"duration_ms" integer,
	"error" text,
	"halted_step_id" text,
	"trace_id" text,
	"span_id" text,
	"transcript_conversation_id" text,
	"tokens_in" integer,
	"tokens_out" integer,
	"model_route" text,
	CONSTRAINT "workflow_runs_state_check" CHECK ("workflow_runs"."state" in ('queued','running','attention','done','failed','cancelled')),
	CONSTRAINT "workflow_runs_trigger_check" CHECK ("workflow_runs"."trigger" in ('schedule','manual','event','retry'))
);
--> statement-breakpoint
CREATE TABLE "workflow_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text NOT NULL,
	"rrule" text NOT NULL,
	"tz" text DEFAULT 'America/New_York' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"jitter_secs" integer DEFAULT 0 NOT NULL,
	"args" jsonb DEFAULT '{}' NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"label" text
);
--> statement-breakpoint
CREATE TABLE "workflow_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text NOT NULL,
	"version" integer NOT NULL,
	"config" jsonb DEFAULT '{}' NOT NULL,
	"step_total" integer,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text DEFAULT 'user' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"trigger_kind" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" text,
	"pause_reason" text,
	"current_version_id" text,
	"last_run_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"skill_id" text,
	"params" jsonb DEFAULT '{}' NOT NULL,
	"approved_tree" jsonb,
	"approved_at" timestamp with time zone,
	CONSTRAINT "workflows_trigger_check" CHECK ("workflows"."trigger_kind" in ('schedule','on_demand','event'))
);
--> statement-breakpoint
CREATE TABLE "activity_items" (
	"id" text PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"state" text NOT NULL,
	"title" text NOT NULL,
	"badge" text,
	"prominence" text DEFAULT 'quiet' NOT NULL,
	"framed" boolean DEFAULT false NOT NULL,
	"source_id" text,
	"workflow_id" text,
	"run_id" text,
	"decision_id" text,
	"tool_summary" text,
	"progress_value" integer,
	"progress_total" integer,
	"read_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "activity_items_state_check" CHECK ("activity_items"."state" in ('attention','running','done','failed','idle')),
	CONSTRAINT "activity_items_prominence_check" CHECK ("activity_items"."prominence" in ('prominent','quiet'))
);
--> statement-breakpoint
CREATE TABLE "reminders" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"state" text DEFAULT 'idle' NOT NULL,
	"due_at" timestamp with time zone,
	"due_tz" text DEFAULT 'America/New_York' NOT NULL,
	"all_day" boolean DEFAULT false NOT NULL,
	"set_by" text DEFAULT 'agent' NOT NULL,
	"set_at" timestamp with time zone NOT NULL,
	"origin_kind" text DEFAULT 'manual' NOT NULL,
	"origin_id" text,
	"origin_label" text,
	"completed_at" timestamp with time zone,
	"completed_by" text,
	"completed_reason" text,
	"snoozed_until" timestamp with time zone,
	"decision_id" text,
	"instruction_id" text,
	"recurrence_rrule" text,
	CONSTRAINT "reminders_state_check" CHECK ("reminders"."state" in ('attention','running','done','idle','cancelled')),
	CONSTRAINT "reminders_origin_check" CHECK ("reminders"."origin_kind" in ('okf','conversation','message','workflow','screenshot','manual'))
);
--> statement-breakpoint
CREATE TABLE "calendar_attendees" (
	"calendar_item_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"response" text DEFAULT 'none' NOT NULL,
	"optional" boolean DEFAULT false NOT NULL,
	"is_external" boolean DEFAULT false NOT NULL,
	CONSTRAINT "calendar_attendees_calendar_item_id_participant_id_pk" PRIMARY KEY("calendar_item_id","participant_id"),
	CONSTRAINT "calendar_attendees_response_check" CHECK ("calendar_attendees"."response" in ('accepted','declined','tentative','none'))
);
--> statement-breakpoint
CREATE TABLE "calendar_holds" (
	"id" text PRIMARY KEY NOT NULL,
	"hold_group_id" text NOT NULL,
	"offered_by_id" text,
	"offered_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"clash_note" text
);
--> statement-breakpoint
CREATE TABLE "calendar_items" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"state" text,
	"title" text NOT NULL,
	"meta_label" text,
	"location" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"tz" text DEFAULT 'America/New_York' NOT NULL,
	"all_day" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'confirmed' NOT NULL,
	"source_id" text,
	"workflow_id" text,
	"provider" text DEFAULT 'local' NOT NULL,
	"external_id" text,
	"external_calendar_id" text,
	"etag" text,
	"synced_at" timestamp with time zone,
	"organizer_id" text,
	"set_by" text DEFAULT 'user' NOT NULL,
	"moved_from_at" timestamp with time zone,
	"moved_by" text,
	"moved_reason" text,
	"hold_group_id" text,
	"decision_id" text,
	"series_id" text,
	CONSTRAINT "calendar_items_kind_check" CHECK ("calendar_items"."kind" in ('event','run','reminder','hold')),
	CONSTRAINT "calendar_items_state_check" CHECK ("calendar_items"."state" is null or "calendar_items"."state" in ('attention','running','done','failed')),
	CONSTRAINT "calendar_items_status_check" CHECK ("calendar_items"."status" in ('confirmed','tentative','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "calendar_recurrences" (
	"item_id" text PRIMARY KEY NOT NULL,
	"rrule" text NOT NULL,
	"tz" text DEFAULT 'America/New_York' NOT NULL,
	"until_at" timestamp with time zone,
	"exdates" jsonb DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "okf_access_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"object_id" text,
	"okf_uri" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"mode" text NOT NULL,
	"actor" text DEFAULT 'agent' NOT NULL,
	"run_id" text,
	"step_id" text,
	CONSTRAINT "okf_access_mode_check" CHECK ("okf_access_log"."mode" in ('read','write','create','retire'))
);
--> statement-breakpoint
CREATE TABLE "okf_conflicts" (
	"id" text PRIMARY KEY NOT NULL,
	"object_id" text NOT NULL,
	"group_id" text NOT NULL,
	"label" text NOT NULL,
	"decision_id" text,
	"opened_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text
);
--> statement-breakpoint
CREATE TABLE "okf_fields" (
	"id" text PRIMARY KEY NOT NULL,
	"object_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"value" text NOT NULL,
	"asserted_at" timestamp with time zone,
	"source_label" text,
	"provenance" text DEFAULT 'agent_inferred' NOT NULL,
	"confirmed_at" timestamp with time zone,
	"conflict_group_id" text,
	"superseded_by_id" text,
	"retired_at" timestamp with time zone,
	"section" text,
	"body_start" integer,
	"body_end" integer,
	CONSTRAINT "okf_fields_provenance_check" CHECK ("okf_fields"."provenance" in ('user','agent_inferred','agent_confirmed','document','tool'))
);
--> statement-breakpoint
CREATE TABLE "okf_objects" (
	"id" text PRIMARY KEY NOT NULL,
	"uri" text NOT NULL,
	"path" text NOT NULL,
	"okf_type" text,
	"kind" text,
	"group_label" text,
	"title" text NOT NULL,
	"description" text,
	"tags" jsonb DEFAULT '[]' NOT NULL,
	"status" text,
	"rev" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'idle' NOT NULL,
	"frontmatter" jsonb DEFAULT '{}' NOT NULL,
	"body_text" text DEFAULT '' NOT NULL,
	"file_mtime" timestamp with time zone,
	"file_size" integer,
	"content_sha256" text,
	"generated_by" text,
	"generated_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"stale_after" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone NOT NULL,
	"index_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "okf_objects_state_check" CHECK ("okf_objects"."state" in ('attention','running','done','idle'))
);
--> statement-breakpoint
CREATE TABLE "okf_sync_state" (
	"path" text PRIMARY KEY NOT NULL,
	"content_sha256" text,
	"file_mtime" timestamp with time zone,
	"last_indexed_at" timestamp with time zone,
	"status" text DEFAULT 'ok' NOT NULL,
	"error" text,
	CONSTRAINT "okf_sync_status_check" CHECK ("okf_sync_state"."status" in ('ok','parse_error','missing','conflict'))
);
--> statement-breakpoint
CREATE TABLE "recommendations" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"confidence" text DEFAULT 'worth_a_look' NOT NULL,
	"formed_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" text,
	"basis_label" text,
	"basis_count" integer,
	"basis_run_count" integer,
	"scope_label" text,
	"scope_okf_uri" text,
	"scope_workflow_id" text,
	"decision_id" text,
	"re_raise_condition" text,
	"re_raise_after" timestamp with time zone,
	"applied_permission_id" text,
	"applied_instruction_id" text,
	CONSTRAINT "recommendations_status_check" CHECK ("recommendations"."status" in ('proposed','adopted','declined','withdrawn','superseded')),
	CONSTRAINT "recommendations_confidence_check" CHECK ("recommendations"."confidence" in ('strong','worth_a_look','weak'))
);
--> statement-breakpoint
CREATE TABLE "embeddings" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_id" text NOT NULL,
	"chunk_ordinal" integer DEFAULT 0 NOT NULL,
	"chunk_text" text,
	"text_sha256" text NOT NULL,
	"model" text NOT NULL,
	"dim" integer NOT NULL,
	"vector" vector,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search" (
	"title" text,
	"body" text,
	"subject_id" text,
	"kind" text,
	"occurred_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "connection_checks" (
	"id" text PRIMARY KEY NOT NULL,
	"setting_key" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text DEFAULT 'probe' NOT NULL,
	"ok" boolean DEFAULT false NOT NULL,
	"latency_ms" integer,
	"detail" text,
	CONSTRAINT "connection_checks_kind_check" CHECK ("connection_checks"."kind" in ('probe','read','write'))
);
--> statement-breakpoint
CREATE TABLE "model_routes" (
	"id" text PRIMARY KEY NOT NULL,
	"ordinal" integer NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"strategy" text,
	"note" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret_key" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "model_routes_provider_check" CHECK ("model_routes"."provider" in ('ollama','openai','openrouter')),
	CONSTRAINT "model_routes_strategy_check" CHECK ("model_routes"."strategy" is null or "model_routes"."strategy" in ('native','two-stage'))
);
--> statement-breakpoint
CREATE TABLE "route_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"route_id" text,
	"at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"reason" text,
	"duration_ms" integer,
	"run_id" text,
	"next_route_id" text,
	CONSTRAINT "route_attempts_outcome_check" CHECK ("route_attempts"."outcome" in ('ok','failed','skipped'))
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"key" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"storage" text DEFAULT 'env' NOT NULL,
	"ref" text,
	"held" boolean DEFAULT false NOT NULL,
	"hint" text,
	"need" text,
	"set_at" timestamp with time zone,
	"set_by" text,
	"last_used_at" timestamp with time zone,
	"last_used_ok" boolean,
	"retired_at" timestamp with time zone,
	CONSTRAINT "secrets_storage_check" CHECK ("secrets"."storage" in ('env','keychain','file')),
	CONSTRAINT "secrets_hint_length_check" CHECK ("secrets"."hint" is null or length("secrets"."hint") <= 4)
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb,
	"source" text DEFAULT 'default' NOT NULL,
	"hint" text,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text,
	CONSTRAINT "settings_source_check" CHECK ("settings"."source" in ('default','env','user'))
);
--> statement-breakpoint
CREATE TABLE "source_candidates" (
	"hash" text PRIMARY KEY NOT NULL,
	"extension" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"lease_until" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"classification" text
);
--> statement-breakpoint
CREATE TABLE "source_changes" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"payload" text,
	"occurred" timestamp with time zone NOT NULL,
	"revision" text NOT NULL,
	"deleted" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_photo_candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"payload" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_processed" (
	"id" text PRIMARY KEY NOT NULL,
	"payload" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_records" (
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"payload" text,
	"occurred" timestamp with time zone NOT NULL,
	"revision" text NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"seq" integer NOT NULL,
	CONSTRAINT "source_records_kind_id_pk" PRIMARY KEY("kind","id")
);
--> statement-breakpoint
CREATE TABLE "source_status" (
	"kind" text PRIMARY KEY NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"coverage_from" timestamp with time zone NOT NULL,
	"coverage_to" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "log_monitor_incidents" (
	"scope" text NOT NULL,
	"fingerprint" text NOT NULL,
	"status" text NOT NULL,
	"issue_number" integer,
	"issue_url" text,
	CONSTRAINT "log_monitor_incidents_scope_fingerprint_pk" PRIMARY KEY("scope","fingerprint")
);
--> statement-breakpoint
CREATE TABLE "log_monitor_scans" (
	"scope" text PRIMARY KEY NOT NULL,
	"completed_to" timestamp with time zone,
	"pending_from" timestamp with time zone,
	"pending_to" timestamp with time zone,
	"owner" text,
	"lease_until" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"pending_failure" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dream_checkpoints" (
	"root" text PRIMARY KEY NOT NULL,
	"cursor" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "okf_write_locks" (
	"resource" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"pid" integer NOT NULL,
	"acquired_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "okf_writes" (
	"id" text PRIMARY KEY NOT NULL,
	"tool" text NOT NULL,
	"actor" text NOT NULL,
	"execution" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"payload" text,
	"digest" text,
	"inverse_of" text,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"refresh_pending" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "okf_embedding_usage" (
	"day" text PRIMARY KEY NOT NULL,
	"reserved_tokens" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "okf_search_chunks" (
	"scope" text NOT NULL,
	"concept_id" text NOT NULL,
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
	CONSTRAINT "okf_search_chunks_scope_concept_id_config_id_input_hash_pk" PRIMARY KEY("scope","concept_id","config_id","input_hash")
);
--> statement-breakpoint
CREATE TABLE "okf_search_documents" (
	"scope" text NOT NULL,
	"concept_id" text NOT NULL,
	"source_hash" text NOT NULL,
	"approved_config" text,
	"title" text NOT NULL,
	"header" text NOT NULL,
	"body" text NOT NULL,
	"frontmatter" text NOT NULL,
	CONSTRAINT "okf_search_documents_scope_concept_id_pk" PRIMARY KEY("scope","concept_id")
);
--> statement-breakpoint
CREATE TABLE "okf_search_scopes" (
	"scope" text PRIMARY KEY NOT NULL,
	"initialized_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection_imports" (
	"page_id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"page_url" text NOT NULL,
	"payload" jsonb NOT NULL,
	"imported_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection_items" (
	"id" text PRIMARY KEY NOT NULL,
	"collection" text NOT NULL,
	"identity" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"description" text NOT NULL,
	"url" text NOT NULL,
	"cover_image_url" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "collection_items_collection_check" CHECK ("collection_items"."collection" in ('book','movie','tv','game','music')),
	CONSTRAINT "collection_items_archived_check" CHECK ("collection_items"."archived" in ('0','1'))
);
--> statement-breakpoint
CREATE TABLE "collection_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"screenshot_uuid" text NOT NULL,
	"filename" text NOT NULL,
	"captured_at" text NOT NULL,
	"path" text NOT NULL,
	"asset_hash" text,
	"classification" jsonb NOT NULL,
	"content_card" jsonb NOT NULL,
	"saved_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"reminder_id" text,
	"scheduled_for" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"payload_hash" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"provider_request_id" text,
	"error_code" text,
	CONSTRAINT "push_state_check" CHECK ("push_deliveries"."state" in ('pending','submitting','accepted','rejected','unknown','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "push_provider_state" (
	"provider" text PRIMARY KEY NOT NULL,
	"blocked_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "skills" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"instructions" text NOT NULL,
	"tool_groups" jsonb NOT NULL,
	"slash_command" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"source" text DEFAULT 'user' NOT NULL,
	"capabilities" jsonb DEFAULT '[]' NOT NULL,
	"inputs" jsonb DEFAULT '[]' NOT NULL,
	"output" jsonb,
	"max_steps" integer DEFAULT 25 NOT NULL,
	"on_flagged_output" text DEFAULT 'withhold' NOT NULL,
	"tool_budgets" jsonb,
	"subagent_skills" jsonb DEFAULT '[]' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "skills_slug_unique" UNIQUE("slug"),
	CONSTRAINT "skills_source_check" CHECK ("skills"."source" in ('builtin','user'))
);
--> statement-breakpoint
CREATE TABLE "agent_run_keys" (
	"workflow_id" text NOT NULL,
	"skill" text NOT NULL,
	"key" text NOT NULL,
	"outcome" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_run_keys_workflow_id_skill_key_pk" PRIMARY KEY("workflow_id","skill","key"),
	CONSTRAINT "agent_run_keys_outcome_check" CHECK ("agent_run_keys"."outcome" in ('done','failed','dead'))
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"root_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"batch_id" text,
	"skill" text NOT NULL,
	"skill_revision" integer NOT NULL,
	"key" text NOT NULL,
	"params" jsonb DEFAULT '{}' NOT NULL,
	"items" jsonb DEFAULT '[]' NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"session_id" text,
	"resume" jsonb,
	"output" jsonb,
	"error" text,
	"pause" jsonb,
	"private" boolean DEFAULT false NOT NULL,
	"reported" boolean DEFAULT false NOT NULL,
	"worker" text,
	"staged_state" jsonb,
	"grants" jsonb DEFAULT '{}' NOT NULL,
	"trace_id" text,
	"span_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "agent_runs_state_check" CHECK ("agent_runs"."state" in ('queued','running','sleeping','paused','stopped','done','failed','cancelled','dead')),
	CONSTRAINT "agent_runs_role_check" CHECK ("agent_runs"."role" in ('parent','child'))
);
--> statement-breakpoint
CREATE TABLE "reference_lists" (
	"id" text PRIMARY KEY NOT NULL,
	"root_id" text,
	"items" jsonb NOT NULL,
	"count" integer NOT NULL,
	"private" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scratch_content" (
	"id" text PRIMARY KEY NOT NULL,
	"root_id" text,
	"text" text NOT NULL,
	"private" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tool_idempotency" (
	"key" text PRIMARY KEY NOT NULL,
	"root_id" text NOT NULL,
	"tool" text NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_state" (
	"workflow_id" text PRIMARY KEY NOT NULL,
	"value" jsonb,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "screening_events" (
	"id" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"boundary" text,
	"origin" text,
	"label" text,
	"score" double precision,
	"filters" jsonb,
	"provider" text,
	"error" text,
	"content" text NOT NULL,
	"content_chars" integer NOT NULL,
	"content_hash" text NOT NULL,
	"tool" text,
	"tool_args" jsonb,
	"service" text,
	"component" text,
	"run_id" text,
	"workflow" text,
	"session_id" text,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	CONSTRAINT "screening_events_outcome" CHECK ("screening_events"."outcome" in ('quarantined','blocked','observed','error')),
	CONSTRAINT "screening_events_score" CHECK ("screening_events"."score" is null or ("screening_events"."score" >= 0 and "screening_events"."score" <= 1))
);
--> statement-breakpoint
ALTER TABLE "attributes" ADD CONSTRAINT "attributes_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attributes" ADD CONSTRAINT "attributes_ref_id_entities_id_fk" FOREIGN KEY ("ref_id") REFERENCES "entities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_source_id_entities_id_fk" FOREIGN KEY ("source_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "links" ADD CONSTRAINT "links_from_id_entities_id_fk" FOREIGN KEY ("from_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "links" ADD CONSTRAINT "links_to_id_entities_id_fk" FOREIGN KEY ("to_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "narratives" ADD CONSTRAINT "narratives_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_screenings" ADD CONSTRAINT "safety_screenings_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subject_events" ADD CONSTRAINT "subject_events_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_superseded_by_id_decisions_id_fk" FOREIGN KEY ("superseded_by_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "participant_handles" ADD CONSTRAINT "participant_handles_participant_id_participants_id_fk" FOREIGN KEY ("participant_id") REFERENCES "participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "participants" ADD CONSTRAINT "participants_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_participants" ADD CONSTRAINT "conversation_participants_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_participants" ADD CONSTRAINT "conversation_participants_participant_id_participants_id_fk" FOREIGN KEY ("participant_id") REFERENCES "participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_participants_id_fk" FOREIGN KEY ("sender_id") REFERENCES "participants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_reply_to_id_messages_id_fk" FOREIGN KEY ("reply_to_id") REFERENCES "messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_checkpoints" ADD CONSTRAINT "chat_checkpoints_session_id_chat_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "chat_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screenshot_analyses" ADD CONSTRAINT "screenshot_analyses_screenshot_id_screenshots_id_fk" FOREIGN KEY ("screenshot_id") REFERENCES "screenshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screenshot_regions" ADD CONSTRAINT "screenshot_regions_analysis_id_screenshot_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "screenshot_analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screenshots" ADD CONSTRAINT "screenshots_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_documents" ADD CONSTRAINT "web_documents_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_effects" ADD CONSTRAINT "run_effects_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_effects" ADD CONSTRAINT "run_effects_target_id_entities_id_fk" FOREIGN KEY ("target_id") REFERENCES "entities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_logs" ADD CONSTRAINT "run_logs_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_logs" ADD CONSTRAINT "run_logs_step_id_run_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "run_steps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_queue" ADD CONSTRAINT "run_queue_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_parent_id_run_steps_id_fk" FOREIGN KEY ("parent_id") REFERENCES "run_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_retry_of_id_run_steps_id_fk" FOREIGN KEY ("retry_of_id") REFERENCES "run_steps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_instructions" ADD CONSTRAINT "workflow_instructions_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_instructions" ADD CONSTRAINT "workflow_instructions_supersedes_id_workflow_instructions_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "workflow_instructions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_one_off_runs" ADD CONSTRAINT "workflow_one_off_runs_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_permissions" ADD CONSTRAINT "workflow_permissions_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_version_id_workflow_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "workflow_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_parent_run_id_workflow_runs_id_fk" FOREIGN KEY ("parent_run_id") REFERENCES "workflow_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_transcript_conversation_id_conversations_id_fk" FOREIGN KEY ("transcript_conversation_id") REFERENCES "conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_schedules" ADD CONSTRAINT "workflow_schedules_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "skills"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_source_id_entities_id_fk" FOREIGN KEY ("source_id") REFERENCES "entities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_origin_id_entities_id_fk" FOREIGN KEY ("origin_id") REFERENCES "entities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_instruction_id_workflow_instructions_id_fk" FOREIGN KEY ("instruction_id") REFERENCES "workflow_instructions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_attendees" ADD CONSTRAINT "calendar_attendees_calendar_item_id_calendar_items_id_fk" FOREIGN KEY ("calendar_item_id") REFERENCES "calendar_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_attendees" ADD CONSTRAINT "calendar_attendees_participant_id_participants_id_fk" FOREIGN KEY ("participant_id") REFERENCES "participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_holds" ADD CONSTRAINT "calendar_holds_id_calendar_items_id_fk" FOREIGN KEY ("id") REFERENCES "calendar_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_holds" ADD CONSTRAINT "calendar_holds_offered_by_id_participants_id_fk" FOREIGN KEY ("offered_by_id") REFERENCES "participants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_source_id_entities_id_fk" FOREIGN KEY ("source_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_organizer_id_participants_id_fk" FOREIGN KEY ("organizer_id") REFERENCES "participants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_series_id_calendar_items_id_fk" FOREIGN KEY ("series_id") REFERENCES "calendar_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_recurrences" ADD CONSTRAINT "calendar_recurrences_item_id_calendar_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "calendar_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "okf_conflicts" ADD CONSTRAINT "okf_conflicts_object_id_okf_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "okf_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "okf_conflicts" ADD CONSTRAINT "okf_conflicts_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "okf_fields" ADD CONSTRAINT "okf_fields_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "okf_fields" ADD CONSTRAINT "okf_fields_object_id_okf_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "okf_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "okf_fields" ADD CONSTRAINT "okf_fields_superseded_by_id_okf_fields_id_fk" FOREIGN KEY ("superseded_by_id") REFERENCES "okf_fields"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "okf_objects" ADD CONSTRAINT "okf_objects_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_id_entities_id_fk" FOREIGN KEY ("id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_scope_workflow_id_workflows_id_fk" FOREIGN KEY ("scope_workflow_id") REFERENCES "workflows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_applied_permission_id_workflow_permissions_id_fk" FOREIGN KEY ("applied_permission_id") REFERENCES "workflow_permissions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_applied_instruction_id_workflow_instructions_id_fk" FOREIGN KEY ("applied_instruction_id") REFERENCES "workflow_instructions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "embeddings" ADD CONSTRAINT "embeddings_subject_id_entities_id_fk" FOREIGN KEY ("subject_id") REFERENCES "entities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_checks" ADD CONSTRAINT "connection_checks_setting_key_settings_key_fk" FOREIGN KEY ("setting_key") REFERENCES "settings"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_routes" ADD CONSTRAINT "model_routes_secret_key_secrets_key_fk" FOREIGN KEY ("secret_key") REFERENCES "secrets"("key") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_attempts" ADD CONSTRAINT "route_attempts_route_id_model_routes_id_fk" FOREIGN KEY ("route_id") REFERENCES "model_routes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_attempts" ADD CONSTRAINT "route_attempts_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_attempts" ADD CONSTRAINT "route_attempts_next_route_id_model_routes_id_fk" FOREIGN KEY ("next_route_id") REFERENCES "model_routes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_imports" ADD CONSTRAINT "collection_imports_item_id_collection_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "collection_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_sources" ADD CONSTRAINT "collection_sources_item_id_collection_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "collection_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_deliveries" ADD CONSTRAINT "push_deliveries_reminder_id_reminders_id_fk" FOREIGN KEY ("reminder_id") REFERENCES "reminders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_run_keys" ADD CONSTRAINT "agent_run_keys_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_root_id_workflow_runs_id_fk" FOREIGN KEY ("root_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reference_lists" ADD CONSTRAINT "reference_lists_root_id_workflow_runs_id_fk" FOREIGN KEY ("root_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_content" ADD CONSTRAINT "scratch_content_root_id_workflow_runs_id_fk" FOREIGN KEY ("root_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_idempotency" ADD CONSTRAINT "tool_idempotency_root_id_workflow_runs_id_fk" FOREIGN KEY ("root_id") REFERENCES "workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_state" ADD CONSTRAINT "workflow_state_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entities_kind_created" ON "entities" USING btree ("kind","created_at") WHERE "entities"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "attributes_ordinal_unique" ON "attributes" USING btree ("subject_id","group_slot","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_links_unique" ON "evidence_links" USING btree ("subject_id","source_id","pin_start","pin_end","pin_ref_id");--> statement-breakpoint
CREATE INDEX "evidence_by_subject" ON "evidence_links" USING btree ("subject_id","ordinal");--> statement-breakpoint
CREATE INDEX "evidence_by_source" ON "evidence_links" USING btree ("source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "links_edge_unique" ON "links" USING btree ("from_id","to_id","rel");--> statement-breakpoint
CREATE INDEX "links_to" ON "links" USING btree ("to_id","rel");--> statement-breakpoint
CREATE UNIQUE INDEX "narratives_slot_unique" ON "narratives" USING btree ("subject_id","slot","surface","ordinal");--> statement-breakpoint
CREATE INDEX "safety_by_subject" ON "safety_screenings" USING btree ("subject_id","screened_at");--> statement-breakpoint
CREATE INDEX "subject_events_subject_at" ON "subject_events" USING btree ("subject_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "surface_notes_dated" ON "surface_notes" USING btree ("screen","surface","slot","on_date") WHERE "surface_notes"."on_date" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "surface_notes_standing" ON "surface_notes" USING btree ("screen","surface","slot") WHERE "surface_notes"."on_date" is null;--> statement-breakpoint
CREATE INDEX "surface_notes_by_date" ON "surface_notes" USING btree ("on_date","screen");--> statement-breakpoint
CREATE UNIQUE INDEX "actions_subject_ordinal" ON "actions" USING btree ("subject_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "actions_idempotency" ON "actions" USING btree ("idempotency_key") WHERE "actions"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "actions_decision" ON "actions" USING btree ("decision_id","ordinal");--> statement-breakpoint
CREATE INDEX "decisions_open" ON "decisions" USING btree ("blocking","opened_at") WHERE "decisions"."state" = 'open';--> statement-breakpoint
CREATE INDEX "decisions_subject" ON "decisions" USING btree ("subject_id");--> statement-breakpoint
CREATE INDEX "decisions_chosen" ON "decisions" USING btree ("chosen_action_id");--> statement-breakpoint
CREATE UNIQUE INDEX "participant_handles_value" ON "participant_handles" USING btree ("kind","value");--> statement-breakpoint
CREATE INDEX "participants_okf" ON "participants" USING btree ("okf_uri") WHERE "participants"."okf_uri" is not null;--> statement-breakpoint
CREATE INDEX "attachments_message" ON "attachments" USING btree ("message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_external" ON "conversations" USING btree ("channel","external_id");--> statement-breakpoint
CREATE INDEX "conversations_recent" ON "conversations" USING btree ("last_message_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_external" ON "messages" USING btree ("conversation_id","external_id");--> statement-breakpoint
CREATE INDEX "messages_conversation_seq" ON "messages" USING btree ("conversation_id","seq");--> statement-breakpoint
CREATE INDEX "messages_sent_at" ON "messages" USING btree ("sent_at");--> statement-breakpoint
CREATE INDEX "messages_draft" ON "messages" USING btree ("conversation_id") WHERE "messages"."is_draft" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_turns_decision" ON "agent_turns" USING btree ("decision_id") WHERE "agent_turns"."decision_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_turns_run" ON "agent_turns" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "chat_checkpoints_device" ON "chat_checkpoints" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "chat_sessions_parent_updated" ON "chat_sessions" USING btree ("parent_id","updated_at");--> statement-breakpoint
CREATE INDEX "chat_sessions_origin_device" ON "chat_sessions" USING btree ("origin_device_id");--> statement-breakpoint
CREATE INDEX "chat_sessions_last_device" ON "chat_sessions" USING btree ("last_device_id");--> statement-breakpoint
CREATE INDEX "chat_sessions_status" ON "chat_sessions" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "screenshot_analyses_version" ON "screenshot_analyses" USING btree ("screenshot_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "screenshot_analyses_current" ON "screenshot_analyses" USING btree ("screenshot_id") WHERE "screenshot_analyses"."is_current" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "screenshot_regions_ordinal" ON "screenshot_regions" USING btree ("analysis_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "screenshots_photos_uuid" ON "screenshots" USING btree ("photos_uuid");--> statement-breakpoint
CREATE INDEX "screenshots_captured" ON "screenshots" USING btree ("captured_at");--> statement-breakpoint
CREATE INDEX "screenshots_pending" ON "screenshots" USING btree ("captured_at") WHERE "screenshots"."ingest_state" = 'pending';--> statement-breakpoint
CREATE INDEX "web_documents_url" ON "web_documents" USING btree ("url","retrieved_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inference_holds_live" ON "inference_holds" USING btree ("holder") WHERE "inference_holds"."released_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "run_effects_ordinal" ON "run_effects" USING btree ("run_id","ordinal");--> statement-breakpoint
CREATE INDEX "run_logs_run" ON "run_logs" USING btree ("run_id","seq");--> statement-breakpoint
CREATE INDEX "run_logs_level" ON "run_logs" USING btree ("run_id","level");--> statement-breakpoint
CREATE INDEX "run_queue_order" ON "run_queue" USING btree ("queued_at","run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "run_steps_ordinal" ON "run_steps" USING btree ("run_id","parent_id","ordinal");--> statement-breakpoint
CREATE INDEX "run_steps_tree" ON "run_steps" USING btree ("run_id","parent_id","ordinal");--> statement-breakpoint
CREATE INDEX "run_steps_tools" ON "run_steps" USING btree ("run_id") WHERE "run_steps"."is_tool" = true;--> statement-breakpoint
CREATE INDEX "workflow_instructions_active" ON "workflow_instructions" USING btree ("workflow_id") WHERE "workflow_instructions"."retired_at" is null;--> statement-breakpoint
CREATE INDEX "workflow_one_off_runs_due" ON "workflow_one_off_runs" USING btree ("run_at") WHERE "workflow_one_off_runs"."fired_at" is null and "workflow_one_off_runs"."cancelled_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_permissions_active" ON "workflow_permissions" USING btree ("workflow_id","capability") WHERE "workflow_permissions"."retired_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_runs_ordinal" ON "workflow_runs" USING btree ("workflow_id","ordinal");--> statement-breakpoint
CREATE INDEX "runs_by_workflow" ON "workflow_runs" USING btree ("workflow_id","started_at");--> statement-breakpoint
CREATE INDEX "runs_active" ON "workflow_runs" USING btree ("started_at") WHERE "workflow_runs"."state" in ('queued','running','attention');--> statement-breakpoint
CREATE INDEX "runs_trace" ON "workflow_runs" USING btree ("trace_id") WHERE "workflow_runs"."trace_id" is not null;--> statement-breakpoint
CREATE INDEX "workflow_schedules_due" ON "workflow_schedules" USING btree ("next_run_at") WHERE "workflow_schedules"."enabled" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_versions_number" ON "workflow_versions" USING btree ("workflow_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_slug" ON "workflows" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "activity_feed" ON "activity_items" USING btree ("occurred_at") WHERE "activity_items"."dismissed_at" is null;--> statement-breakpoint
CREATE INDEX "activity_by_state" ON "activity_items" USING btree ("state","occurred_at");--> statement-breakpoint
CREATE INDEX "reminders_due" ON "reminders" USING btree ("due_at") WHERE "reminders"."completed_at" is null and "reminders"."state" <> 'cancelled';--> statement-breakpoint
CREATE INDEX "reminders_open" ON "reminders" USING btree ("state","due_at") WHERE "reminders"."completed_at" is null;--> statement-breakpoint
CREATE INDEX "calendar_holds_by_group" ON "calendar_holds" USING btree ("hold_group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_items_external" ON "calendar_items" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "calendar_window" ON "calendar_items" USING btree ("starts_at","ends_at") WHERE "calendar_items"."status" <> 'cancelled';--> statement-breakpoint
CREATE INDEX "calendar_holds_group" ON "calendar_items" USING btree ("hold_group_id") WHERE "calendar_items"."hold_group_id" is not null;--> statement-breakpoint
CREATE INDEX "okf_access_by_uri" ON "okf_access_log" USING btree ("okf_uri","at");--> statement-breakpoint
CREATE UNIQUE INDEX "okf_conflicts_group" ON "okf_conflicts" USING btree ("object_id","group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "okf_fields_ordinal" ON "okf_fields" USING btree ("object_id","ordinal");--> statement-breakpoint
CREATE INDEX "okf_fields_conflict" ON "okf_fields" USING btree ("conflict_group_id") WHERE "okf_fields"."conflict_group_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "okf_objects_uri" ON "okf_objects" USING btree ("uri");--> statement-breakpoint
CREATE UNIQUE INDEX "okf_objects_path" ON "okf_objects" USING btree ("path");--> statement-breakpoint
CREATE INDEX "okf_by_kind" ON "okf_objects" USING btree ("kind","updated_at");--> statement-breakpoint
CREATE INDEX "okf_stale" ON "okf_objects" USING btree ("stale_after") WHERE "okf_objects"."stale_after" is not null;--> statement-breakpoint
CREATE INDEX "recommendations_status" ON "recommendations" USING btree ("status","formed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "embeddings_chunk" ON "embeddings" USING btree ("subject_id","chunk_ordinal","model");--> statement-breakpoint
CREATE INDEX "connection_checks_recent" ON "connection_checks" USING btree ("setting_key","at");--> statement-breakpoint
CREATE UNIQUE INDEX "model_routes_ordinal" ON "model_routes" USING btree ("ordinal");--> statement-breakpoint
CREATE INDEX "route_attempts_recent" ON "route_attempts" USING btree ("at");--> statement-breakpoint
CREATE INDEX "route_attempts_by_route" ON "route_attempts" USING btree ("route_id","at");--> statement-breakpoint
CREATE INDEX "settings_user_saved" ON "settings" USING btree ("updated_at") WHERE "settings"."source" = 'user';--> statement-breakpoint
CREATE INDEX "source_records_seq" ON "source_records" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "okf_writes_expiry" ON "okf_writes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "collection_imports_item" ON "collection_imports" USING btree ("item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "collection_items_identity" ON "collection_items" USING btree ("collection","identity");--> statement-breakpoint
CREATE INDEX "collection_items_created" ON "collection_items" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "collection_sources_screenshot" ON "collection_sources" USING btree ("screenshot_uuid");--> statement-breakpoint
CREATE INDEX "collection_sources_item" ON "collection_sources" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "push_pending" ON "push_deliveries" USING btree ("state","next_attempt_at","scheduled_for");--> statement-breakpoint
CREATE INDEX "push_reminder" ON "push_deliveries" USING btree ("reminder_id");--> statement-breakpoint
CREATE INDEX "skills_enabled_slug" ON "skills" USING btree ("enabled","slug");--> statement-breakpoint
CREATE INDEX "agent_runs_claim" ON "agent_runs" USING btree ("role","state","created_at");--> statement-breakpoint
CREATE INDEX "agent_runs_root" ON "agent_runs" USING btree ("root_id","role","state");--> statement-breakpoint
CREATE INDEX "agent_runs_batch" ON "agent_runs" USING btree ("root_id","batch_id");--> statement-breakpoint
CREATE INDEX "reference_lists_root" ON "reference_lists" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "scratch_content_root" ON "scratch_content" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "tool_idempotency_root" ON "tool_idempotency" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "screening_events_released" ON "screening_events" USING btree ("content_hash") WHERE "screening_events"."resolution" = 'released';--> statement-breakpoint
CREATE INDEX "screening_events_at" ON "screening_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "screening_events_run" ON "screening_events" USING btree ("run_id");--> statement-breakpoint
-- Hand-written additions to the baseline: extensions, the search trigger and
-- GIN index, the views, and partial HNSW indexes. drizzle-kit cannot express
-- any of these, so they live in this migration.
-- ── Full-text search ────────────────────────────────────────────────────────
-- The `search` table was created by drizzle-kit with the five app-facing
-- columns only. The tsvector column is maintained by a trigger (to_tsvector
-- is STABLE, not IMMUTABLE, so it cannot be a generated column).
ALTER TABLE "search" ADD COLUMN "search_vector" tsvector;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "search_vector_trigger_fn"() RETURNS trigger AS $$
BEGIN
  NEW.search_vector := to_tsvector('english', coalesce(NEW.title, '') || ' ' || coalesce(NEW.body, ''));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "search_vector_trigger"
  BEFORE INSERT OR UPDATE OF title, body ON "search"
  FOR EACH ROW EXECUTE FUNCTION "search_vector_trigger_fn"();
--> statement-breakpoint
CREATE INDEX "search_vector_idx" ON "search" USING GIN ("search_vector");
--> statement-breakpoint

-- ── Views ───────────────────────────────────────────────────────────────────
-- Open decisions, blocking first, then by whichever deadline exists.
-- Backs the NEEDS YOU chip, the desktop aside, the header sentence and the
-- phone's rule that at most two entries are prominent. Ordering is applied
-- at the query site (views cannot carry ORDER BY).
CREATE VIEW "v_needs_you" AS
SELECT
	d.id                AS decision_id,
	d.title             AS title,
	d.body              AS body,
	d.blocking          AS blocking,
	d.opened_at         AS opened_at,
	d.due_at            AS due_at,
	d.subject_id        AS subject_id,
	e.kind              AS subject_kind
FROM decisions d
LEFT JOIN entities e ON e.id = d.subject_id AND e.deleted_at IS NULL
WHERE d.state = 'open';
--> statement-breakpoint

-- The stats block on a workflow: Runs / Clean runs / Median / Last.
--
-- Median comes from a window function. On an even count this takes the lower
-- of the two middle values, which is what a human reading "18m 40s" expects.
CREATE VIEW "v_workflow_stats" AS
WITH ranked AS (
	SELECT
		workflow_id,
		duration_ms,
		ROW_NUMBER() OVER (PARTITION BY workflow_id ORDER BY duration_ms) AS rn,
		COUNT(*)     OVER (PARTITION BY workflow_id)                      AS n
	FROM workflow_runs
	WHERE duration_ms IS NOT NULL
),
medians AS (
	SELECT workflow_id, duration_ms AS median_duration_ms
	FROM ranked
	WHERE rn = (n + 1) / 2
)
SELECT
	w.id AS workflow_id,
	COUNT(r.id) AS runs,
	SUM(CASE WHEN r.state = 'done' THEN 1 ELSE 0 END) AS clean_runs,
	MAX(r.started_at) AS last_started_at,
	CAST(AVG(r.duration_ms) AS INTEGER) AS mean_duration_ms,
	m.median_duration_ms AS median_duration_ms
FROM workflows w
LEFT JOIN workflow_runs r ON r.workflow_id = w.id
LEFT JOIN medians m ON m.workflow_id = w.id
GROUP BY w.id, m.median_duration_ms;
--> statement-breakpoint

-- "reads: 31 times - last read Today 06:12", and the retirement signal for
-- facts nothing has referenced in months.
CREATE VIEW "v_okf_reads" AS
SELECT
	okf_uri AS okf_uri,
	COUNT(*) AS read_count,
	MAX(at) AS last_read_at
FROM okf_access_log
WHERE mode = 'read'
GROUP BY okf_uri;
--> statement-breakpoint

-- The evidence list under any object, already joined to its source kind so the
-- viewer knows whether to render an email, a thread, a screenshot or an article.
CREATE VIEW "v_evidence" AS
SELECT
	el.id         AS id,
	el.subject_id AS subject_id,
	el.ordinal    AS ordinal,
	el.why        AS why,
	el.pin_kind   AS pin_kind,
	el.pin_quote  AS pin_quote,
	el.source_id  AS source_id,
	e.kind        AS source_kind
FROM evidence_links el
JOIN entities e ON e.id = el.source_id
WHERE e.deleted_at IS NULL;
--> statement-breakpoint

-- ── Vector indexes ──────────────────────────────────────────────────────────
-- Widths vary by provider/model (768 Gemini, 1536 OpenAI, 3072 local, and
-- arbitrary omlx dimensions). drizzle-kit cannot express partial HNSW indexes,
-- so they live here. Indexes cover the common widths; other widths fall back
-- to a sequential scan (correct, slower). The app creates an index for any new
-- width on first use.
CREATE INDEX "embeddings_hnsw_768" ON "embeddings" USING hnsw ((vector::vector(768)) vector_cosine_ops) WHERE "dim" = 768;
--> statement-breakpoint
CREATE INDEX "embeddings_hnsw_1536" ON "embeddings" USING hnsw ((vector::vector(1536)) vector_cosine_ops) WHERE "dim" = 1536;
--> statement-breakpoint
-- 3072-dim vectors exceed pgvector's 2000-dimension HNSW limit: sequential scan (correct, slower).
CREATE INDEX "okf_search_chunks_hnsw_768" ON "okf_search_chunks" USING hnsw ((vector::vector(768)) vector_cosine_ops) WHERE "dim" = 768;
--> statement-breakpoint
CREATE INDEX "okf_search_chunks_hnsw_1536" ON "okf_search_chunks" USING hnsw ((vector::vector(1536)) vector_cosine_ops) WHERE "dim" = 1536;
--> statement-breakpoint
-- ── Reminder push scheduling ────────────────────────────────────────────────
-- Schedule changes commit atomically with reminder writes, regardless of caller.
-- (Port of the SQLite triggers reminder_push_created / _rescheduled / _closed.)
CREATE OR REPLACE FUNCTION "reminder_push_schedule_fn"() RETURNS trigger AS $$
DECLARE
  is_open boolean := NEW.due_at IS NOT NULL AND NEW.completed_at IS NULL AND NEW.state NOT IN ('done','cancelled');
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.due_at IS DISTINCT FROM NEW.due_at OR OLD.snoozed_until IS DISTINCT FROM NEW.snoozed_until
      OR ((OLD.completed_at IS NOT NULL OR OLD.state IN ('done','cancelled')) AND NEW.completed_at IS NULL AND NEW.state NOT IN ('done','cancelled')) THEN
      UPDATE push_deliveries SET state = 'cancelled', error_code = 'rescheduled'
      WHERE reminder_id = NEW.id AND state = 'pending';
    ELSE
      IF NEW.completed_at IS NOT NULL OR NEW.state IN ('done','cancelled') THEN
        UPDATE push_deliveries SET state = 'cancelled', error_code = 'reminder_closed'
        WHERE reminder_id = NEW.id AND state = 'pending';
      END IF;
      RETURN NULL;
    END IF;
  END IF;
  IF is_open THEN
    INSERT INTO push_deliveries (id, reminder_id, scheduled_for, next_attempt_at, updated_at)
    VALUES ('reminder:' || replace(gen_random_uuid()::text, '-', ''), NEW.id,
      GREATEST(NEW.due_at, coalesce(NEW.snoozed_until, NEW.due_at)), to_timestamp(0), to_timestamp(0));
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "reminder_push_created"
  AFTER INSERT ON "reminders"
  FOR EACH ROW EXECUTE FUNCTION "reminder_push_schedule_fn"();
--> statement-breakpoint
CREATE TRIGGER "reminder_push_changed"
  AFTER UPDATE OF due_at, snoozed_until, state, completed_at ON "reminders"
  FOR EACH ROW EXECUTE FUNCTION "reminder_push_schedule_fn"();
