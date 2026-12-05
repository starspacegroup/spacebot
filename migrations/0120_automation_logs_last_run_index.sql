-- The automations list shows each automation's last run: MAX(id) per automation. Without this
-- index that read every log row the server ever wrote, on each load of the list.
CREATE INDEX IF NOT EXISTS idx_automation_logs_automation_id_id ON automation_logs(automation_id, id);
