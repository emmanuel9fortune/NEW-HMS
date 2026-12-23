ALTER TABLE app_notifications
  ADD COLUMN target_permissions TEXT[] NOT NULL DEFAULT ARRAY['*']::text[];

CREATE INDEX app_notifications_target_permissions_idx
  ON app_notifications USING GIN (target_permissions);
