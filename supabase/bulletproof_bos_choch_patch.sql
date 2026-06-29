-- Gold Smart Money Machine bulletproof patch
-- Adds duplicate-scan protection for scheduled Netlify scans.

alter table xau_smart_money_scans add column if not exists scan_key text;
create unique index if not exists xau_smm_scans_scan_key_unique on xau_smart_money_scans(scan_key) where scan_key is not null;
