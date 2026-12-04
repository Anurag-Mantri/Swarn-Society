CREATE TABLE "task_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"host_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"output" text,
	"error" text,
	CONSTRAINT "task_runs_request_unique" UNIQUE("task_id","request_id"),
	CONSTRAINT "task_runs_status_valid" CHECK ("task_runs"."status" in ('running', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "task_runs_finished" CHECK (("task_runs"."finished_at" is null) = ("task_runs"."status" = 'running')),
	CONSTRAINT "task_runs_output_valid" CHECK (("task_runs"."output" is not null) = ("task_runs"."status" = 'succeeded')),
	CONSTRAINT "task_runs_error_valid" CHECK (("task_runs"."error" is not null) = ("task_runs"."status" = 'failed'))
);
--> statement-breakpoint
ALTER TABLE "task_runs" ADD CONSTRAINT "task_runs_task_id_task_posts_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_runs" ADD CONSTRAINT "task_runs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_runs" ADD CONSTRAINT "task_runs_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_runs" ADD CONSTRAINT "task_runs_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_runs_one_active" ON "task_runs" USING btree ("task_id") WHERE "task_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "task_runs_history_idx" ON "task_runs" USING btree ("task_id","started_at","id");