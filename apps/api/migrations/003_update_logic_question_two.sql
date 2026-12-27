DO $$
BEGIN
  IF (SELECT state FROM campaigns WHERE id = 1) <> 'upcoming' THEN
    RAISE EXCEPTION 'Question 5 can only be updated before the campaign opens';
  END IF;

  UPDATE campaign_questions
  SET question_text = 'Three friends invest money to buy a machine:

- A contributes ETB 500.
- B contributes ETB 300.
- C contributes ETB 200.

They sell the machine for ETB 1,200.

Their agreement is:
1. Each person first gets back their original contribution.
2. The remaining profit is divided in proportion to their original contributions.

How much money should C receive in total? Show how you calculate your answer.',
      private_criteria = '["ETB 240; includes ETB 200 returned contribution plus ETB 40 profit share."]'::jsonb,
      explanation = 'Total contributions are ETB 1,000. The machine sells for ETB 1,200, so the profit is ETB 200. C contributed 20% of the total investment (200 / 1,000), so C receives 20% of the profit: ETB 40. Add C''s original ETB 200 contribution back: ETB 240 total.',
      approved = TRUE
  WHERE campaign_id = 1 AND position = 5;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Question 5 was not found';
  END IF;
END $$;
