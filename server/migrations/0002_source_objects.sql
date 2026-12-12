CREATE TABLE IF NOT EXISTS source_objects (
  object_key TEXT PRIMARY KEY,
  content_type TEXT,
  size_bytes INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  custom_metadata TEXT
);

CREATE TABLE IF NOT EXISTS source_object_chunks (
  object_key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (object_key, chunk_index),
  FOREIGN KEY (object_key) REFERENCES source_objects(object_key) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_source_object_chunks_key
  ON source_object_chunks(object_key, chunk_index);
