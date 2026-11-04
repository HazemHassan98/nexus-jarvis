-- Extractions can come from decisions too (e.g. "X has not yet been implemented" written in a decision).
ALTER TABLE extraction ADD COLUMN decision_id uuid REFERENCES decision(id) ON DELETE CASCADE;
ALTER TABLE extraction DROP CONSTRAINT extraction_check;
ALTER TABLE extraction ADD CONSTRAINT extraction_one_source CHECK (num_nonnulls(source_record_id, inbox_item_id, note_id, decision_id) = 1);
DROP INDEX extraction_dedupe;
CREATE UNIQUE INDEX extraction_dedupe ON extraction (rule_id, coalesce(source_record_id, inbox_item_id, note_id, decision_id), coalesce(span_start, -1));
