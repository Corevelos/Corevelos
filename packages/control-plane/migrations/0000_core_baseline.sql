-- 0000_core_baseline.sql
-- Clean squashed OSS core control-plane schema (29 core tables).
-- Contains zero billing, wallet, WorkOS, managed AI gateway, or tenant-quota tables.

CREATE FUNCTION hosted_guard_image_pin() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
DECLARE
  image_ref TEXT;
  repo TEXT;
BEGIN
  IF NEW.status NOT IN ('queued', 'deploying', 'active') THEN RETURN NEW; END IF;
  -- A new build may produce the same digest as an older release. Serialize it
  -- with the reclaim claim before it can publish into the same repository.
  IF NEW.status='queued' AND NEW.spec #>> '{source,kind}'='github' AND NEW.built_image IS NULL THEN
    PERFORM id FROM hosted_services WHERE id=NEW.service_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM hosted_image_reclaims WHERE service_id=NEW.service_id AND deleted_at IS NULL) THEN
      RAISE EXCEPTION 'Storage cleanup is finishing for this service. Retry shortly.'
        USING ERRCODE='23514', CONSTRAINT='hosted_image_reclaim_pending';
    END IF;
  END IF;
  -- Take these locks in a consistent order when a row contains two references.
  FOR image_ref IN SELECT DISTINCT ref FROM unnest(ARRAY[
    NEW.built_image->>'image', CASE WHEN NEW.spec #>> '{source,kind}'='image' THEN NEW.spec #>> '{source,image}' END
  ]) AS u(ref) WHERE ref LIKE '%-docker.pkg.dev/%' ORDER BY ref LOOP
    repo := regexp_replace(split_part(image_ref, '@', 1), ':[^/:]+$', '');
    PERFORM pg_advisory_xact_lock(hashtextextended(repo, 6731));
    IF EXISTS (SELECT 1 FROM hosted_image_reclaims r WHERE r.repository=repo
        AND (r.image=image_ref OR (r.deleted_at IS NULL AND image_ref=ANY(r.tags)))) THEN
      RAISE EXCEPTION 'This release image has expired. Build the source again to deploy it.'
        USING ERRCODE='23514', CONSTRAINT='hosted_image_reclaimed';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$_$;

CREATE FUNCTION hosted_serialize_build_claim() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(current_schema(), 6241));
  IF EXISTS (
    SELECT 1 FROM hosted_releases r WHERE r.id<>NEW.id AND (
      r.build_claim_until IS NOT NULL OR r.builder_sandbox_id IS NOT NULL OR
      (r.status='deploying' AND r.spec #>> '{source,kind}'='github' AND r.built_image IS NULL)
    )
  ) THEN
    RETURN NULL;
  END IF;
  IF NEW.build_claim_until IS NULL THEN
    NEW.build_claim_until := NEW.lease_until;
    NEW.build_started_at := now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION skip_unleased_command_schedule() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.job IS NOT NULL AND NEW.last_run_status = 'firing'
      AND NEW.next_run_at IS DISTINCT FROM OLD.next_run_at
      AND (NEW.job_lease_until IS NULL OR NEW.job_lease_until IS NOT DISTINCT FROM OLD.job_lease_until) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION touch_template_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.updated_at := NEW.created_at;
  ELSIF (to_jsonb(NEW) - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at') THEN
    NEW.updated_at := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE api_keys (
    key_id text NOT NULL,
    subject_id text NOT NULL,
    organization_id text,
    name text NOT NULL,
    secret_hash text NOT NULL,
    created_at bigint NOT NULL,
    last_used_at bigint,
    revoked_at bigint,
    project_id text,
    category text DEFAULT 'general'::text NOT NULL,
    managed boolean DEFAULT false NOT NULL,
    ai_access boolean DEFAULT false NOT NULL,
    CONSTRAINT api_keys_category_check CHECK ((category = ANY (ARRAY['general'::text, 'velos-agent'::text]))),
    CONSTRAINT api_keys_managed_category CHECK (((NOT managed) OR ((category = 'velos-agent'::text) AND (project_id IS NOT NULL))))
);

CREATE TABLE audit_events (
    id bigint NOT NULL,
    occurred_at_ms bigint NOT NULL,
    subject_id text NOT NULL,
    organization_id text,
    actor_kind text NOT NULL,
    actor_key_id text,
    action text NOT NULL,
    resource_type text NOT NULL,
    resource_id text NOT NULL,
    details text NOT NULL,
    CONSTRAINT audit_events_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['session'::text, 'api_key'::text])))
);

ALTER TABLE audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE hosted_domains (
    hostname text NOT NULL,
    service_id text NOT NULL,
    verification_token text NOT NULL,
    claimed boolean DEFAULT false NOT NULL,
    provider_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT hosted_domains_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'removing'::text])))
);

CREATE TABLE hosted_environment_revisions (
    id uuid NOT NULL,
    service_id text NOT NULL,
    sequence bigint NOT NULL,
    key_id text NOT NULL,
    manifest jsonb NOT NULL,
    iv bytea,
    auth_tag bytea,
    ciphertext bytea,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT hosted_environment_revisions_check CHECK ((((revoked_at IS NULL) AND (iv IS NOT NULL) AND (auth_tag IS NOT NULL) AND (ciphertext IS NOT NULL) AND (octet_length(iv) = 12) AND (octet_length(auth_tag) = 16)) OR ((revoked_at IS NOT NULL) AND (iv IS NULL) AND (auth_tag IS NULL) AND (ciphertext IS NULL))))
);

ALTER TABLE hosted_environment_revisions ALTER COLUMN sequence ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME hosted_environment_revisions_sequence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE hosted_image_reclaims (
    image text NOT NULL,
    service_id text NOT NULL,
    repository text NOT NULL,
    tags text[] NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    retry_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

CREATE TABLE hosted_registry_credentials (
    service_id text NOT NULL,
    registry text NOT NULL,
    iv bytea NOT NULL,
    auth_tag bytea NOT NULL,
    ciphertext bytea NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT hosted_registry_credentials_auth_tag_check CHECK ((octet_length(auth_tag) = 16)),
    CONSTRAINT hosted_registry_credentials_iv_check CHECK ((octet_length(iv) = 12))
);

CREATE TABLE hosted_releases (
    id uuid NOT NULL,
    service_id text NOT NULL,
    request_id uuid NOT NULL,
    rollback_from uuid,
    recovery_from uuid,
    spec jsonb NOT NULL,
    actor_sub text NOT NULL,
    organization_id text,
    key_id text,
    actor_role text,
    status text DEFAULT 'queued'::text NOT NULL,
    sandbox_id text,
    lease_token uuid,
    lease_until timestamp with time zone,
    cleanup_at timestamp with time zone,
    failure text,
    activated_at timestamp with time zone,
    probe_after timestamp with time zone,
    missing_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    environment_revision_id uuid,
    use_current_environment boolean DEFAULT false NOT NULL,
    builder_sandbox_id text,
    builder_cleanup_after timestamp with time zone,
    built_image jsonb,
    build_phase text,
    build_log text DEFAULT ''::text NOT NULL,
    trigger_kind text DEFAULT 'manual'::text NOT NULL,
    commit_message text,
    commit_author text,
    github_deployment_id bigint,
    pr_number integer,
    expires_at timestamp with time zone,
    build_claim_until timestamp with time zone,
    build_started_at timestamp with time zone,
    resolved_port integer,
    railpack_info jsonb,
    CONSTRAINT hosted_releases_build_log_check CHECK ((char_length(build_log) <= 16384)),
    CONSTRAINT hosted_releases_build_phase_check CHECK ((build_phase = ANY (ARRAY['checkout'::text, 'build'::text, 'publish'::text, 'complete'::text, 'failed'::text]))),
    CONSTRAINT hosted_releases_check CHECK (((lease_token IS NULL) = (lease_until IS NULL))),
    CONSTRAINT hosted_releases_resolved_port_check CHECK (((resolved_port BETWEEN 1 AND 65535) AND (resolved_port <> ALL (ARRAY[49983, 49999])))),
    CONSTRAINT hosted_releases_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'deploying'::text, 'active'::text, 'retired'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT hosted_releases_trigger_kind_check CHECK ((trigger_kind = ANY (ARRAY['manual'::text, 'push'::text, 'pull_request'::text, 'rollback'::text, 'recovery'::text])))
);

CREATE TABLE hosted_services (
    id text NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL,
    mode text NOT NULL,
    port integer,
    hostname text,
    public_port integer,
    dns_id text,
    sandbox_id text,
    publisher_hash text,
    candidate_sandbox_id text,
    candidate_hash text,
    client_hash text,
    revision integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    catalog_app text,
    catalog_volume_id text,
    catalog_request_id uuid,
    CONSTRAINT hosted_catalog_complete CHECK ((((catalog_app IS NULL) AND (catalog_volume_id IS NULL) AND (catalog_request_id IS NULL)) OR ((catalog_app IS NOT NULL) AND (catalog_request_id IS NOT NULL)))),
    CONSTRAINT hosted_services_check CHECK (((publisher_hash IS NULL) = (sandbox_id IS NULL))),
    CONSTRAINT hosted_services_check1 CHECK (((candidate_hash IS NULL) = (candidate_sandbox_id IS NULL))),
    CONSTRAINT hosted_services_check2 CHECK (((mode = 'https'::text) = (hostname IS NOT NULL))),
    CONSTRAINT hosted_services_check3 CHECK (((mode = 'tcp'::text) = (public_port IS NOT NULL))),
    CONSTRAINT hosted_services_mode_check CHECK ((mode = ANY (ARRAY['https'::text, 'tcp'::text, 'private'::text, 'worker'::text]))),
    CONSTRAINT hosted_services_port_check CHECK (((port >= 1) AND (port <= 65535))),
    CONSTRAINT hosted_services_public_port_check CHECK (((public_port >= 1024) AND (public_port <= 65535))),
    CONSTRAINT hosted_services_worker_port CHECK (((mode = 'worker'::text) = (port IS NULL)))
);

CREATE TABLE hosting_dns_authorizations (
    service_id text NOT NULL,
    hostname text NOT NULL,
    actor_sub text NOT NULL,
    organization_id text,
    state_hash text NOT NULL,
    code_verifier text NOT NULL,
    verification_token text NOT NULL,
    zone text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE hosting_github_authorizations (
    id uuid NOT NULL,
    subject_id text NOT NULL,
    actor_sub text NOT NULL,
    organization_id text,
    project_id text,
    service_id text,
    state_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE hosting_github_installations (
    id uuid NOT NULL,
    subject_id text NOT NULL,
    installation_id bigint NOT NULL,
    account_login text NOT NULL,
    account_type text NOT NULL,
    avatar_url text,
    created_by_sub text NOT NULL,
    suspended_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT hosting_github_installations_account_type_check CHECK ((account_type = ANY (ARRAY['User'::text, 'Organization'::text])))
);

CREATE TABLE hosting_github_previews (
    parent_service_id text NOT NULL,
    pr_number integer NOT NULL,
    preview_service_id text NOT NULL,
    github_comment_id bigint,
    head_sha text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT hosting_github_previews_pr_number_check CHECK ((pr_number > 0))
);

CREATE TABLE hosting_service_sources (
    service_id text NOT NULL,
    installation_id bigint NOT NULL,
    repository text NOT NULL,
    branch text NOT NULL,
    directory text,
    builder text DEFAULT 'auto'::text NOT NULL,
    dockerfile text,
    readiness_path text,
    command jsonb,
    auto_deploy boolean DEFAULT true NOT NULL,
    actor_sub text NOT NULL,
    organization_id text,
    key_id text,
    actor_role text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    pr_previews boolean DEFAULT false NOT NULL,
    target_port jsonb,
    CONSTRAINT hosting_service_sources_builder_check CHECK ((builder = ANY (ARRAY['auto'::text, 'dockerfile'::text, 'railpack'::text])))
);

CREATE TABLE idempotency_records (
    subject_id text NOT NULL,
    key text NOT NULL,
    fingerprint text NOT NULL,
    state text NOT NULL,
    status_code integer,
    response_body text,
    created_at_ms bigint NOT NULL,
    updated_at_ms bigint NOT NULL,
    claim_token text DEFAULT (gen_random_uuid())::text NOT NULL,
    CONSTRAINT idempotency_records_state_check CHECK ((state = ANY (ARRAY['in_flight'::text, 'done'::text])))
);

CREATE TABLE project_members (
    project_id text NOT NULL,
    user_sub text NOT NULL,
    role text NOT NULL,
    added_at bigint NOT NULL
);

CREATE TABLE projects (
    id text NOT NULL,
    workspace_kind text NOT NULL,
    workspace_id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    max_concurrent_sandboxes bigint,
    monthly_spend_cap_micros bigint,
    archived_at bigint,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
);

CREATE TABLE sandbox_exposure (
    sandbox_id text NOT NULL,
    exposure text NOT NULL,
    traffic_token text,
    created_at bigint NOT NULL,
    configuration jsonb,
    CONSTRAINT sandbox_exposure_configuration_check CHECK (((configuration IS NULL) OR (jsonb_typeof(configuration) = 'object'::text)))
);

CREATE TABLE schedule_job_runs (
    schedule_id text NOT NULL,
    run_at bigint NOT NULL,
    scheduled_for bigint NOT NULL,
    sandbox_id text,
    status text NOT NULL,
    finished_at bigint,
    exit_code integer,
    failure text,
    stdout text DEFAULT ''::text NOT NULL,
    stderr text DEFAULT ''::text NOT NULL,
    CONSTRAINT schedule_job_runs_status_check CHECK ((status = ANY (ARRAY['firing'::text, 'fired'::text, 'failed'::text, 'interrupted'::text])))
);

CREATE TABLE schedules (
    schedule_id text NOT NULL,
    subject_id text NOT NULL,
    owner_sub text NOT NULL,
    organization_id text,
    key_id text,
    name text,
    cron text NOT NULL,
    create_body text NOT NULL,
    enabled boolean NOT NULL,
    next_run_at bigint NOT NULL,
    last_run_at bigint,
    last_run_status text,
    last_run_error text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    project_id text,
    job jsonb,
    job_lease_until bigint
);

CREATE TABLE storage_resource_registry (
    kind text NOT NULL,
    resource_id text NOT NULL,
    record jsonb NOT NULL,
    CONSTRAINT storage_resource_registry_kind_check CHECK ((kind = ANY (ARRAY['volume'::text, 'snapshot'::text]))),
    CONSTRAINT storage_resource_registry_record_check CHECK ((jsonb_typeof(record) = 'object'::text)),
    CONSTRAINT storage_resource_registry_record_check1 CHECK (((record ->> 'createdAt'::text) IS NOT NULL)),
    CONSTRAINT storage_resource_registry_record_check2 CHECK (((record ->> 'ownerSub'::text) IS NOT NULL))
);

CREATE TABLE template_capture_operations (
    id uuid NOT NULL,
    subject_id text NOT NULL,
    sandbox_id text NOT NULL,
    template_id text,
    state text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT template_capture_operations_state_check CHECK ((state = ANY (ARRAY['claimed'::text, 'accepted'::text, 'unknown'::text, 'finished'::text])))
);

CREATE TABLE template_registry (
    template_id text NOT NULL,
    source text NOT NULL,
    owner_sub text,
    organization_id text,
    project_id text,
    name text,
    image text NOT NULL,
    build_id text NOT NULL,
    alias text,
    published boolean DEFAULT false NOT NULL,
    created_at text NOT NULL,
    created_by text DEFAULT 'user'::text NOT NULL,
    updated_at text NOT NULL,
    capture_sandbox_id text,
    CONSTRAINT template_registry_check CHECK ((((source = 'platform'::text) AND (owner_sub IS NULL) AND (organization_id IS NULL) AND (project_id IS NULL)) OR ((source = 'user'::text) AND (owner_sub IS NOT NULL) AND (NOT published)))),
    CONSTRAINT template_registry_created_by_check CHECK ((created_by = ANY (ARRAY['user'::text, 'velos'::text]))),
    CONSTRAINT template_registry_source_check CHECK ((source = ANY (ARRAY['platform'::text, 'user'::text])))
);

CREATE TABLE velos_conversations (
    id text NOT NULL,
    subject_id text NOT NULL,
    owner_sub text NOT NULL,
    organization_id text,
    project_id text,
    title text NOT NULL,
    state text DEFAULT 'draft'::text NOT NULL,
    sandbox_id text,
    opencode_session_id text,
    provider_id text,
    model_id text,
    server_password_iv bytea,
    server_password_auth_tag bytea,
    server_password_ciphertext bytea,
    last_activity_at bigint NOT NULL,
    last_error text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    mcp_key_id text,
    startup_id text,
    runtime_expires_at bigint,
    runtime_renew_at bigint
);

CREATE TABLE velos_mcp_credentials (
    runtime_id text NOT NULL,
    conversation_id text NOT NULL,
    key_id text NOT NULL,
    secret_hash text NOT NULL,
    expires_at bigint NOT NULL,
    created_at bigint NOT NULL,
    ai_secret_hash text,
    hard_expires_at bigint NOT NULL,
    CONSTRAINT velos_credential_deadline CHECK ((expires_at <= hard_expires_at)),
    CONSTRAINT velos_mcp_credentials_check CHECK ((expires_at > created_at))
);

CREATE TABLE velos_messages (
    id text NOT NULL,
    conversation_id text NOT NULL,
    opencode_message_id text NOT NULL,
    seq bigint NOT NULL,
    role text NOT NULL,
    info jsonb NOT NULL,
    parts jsonb NOT NULL,
    created_at bigint NOT NULL
);

CREATE TABLE velos_work_observations (
    conversation_id text NOT NULL,
    sandbox_id text NOT NULL,
    session_id text NOT NULL,
    fingerprint text NOT NULL,
    progress_at bigint NOT NULL,
    observed_at bigint NOT NULL,
    runtime text NOT NULL,
    idle_since bigint
);

CREATE TABLE velos_workspace_selections (
    subject_id text NOT NULL,
    owner_sub text NOT NULL,
    conversation_id text,
    selected_at bigint NOT NULL
);

CREATE TABLE webhook_deliveries (
    delivery_id text NOT NULL,
    webhook_id text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    payload text NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at bigint,
    last_response_status integer,
    last_error text,
    created_at bigint NOT NULL,
    delivered_at bigint,
    claim_token text,
    claimed_until_ms bigint
);

CREATE TABLE webhook_endpoints (
    webhook_id text NOT NULL,
    subject_id text NOT NULL,
    url text NOT NULL,
    events text NOT NULL,
    secret text NOT NULL,
    description text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    project_id text
);

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (key_id);

ALTER TABLE ONLY audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hosted_domains
    ADD CONSTRAINT hosted_domains_pkey PRIMARY KEY (service_id, hostname);

ALTER TABLE ONLY hosted_domains
    ADD CONSTRAINT hosted_domains_provider_id_key UNIQUE (provider_id);

ALTER TABLE ONLY hosted_environment_revisions
    ADD CONSTRAINT hosted_environment_revisions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hosted_environment_revisions
    ADD CONSTRAINT hosted_environment_revisions_sequence_key UNIQUE (sequence);

ALTER TABLE ONLY hosted_environment_revisions
    ADD CONSTRAINT hosted_environment_revisions_service_id_id_key UNIQUE (service_id, id);

ALTER TABLE ONLY hosted_image_reclaims
    ADD CONSTRAINT hosted_image_reclaims_pkey PRIMARY KEY (image);

ALTER TABLE ONLY hosted_registry_credentials
    ADD CONSTRAINT hosted_registry_credentials_pkey PRIMARY KEY (service_id, registry);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_builder_sandbox_id_key UNIQUE (builder_sandbox_id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_sandbox_id_key UNIQUE (sandbox_id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_service_id_request_id_key UNIQUE (service_id, request_id);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_candidate_hash_key UNIQUE (candidate_hash);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_client_hash_key UNIQUE (client_hash);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_hostname_key UNIQUE (hostname);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_public_port_key UNIQUE (public_port);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_publisher_hash_key UNIQUE (publisher_hash);

ALTER TABLE ONLY hosting_dns_authorizations
    ADD CONSTRAINT hosting_dns_authorizations_pkey PRIMARY KEY (service_id, hostname, actor_sub);

ALTER TABLE ONLY hosting_dns_authorizations
    ADD CONSTRAINT hosting_dns_authorizations_state_hash_key UNIQUE (state_hash);

ALTER TABLE ONLY hosting_github_authorizations
    ADD CONSTRAINT hosting_github_authorizations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hosting_github_authorizations
    ADD CONSTRAINT hosting_github_authorizations_state_hash_key UNIQUE (state_hash);

ALTER TABLE ONLY hosting_github_installations
    ADD CONSTRAINT hosting_github_installations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hosting_github_installations
    ADD CONSTRAINT hosting_github_installations_subject_id_installation_id_key UNIQUE (subject_id, installation_id);

ALTER TABLE ONLY hosting_github_previews
    ADD CONSTRAINT hosting_github_previews_pkey PRIMARY KEY (parent_service_id, pr_number);

ALTER TABLE ONLY hosting_github_previews
    ADD CONSTRAINT hosting_github_previews_preview_service_id_key UNIQUE (preview_service_id);

ALTER TABLE ONLY hosting_service_sources
    ADD CONSTRAINT hosting_service_sources_pkey PRIMARY KEY (service_id);

ALTER TABLE ONLY idempotency_records
    ADD CONSTRAINT idempotency_records_pkey PRIMARY KEY (subject_id, key);

ALTER TABLE ONLY project_members
    ADD CONSTRAINT project_members_pkey PRIMARY KEY (project_id, user_sub);

ALTER TABLE ONLY projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

ALTER TABLE ONLY sandbox_exposure
    ADD CONSTRAINT sandbox_exposure_pkey PRIMARY KEY (sandbox_id);

ALTER TABLE ONLY schedule_job_runs
    ADD CONSTRAINT schedule_job_runs_pkey PRIMARY KEY (schedule_id, run_at);

ALTER TABLE ONLY schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (schedule_id);

ALTER TABLE ONLY storage_resource_registry
    ADD CONSTRAINT storage_resource_registry_pkey PRIMARY KEY (kind, resource_id);

ALTER TABLE ONLY template_capture_operations
    ADD CONSTRAINT template_capture_operations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY template_registry
    ADD CONSTRAINT template_registry_pkey PRIMARY KEY (template_id);

ALTER TABLE ONLY velos_conversations
    ADD CONSTRAINT velos_conversations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY velos_mcp_credentials
    ADD CONSTRAINT velos_mcp_credentials_conversation_id_key UNIQUE (conversation_id);

ALTER TABLE ONLY velos_mcp_credentials
    ADD CONSTRAINT velos_mcp_credentials_pkey PRIMARY KEY (runtime_id);

ALTER TABLE ONLY velos_messages
    ADD CONSTRAINT velos_messages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY velos_work_observations
    ADD CONSTRAINT velos_work_observations_pkey PRIMARY KEY (conversation_id);

ALTER TABLE ONLY velos_workspace_selections
    ADD CONSTRAINT velos_workspace_selections_pkey PRIMARY KEY (subject_id, owner_sub);

ALTER TABLE ONLY webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (delivery_id);

ALTER TABLE ONLY webhook_endpoints
    ADD CONSTRAINT webhook_endpoints_pkey PRIMARY KEY (webhook_id);

CREATE UNIQUE INDEX hosted_build_single_claim ON hosted_releases USING btree ((true)) WHERE (build_claim_until IS NOT NULL);

CREATE UNIQUE INDEX hosted_catalog_request ON hosted_services USING btree (project_id, catalog_request_id) WHERE (catalog_request_id IS NOT NULL);

CREATE UNIQUE INDEX hosted_catalog_volume ON hosted_services USING btree (catalog_volume_id) WHERE (deleted_at IS NULL);

CREATE UNIQUE INDEX hosted_domain_owner ON hosted_domains USING btree (hostname) WHERE claimed;

CREATE INDEX hosted_environment_by_service ON hosted_environment_revisions USING btree (service_id, sequence DESC);

CREATE INDEX hosted_image_reclaims_pending ON hosted_image_reclaims USING btree (retry_at) WHERE (deleted_at IS NULL);

CREATE INDEX hosted_image_reclaims_repository ON hosted_image_reclaims USING btree (repository);

CREATE INDEX hosted_image_reclaims_service ON hosted_image_reclaims USING btree (service_id) WHERE (deleted_at IS NULL);

CREATE UNIQUE INDEX hosted_release_active ON hosted_releases USING btree (service_id) WHERE (status = 'active'::text);

CREATE INDEX hosted_release_build_log_retention ON hosted_releases USING btree (updated_at) WHERE ((status = ANY (ARRAY['failed'::text, 'cancelled'::text, 'retired'::text])) AND (build_log <> ''::text));

CREATE INDEX hosted_release_builder_cleanup ON hosted_releases USING btree (builder_cleanup_after) WHERE (builder_sandbox_id IS NOT NULL);

CREATE INDEX hosted_release_cleanup ON hosted_releases USING btree (cleanup_at) WHERE (cleanup_at IS NOT NULL);

CREATE INDEX hosted_release_expiry ON hosted_releases USING btree (lease_until) WHERE (status = 'deploying'::text);

CREATE INDEX hosted_release_history ON hosted_releases USING btree (service_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX hosted_release_pending ON hosted_releases USING btree (service_id) WHERE (status = ANY (ARRAY['queued'::text, 'deploying'::text]));

CREATE INDEX hosted_release_probes ON hosted_releases USING btree (probe_after) WHERE (status = 'active'::text);

CREATE INDEX hosted_release_queue ON hosted_releases USING btree (created_at) WHERE (status = 'queued'::text);

CREATE INDEX hosted_release_trial_builder ON hosted_releases USING btree (builder_sandbox_id) WHERE ((expires_at IS NOT NULL) AND (builder_sandbox_id IS NOT NULL));

CREATE INDEX hosted_release_trial_expiry ON hosted_releases USING btree (expires_at) WHERE ((status = 'active'::text) AND (expires_at IS NOT NULL));

CREATE INDEX hosted_releases_environment_revision ON hosted_releases USING btree (environment_revision_id) WHERE (environment_revision_id IS NOT NULL);

CREATE UNIQUE INDEX hosted_service_project_name ON hosted_services USING btree (project_id, name) WHERE (deleted_at IS NULL);

CREATE INDEX hosting_dns_authorizations_expiry ON hosting_dns_authorizations USING btree (expires_at);

CREATE INDEX hosting_github_auth_expiry ON hosting_github_authorizations USING btree (expires_at);

CREATE INDEX hosting_github_installations_by_install ON hosting_github_installations USING btree (installation_id);

CREATE INDEX hosting_service_sources_install ON hosting_service_sources USING btree (installation_id);

CREATE INDEX hosting_service_sources_push ON hosting_service_sources USING btree (lower(repository), branch) WHERE (auto_deploy = true);

CREATE INDEX ix_api_keys_subject ON api_keys USING btree (subject_id, created_at DESC, key_id);

CREATE INDEX ix_audit_action ON audit_events USING btree (action, id);

CREATE INDEX ix_audit_actor_key ON audit_events USING btree (actor_key_id, id);

CREATE INDEX ix_audit_resource ON audit_events USING btree (resource_type, resource_id, id);

CREATE INDEX ix_audit_subject ON audit_events USING btree (subject_id, id);

CREATE INDEX ix_audit_time ON audit_events USING btree (occurred_at_ms, id);

CREATE INDEX ix_delivery_due ON webhook_deliveries USING btree (status, next_attempt_at);

CREATE INDEX ix_delivery_webhook ON webhook_deliveries USING btree (webhook_id, created_at);

CREATE INDEX ix_idempotency_expiry ON idempotency_records USING btree (updated_at_ms);

CREATE INDEX ix_project_members_user ON project_members USING btree (user_sub);

CREATE INDEX ix_projects_workspace ON projects USING btree (workspace_kind, workspace_id);

CREATE INDEX ix_schedules_due ON schedules USING btree (enabled, next_run_at);

CREATE INDEX ix_schedules_subject ON schedules USING btree (subject_id, created_at DESC, schedule_id);

CREATE INDEX ix_storage_resource_project ON storage_resource_registry USING btree (((record ->> 'projectId'::text)));

CREATE INDEX ix_template_capture_resource ON template_capture_operations USING btree (template_id);

CREATE INDEX ix_template_registry_workspace ON template_registry USING btree (organization_id, owner_sub);

CREATE INDEX ix_velos_conversation_resume ON velos_conversations USING btree (subject_id, owner_sub, last_activity_at DESC, created_at DESC, id);

CREATE INDEX ix_velos_conversations_reaper ON velos_conversations USING btree (state, last_activity_at);

CREATE INDEX ix_velos_conversations_sandbox ON velos_conversations USING btree (sandbox_id) WHERE (sandbox_id IS NOT NULL);

CREATE INDEX ix_velos_conversations_subject ON velos_conversations USING btree (subject_id, created_at DESC, id);

CREATE INDEX ix_velos_mcp_credentials_identity ON velos_mcp_credentials USING btree (key_id);

CREATE INDEX ix_velos_messages_conversation ON velos_messages USING btree (conversation_id, seq);

CREATE INDEX ix_velos_paused_cleanup ON velos_conversations USING btree (updated_at) WHERE ((state = 'paused'::text) AND (startup_id IS NOT NULL));

CREATE INDEX ix_velos_runtime_renewal ON velos_conversations USING btree (runtime_renew_at) WHERE ((state = 'active'::text) AND (runtime_renew_at IS NOT NULL));

CREATE INDEX ix_velos_workspace_selection_conversation ON velos_workspace_selections USING btree (conversation_id) WHERE (conversation_id IS NOT NULL);

CREATE INDEX ix_webhook_subject ON webhook_endpoints USING btree (subject_id);

CREATE INDEX schedule_job_leases ON schedules USING btree (job_lease_until) WHERE ((last_run_status = 'firing'::text) AND (job_lease_until IS NOT NULL));

CREATE UNIQUE INDEX ux_projects_one_default ON projects USING btree (workspace_kind, workspace_id) WHERE is_default;

CREATE UNIQUE INDEX ux_projects_workspace_slug ON projects USING btree (workspace_kind, workspace_id, slug);

CREATE UNIQUE INDEX ux_template_capture_active ON template_capture_operations USING btree (subject_id) WHERE (state <> 'finished'::text);

CREATE UNIQUE INDEX ux_template_registry_alias ON template_registry USING btree ((
CASE
    WHEN (source = 'platform'::text) THEN 'platform'::text
    WHEN (organization_id IS NOT NULL) THEN ('org:'::text || organization_id)
    ELSE ('user:'::text || owner_sub)
END), alias) WHERE (alias IS NOT NULL);

CREATE UNIQUE INDEX ux_velos_messages_opencode ON velos_messages USING btree (conversation_id, opencode_message_id);

CREATE UNIQUE INDEX ux_velos_workload_identity ON api_keys USING btree (subject_id, COALESCE(organization_id, ''::text), project_id) WHERE managed;

CREATE TRIGGER hosted_guard_image_pin BEFORE INSERT OR UPDATE OF status, spec, built_image ON hosted_releases FOR EACH ROW EXECUTE FUNCTION hosted_guard_image_pin();

CREATE TRIGGER hosted_serialize_build_claim BEFORE UPDATE OF status ON hosted_releases FOR EACH ROW WHEN (((old.status = 'queued'::text) AND (new.status = 'deploying'::text) AND (new.built_image IS NULL) AND ((new.spec #>> '{source,kind}'::text[]) = 'github'::text))) EXECUTE FUNCTION hosted_serialize_build_claim();

CREATE TRIGGER schedules_require_command_lease BEFORE UPDATE OF last_run_status ON schedules FOR EACH ROW EXECUTE FUNCTION skip_unleased_command_schedule();

CREATE TRIGGER template_updated_at BEFORE INSERT OR UPDATE ON template_registry FOR EACH ROW EXECUTE FUNCTION touch_template_updated_at();

ALTER TABLE ONLY hosted_domains
    ADD CONSTRAINT hosted_domains_service_id_fkey FOREIGN KEY (service_id) REFERENCES hosted_services(id);

ALTER TABLE ONLY hosted_environment_revisions
    ADD CONSTRAINT hosted_environment_revisions_service_id_fkey FOREIGN KEY (service_id) REFERENCES hosted_services(id);

ALTER TABLE ONLY hosted_registry_credentials
    ADD CONSTRAINT hosted_registry_credentials_service_id_fkey FOREIGN KEY (service_id) REFERENCES hosted_services(id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_recovery_from_fkey FOREIGN KEY (recovery_from) REFERENCES hosted_releases(id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_rollback_from_fkey FOREIGN KEY (rollback_from) REFERENCES hosted_releases(id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_service_id_environment_revision_id_fkey FOREIGN KEY (service_id, environment_revision_id) REFERENCES hosted_environment_revisions(service_id, id);

ALTER TABLE ONLY hosted_releases
    ADD CONSTRAINT hosted_releases_service_id_fkey FOREIGN KEY (service_id) REFERENCES hosted_services(id);

ALTER TABLE ONLY hosted_services
    ADD CONSTRAINT hosted_services_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id);

ALTER TABLE ONLY hosting_dns_authorizations
    ADD CONSTRAINT hosting_dns_authorizations_service_id_hostname_fkey FOREIGN KEY (service_id, hostname) REFERENCES hosted_domains(service_id, hostname) ON DELETE CASCADE;

ALTER TABLE ONLY hosting_github_authorizations
    ADD CONSTRAINT hosting_github_authorizations_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY hosting_github_authorizations
    ADD CONSTRAINT hosting_github_authorizations_service_id_fkey FOREIGN KEY (service_id) REFERENCES hosted_services(id) ON DELETE CASCADE;

ALTER TABLE ONLY hosting_github_previews
    ADD CONSTRAINT hosting_github_previews_parent_service_id_fkey FOREIGN KEY (parent_service_id) REFERENCES hosted_services(id) ON DELETE CASCADE;

ALTER TABLE ONLY hosting_github_previews
    ADD CONSTRAINT hosting_github_previews_preview_service_id_fkey FOREIGN KEY (preview_service_id) REFERENCES hosted_services(id) ON DELETE CASCADE;

ALTER TABLE ONLY hosting_service_sources
    ADD CONSTRAINT hosting_service_sources_service_id_fkey FOREIGN KEY (service_id) REFERENCES hosted_services(id) ON DELETE CASCADE;

ALTER TABLE ONLY project_members
    ADD CONSTRAINT project_members_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY schedule_job_runs
    ADD CONSTRAINT schedule_job_runs_schedule_id_fkey FOREIGN KEY (schedule_id) REFERENCES schedules(schedule_id) ON DELETE CASCADE;

ALTER TABLE ONLY template_registry
    ADD CONSTRAINT template_registry_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id);

ALTER TABLE ONLY velos_mcp_credentials
    ADD CONSTRAINT velos_mcp_credentials_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES velos_conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY velos_mcp_credentials
    ADD CONSTRAINT velos_mcp_credentials_key_id_fkey FOREIGN KEY (key_id) REFERENCES api_keys(key_id);

ALTER TABLE ONLY velos_messages
    ADD CONSTRAINT velos_messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES velos_conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY velos_work_observations
    ADD CONSTRAINT velos_work_observations_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES velos_conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY velos_workspace_selections
    ADD CONSTRAINT velos_workspace_selections_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES velos_conversations(id) ON DELETE SET NULL;
