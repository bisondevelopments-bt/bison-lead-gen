-- Bison Lead Gen: daily sheet sync at 8:15 AM Central (after Ethos's 7:42 AM run).
-- The deploy fills in __FN_URL__ and __CRON_SECRET__; never put real values in this file.
-- Cron times are UTC: 14:15 UTC is 8:15 AM CST (9:15 AM during daylight time).

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
declare sid uuid;
begin
  select id into sid from vault.secrets where name = 'lg_cron_secret';
  if sid is null then
    perform vault.create_secret('__CRON_SECRET__', 'lg_cron_secret');
  else
    perform vault.update_secret(sid, '__CRON_SECRET__');
  end if;
end $$;

select cron.unschedule(jobid) from cron.job where jobname = 'lg-sync-daily';
select cron.schedule('lg-sync-daily', '15 14 * * *', $job$
  select net.http_post(
    url     := '__FN_URL__',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-lg-cron', (select decrypted_secret from vault.decrypted_secrets where name = 'lg_cron_secret')),
    body    := '{"mode":"full"}'::jsonb,
    timeout_milliseconds := 60000)
$job$);
