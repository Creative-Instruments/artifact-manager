ALTER TABLE settings
ADD COLUMN noindex_enabled INTEGER NOT NULL DEFAULT 0 CHECK (noindex_enabled IN (0, 1));
