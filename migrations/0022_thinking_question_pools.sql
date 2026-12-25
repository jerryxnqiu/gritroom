-- Existing versions remain shared general-practice items.
-- New generated items can be scoped to an archive and reserved for weak-spot practice.
ALTER TABLE practice_questions ADD COLUMN exam_goal TEXT
  CHECK (exam_goal IS NULL OR exam_goal IN ('selective', 'oc'));
ALTER TABLE practice_questions ADD COLUMN practice_pool TEXT NOT NULL DEFAULT 'general'
  CHECK (practice_pool IN ('general', 'focus'));
