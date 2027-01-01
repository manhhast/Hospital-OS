-- ============================================================================
-- SUPABASE PG_CRON + PG_NET: KÍCH HOẠT ĐỒNG BỘ LÚC 18:00 HÀNG NGÀY (GIỜ VN)
-- 18:00 Asia/Ho_Chi_Minh (UTC+7) = 11:00 UTC -> '0 11 * * *'
--
-- Cách dùng (khuyến nghị dùng Supabase Vault để không lộ secret trong SQL):
-- 1. Trên Backend (Render/Cloud Run), đặt biến môi trường DB_SYNC_CRON_SECRET
--    (chuỗi ngẫu nhiên dài >= 32 ký tự).
-- 2. Trên Supabase Dashboard -> SQL Editor, bật extension pg_cron & pg_net.
-- 3. Tạo secret trong Supabase Vault (chạy 1 lần, thay <DB_SYNC_CRON_SECRET>):
--      SELECT vault.create_secret('<DB_SYNC_CRON_SECRET>', 'his_db_sync_cron_secret');
-- 4. Thay <APP_URL> bên dưới (không kèm https://) rồi chạy.
-- Lưu ý: Không commit mật khẩu/secret thật vào Git.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Xóa lịch cũ (01h hoặc 18h) nếu có để tránh chạy trùng lặp
SELECT cron.unschedule('his_neon_to_supabase_daily_01h')
WHERE EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'his_neon_to_supabase_daily_01h'
);

SELECT cron.unschedule('his_neon_to_supabase_daily_18h')
WHERE EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'his_neon_to_supabase_daily_18h'
);

-- Đặt lịch gọi Backend lúc 11:00 UTC (= 18:00 tối giờ Việt Nam)
SELECT cron.schedule(
  'his_neon_to_supabase_daily_18h',
  '0 11 * * *',
  $$
  SELECT net.http_post(
    url := 'https://<APP_URL>/api/internal/db-sync/scheduled-run',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (
        SELECT decrypted_secret
        FROM vault.decrypted_secrets
        WHERE name = 'his_db_sync_cron_secret'
        LIMIT 1
      )
    ),
    body := jsonb_build_object('source', 'supabase_pg_cron'),
    timeout_milliseconds := 60000
  );
  $$
);

-- Kiểm tra lịch đã đăng ký
SELECT jobid, jobname, schedule, active FROM cron.job
WHERE jobname = 'his_neon_to_supabase_daily_18h';
