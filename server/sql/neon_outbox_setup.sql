-- ============================================================================
-- GIAI ĐOẠN 2: HỆ THỐNG OUTBOX & TRIGGER ĐỒNG BỘ GIA TĂNG (NEON -> SUPABASE)
-- Lưu ý: Ứng dụng Backend tự động chạy migration này an toàn (idempotent).
-- Tệp này dùng để rà soát hoặc chạy thủ công trực tiếp trên Neon SQL Editor.
-- ============================================================================

CREATE TABLE IF NOT EXISTS his_db_change_outbox (
  id BIGSERIAL PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  table_name TEXT NOT NULL,
  op CHAR(1) NOT NULL CHECK (op IN ('I', 'U', 'D')),
  pk_json JSONB NOT NULL,
  pk_key TEXT NOT NULL,
  changed_at_ms BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'synced', 'failed', 'dead_letter', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms BIGINT NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until_ms BIGINT,
  last_error TEXT,
  synced_at_ms BIGINT
);

CREATE INDEX IF NOT EXISTS idx_his_outbox_status_retry_id
  ON his_db_change_outbox (status, next_retry_at_ms, id);

CREATE INDEX IF NOT EXISTS idx_his_outbox_table_pk_id
  ON his_db_change_outbox (table_name, pk_key, id DESC);

CREATE INDEX IF NOT EXISTS idx_his_outbox_lease
  ON his_db_change_outbox (lease_until_ms)
  WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS his_db_sync_checkpoints (
  checkpoint_key TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  last_outbox_id BIGINT NOT NULL DEFAULT 0,
  last_run_date_vn TEXT,
  last_success_at_ms BIGINT,
  last_attempt_at_ms BIGINT,
  last_status TEXT,
  last_error TEXT,
  total_synced_rows BIGINT NOT NULL DEFAULT 0,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at_ms BIGINT NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION his_capture_outbox_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_row JSONB;
  v_pk JSONB := '{}'::jsonb;
  v_pk_parts TEXT[] := ARRAY[]::TEXT[];
  v_col TEXT;
  v_val TEXT;
  v_op CHAR(1);
  v_meta_key TEXT;
  v_now_ms BIGINT;
  v_event_key TEXT;
  v_pk_key TEXT;
  i INT;
BEGIN
  IF current_setting('his.skip_outbox_trigger', true) = '1' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_op := 'I'; v_row := to_jsonb(NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    v_op := 'U'; v_row := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_op := 'D'; v_row := to_jsonb(OLD);
  ELSE
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'app_meta' THEN
    v_meta_key := COALESCE(v_row->>'meta_key', '');
    IF v_meta_key LIKE 'telegram_poll_lease_%'
       OR v_meta_key LIKE 'tg_upd_%'
       OR v_meta_key IN ('session_secret', 'session_revocation_state_v1', 'session_lock_state_v1', 'normalized_migration_v1') THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
  END IF;

  FOR i IN 0..(TG_NARGS - 1) LOOP
    v_col := TG_ARGV[i];
    v_val := v_row->>v_col;
    v_pk := jsonb_set(v_pk, ARRAY[v_col], to_jsonb(v_val), true);
    v_pk_parts := array_append(v_pk_parts, COALESCE(v_val, ''));
  END LOOP;

  v_pk_key := TG_TABLE_NAME || '::' || array_to_string(v_pk_parts, '::');
  v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
  v_event_key := txid_current()::TEXT || ':' || v_op || ':' || md5(v_pk_key || ':' || clock_timestamp()::TEXT || ':' || random()::TEXT);

  INSERT INTO his_db_change_outbox (
    event_key, table_name, op, pk_json, pk_key, changed_at_ms, status, attempts, next_retry_at_ms
  )
  VALUES (
    v_event_key, TG_TABLE_NAME, v_op, v_pk, v_pk_key, v_now_ms, 'pending', 0, 0
  )
  ON CONFLICT (event_key) DO NOTHING;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

-- Cài đặt trigger idempotent cho đầy đủ 24 bảng nghiệp vụ nếu bảng đã tồn tại.
-- Bảng insert-only chỉ gắn AFTER INSERT; các bảng còn lại gắn AFTER INSERT OR UPDATE OR DELETE.
DO $$
DECLARE
  v_spec RECORD;
  v_trg_name TEXT;
  v_ops TEXT;
BEGIN
  FOR v_spec IN
    SELECT * FROM (VALUES
      ('app_buckets', '''bucket_key''', FALSE),
      ('app_report_archives', '''archive_key''', FALSE),
      ('app_meta', '''meta_key''', FALSE),
      ('his_entities', '''entity_type'', ''entity_id''', FALSE),
      ('his_report_services', '''archive_key'', ''service_id''', FALSE),
      ('his_report_cells', '''archive_key'', ''service_id'', ''day''', FALSE),
      ('his_file_blobs', '''id''', TRUE),
      ('his_user_preferences', '''user_id'', ''pref_key''', FALSE),
      ('his_reminder_logs', '''scope'', ''target_id''', FALSE),
      ('his_telegram_notification_logs', '''id''', TRUE),
      ('his_telegram_service_snapshots', '''snapshot_key''', FALSE),
      ('his_attendance_symbols', '''id''', FALSE),
      ('his_attendance_periods', '''period_key''', FALSE),
      ('his_attendance_records', '''id''', FALSE),
      ('his_annual_leave_balances', '''id''', FALSE),
      ('his_attendance_leave_requests', '''id''', FALSE),
      ('his_attendance_import_history', '''id''', TRUE),
      ('his_attendance_audit_logs', '''id''', TRUE),
      ('his_attendance_settings', '''settings_key''', FALSE),
      ('his_weekly_roster_state', '''id''', FALSE),
      ('his_leave_sheet_config', '''id''', FALSE),
      ('his_ai_user_memory', '''id''', FALSE),
      ('his_ai_user_preferences', '''user_id''', FALSE),
      ('his_ai_feedback', '''id''', TRUE)
    ) AS t(table_name, pk_args, insert_only)
  LOOP
    IF to_regclass('public.' || quote_ident(v_spec.table_name)) IS NULL THEN
      CONTINUE;
    END IF;
    v_trg_name := 'his_trg_outbox_' || v_spec.table_name;
    v_ops := CASE WHEN v_spec.insert_only THEN 'INSERT' ELSE 'INSERT OR UPDATE OR DELETE' END;
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', v_trg_name, v_spec.table_name);
    EXECUTE format(
      'CREATE TRIGGER %I AFTER %s ON %I FOR EACH ROW EXECUTE FUNCTION his_capture_outbox_event(%s)',
      v_trg_name, v_ops, v_spec.table_name, v_spec.pk_args
    );
  END LOOP;
END;
$$;
