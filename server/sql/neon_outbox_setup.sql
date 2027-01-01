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
  v_event_key := txid_current()::TEXT || ':' || v_op || ':' || md5(v_pk_key) || ':' || nextval(pg_get_serial_sequence('his_db_change_outbox', 'id'))::TEXT;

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

-- Trigger mẫu cho các bảng chính (gọi POST /api/admin/db-sync/incremental/install-triggers
-- để backend tự gắn đầy đủ cho cả 24 bảng an toàn và idempotent).
DROP TRIGGER IF EXISTS his_trg_outbox_his_attendance_records ON his_attendance_records;
CREATE TRIGGER his_trg_outbox_his_attendance_records
AFTER INSERT OR UPDATE OR DELETE ON his_attendance_records
FOR EACH ROW EXECUTE FUNCTION his_capture_outbox_event('id');

DROP TRIGGER IF EXISTS his_trg_outbox_his_attendance_leave_requests ON his_attendance_leave_requests;
CREATE TRIGGER his_trg_outbox_his_attendance_leave_requests
AFTER INSERT OR UPDATE OR DELETE ON his_attendance_leave_requests
FOR EACH ROW EXECUTE FUNCTION his_capture_outbox_event('id');

DROP TRIGGER IF EXISTS his_trg_outbox_his_ai_user_memory ON his_ai_user_memory;
CREATE TRIGGER his_trg_outbox_his_ai_user_memory
AFTER INSERT OR UPDATE OR DELETE ON his_ai_user_memory
FOR EACH ROW EXECUTE FUNCTION his_capture_outbox_event('id');

DROP TRIGGER IF EXISTS his_trg_outbox_app_meta ON app_meta;
CREATE TRIGGER his_trg_outbox_app_meta
AFTER INSERT OR UPDATE OR DELETE ON app_meta
FOR EACH ROW EXECUTE FUNCTION his_capture_outbox_event('meta_key');
