-- ============================================================================
-- SUPABASE PG_CRON + PG_NET: KÍCH HOẠT ĐỒNG BỘ LÚC 01:00 HÀNG NGÀY (GIỜ VN)
-- 01:00 Asia/Ho_Chi_Minh (UTC+7) = 18:00 UTC ngày hôm trước -> '0 18 * * *'
--
-- Cách dùng:
-- 1. Trên Backend (Render/Cloud Run), đặt biến môi trường DB_SYNC_CRON_SECRET
--    (chuỗi ngẫu nhiên dài >= 32 ký tự).
-- 2. Trên Supabase Dashboard -> SQL Editor, bật extension pg_cron & pg_net.
-- 3. Thay <APP_URL> và <DB_SYNC_CRON_SECRET> bên dưới rồi chạy.
-- Lưu ý: Không commit mật khẩu/secret thật vào Git.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Xóa lịch cũ nếu có để tránh trùng lặp
SELECT cron.unschedule('his_neon_to_supabase_daily_01h')
WHERE EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'his_neon_to_supabase_daily_01h'
);

-- Đặt lịch gọi Backend lúc 18:00 UTC (= 01:00 sáng giờ Việt Nam)
SELECT cron.schedule(
  'his_neon_to_supabase_daily_01h',
  '0 18 * * *',
  $$
  SELECT net.http_post(
    url := 'https://<APP_URL>/api/internal/db-sync/scheduled-run',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', '<DB_SYNC_CRON_SECRET>'
    ),
    body := jsonb_build_object('source', 'supabase_pg_cron')
  );
  $$
);

-- Kiểm tra lịch đã đăng ký
SELECT jobid, jobname, schedule, active FROM cron.job
WHERE jobname = 'his_neon_to_supabase_daily_01h';
