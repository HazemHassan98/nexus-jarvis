DELETE FROM extraction WHERE decision_id IS NOT NULL;
DROP INDEX extraction_dedupe;
ALTER TABLE extraction DROP CONSTRAINT extraction_one_source;
ALTER TABLE extraction DROP COLUMN decision_id;
ALTER TABLE extraction ADD CONSTRAINT extraction_check CHECK (num_nonnulls(source_record_id, inbox_item_id, note_id) = 1);
CREATE UNIQUE INDEX extraction_dedupe ON extraction (rule_id, coalesce(source_record_id, inbox_item_id, note_id), coalesce(span_start, -1));
