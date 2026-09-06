ALTER TABLE campaigns
ADD COLUMN IF NOT EXISTS include_inactive_contacts boolean NOT NULL DEFAULT false;