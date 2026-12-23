CREATE TABLE app_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type VARCHAR(80) NOT NULL,
  title VARCHAR(180) NOT NULL,
  message VARCHAR(500) NOT NULL,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  actor_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  entity_type VARCHAR(80) NOT NULL,
  entity_id VARCHAR(120),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX app_notifications_created_idx ON app_notifications(created_at DESC);

CREATE TABLE staff_notification_reads (
  notification_id UUID NOT NULL REFERENCES app_notifications(id) ON DELETE CASCADE,
  staff_id UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, staff_id)
);

CREATE INDEX staff_notification_reads_staff_idx ON staff_notification_reads(staff_id, read_at DESC);
