ALTER TABLE participants ADD COLUMN personal_data_removed_at TIMESTAMPTZ;
UPDATE campaigns SET introduction = 'Three new services are coming to Campus. Guess what they are and answer two logic questions for a chance to win 300 ETB.'
WHERE id = 1 AND introduction = 'Take part in the Campus 300 ETB Challenge.';
