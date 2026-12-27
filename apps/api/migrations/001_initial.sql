CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE campaigns (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  state TEXT NOT NULL DEFAULT 'upcoming' CHECK (state IN ('upcoming', 'active', 'ended')),
  prize_amount INTEGER NOT NULL DEFAULT 300 CHECK (prize_amount = 300),
  winner_count SMALLINT NOT NULL DEFAULT 1 CHECK (winner_count = 1),
  scheduled_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  introduction TEXT NOT NULL DEFAULT 'Take part in the Campus 300 ETB Challenge.',
  ended_announcement TEXT NOT NULL DEFAULT 'This challenge has ended. Results will be announced at the relaunch.',
  opened_criteria_snapshot JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((state <> 'active') OR (started_at IS NOT NULL AND ends_at = started_at + interval '72 hours'))
);

CREATE TABLE campaign_events (
  id BIGSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('scheduled', 'opened', 'ended_deadline', 'ended_early')),
  previous_state TEXT NOT NULL CHECK (previous_state IN ('upcoming', 'active', 'ended')),
  next_state TEXT NOT NULL CHECK (next_state IN ('upcoming', 'active', 'ended')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE campaign_questions (
  id SMALLSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL DEFAULT 1 REFERENCES campaigns(id),
  position SMALLINT NOT NULL CHECK (position BETWEEN 1 AND 5),
  kind TEXT NOT NULL CHECK (kind IN ('service', 'logic')),
  question_text TEXT,
  private_criteria JSONB,
  explanation TEXT,
  approved BOOLEAN NOT NULL DEFAULT false,
  frozen_criteria JSONB,
  UNIQUE (campaign_id, position)
);

INSERT INTO campaigns (id) VALUES (1);
INSERT INTO campaign_questions (position, kind, question_text, private_criteria, explanation, approved)
VALUES
  (1, 'service', 'What upcoming Campus service do you think may be introduced? (Guess 1 of 3.)', NULL, NULL, false),
  (2, 'service', 'What upcoming Campus service do you think may be introduced? (Guess 2 of 3.)', NULL, NULL, false),
  (3, 'service', 'What upcoming Campus service do you think may be introduced? (Guess 3 of 3.)', NULL, NULL, false),
  (4, 'logic', NULL, NULL, NULL, false),
  (5, 'logic',
   'A bag contains 3 red balls, 3 blue balls, and 3 green balls. Without looking, what is the minimum number of balls you must take to guarantee that at least two balls have the same color?',
   '["4"]'::jsonb,
   'There are three colors; taking four balls guarantees a repeated color by the pigeonhole principle.',
   true);

CREATE TABLE participants (
  id BIGSERIAL PRIMARY KEY,
  telegram_user_id BIGINT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  telegram_username TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  participant_id BIGINT NOT NULL REFERENCES participants(id),
  entry_code TEXT NOT NULL UNIQUE,
  agreement_text TEXT NOT NULL CHECK (agreement_text = 'I have read and agree with the campaign rules.'),
  agreement_accepted_at TIMESTAMPTZ NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, participant_id)
);
CREATE SEQUENCE entry_number_seq START WITH 1;

CREATE TABLE submission_notifications (
  submission_id UUID PRIMARY KEY REFERENCES submissions(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE submission_answers (
  submission_id UUID NOT NULL REFERENCES submissions(id),
  question_id SMALLINT NOT NULL REFERENCES campaign_questions(id),
  answer TEXT NOT NULL CHECK (length(answer) BETWEEN 1 AND 500),
  PRIMARY KEY (submission_id, question_id)
);

CREATE FUNCTION reject_immutable_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER submissions_immutable BEFORE UPDATE OR DELETE ON submissions
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_mutation();
CREATE TRIGGER submission_answers_immutable BEFORE UPDATE OR DELETE ON submission_answers
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_mutation();

CREATE TABLE score_reviews (
  id BIGSERIAL PRIMARY KEY,
  submission_id UUID NOT NULL REFERENCES submissions(id),
  question_id SMALLINT NOT NULL REFERENCES campaign_questions(id),
  score SMALLINT NOT NULL CHECK (score IN (0, 1)),
  notes TEXT NOT NULL DEFAULT '',
  reviewer_telegram_id BIGINT NOT NULL,
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX score_reviews_latest_idx ON score_reviews (submission_id, question_id, reviewed_at DESC, id DESC);

CREATE TABLE membership_baselines (
  id BIGSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  telegram_user_id BIGINT NOT NULL,
  was_member BOOLEAN NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, telegram_user_id)
);

CREATE TABLE membership_events (
  id BIGSERIAL PRIMARY KEY,
  telegram_user_id BIGINT NOT NULL,
  old_status TEXT,
  new_status TEXT NOT NULL,
  new_is_member BOOLEAN,
  invite_link TEXT,
  is_campaign_invite BOOLEAN NOT NULL DEFAULT false,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX membership_events_user_idx ON membership_events (telegram_user_id, observed_at DESC);

CREATE TABLE campaign_invite_links (
  id BIGSERIAL PRIMARY KEY,
  invite_link TEXT NOT NULL UNIQUE,
  created_by BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE TABLE tie_decisions (
  id BIGSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  method TEXT NOT NULL CHECK (method IN ('additional_question', 'unanimous_split')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'resolved')),
  additional_question TEXT,
  result JSONB,
  decision_note TEXT,
  created_by BIGINT NOT NULL,
  resolved_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE tie_decision_participants (
  decision_id BIGINT NOT NULL REFERENCES tie_decisions(id),
  participant_id BIGINT NOT NULL REFERENCES participants(id),
  agreed_to_split BOOLEAN,
  agreed_at TIMESTAMPTZ,
  additional_answer TEXT,
  answer_submitted_at TIMESTAMPTZ,
  answer_score SMALLINT CHECK (answer_score IN (0, 1)),
  PRIMARY KEY (decision_id, participant_id),
  CHECK ((agreed_to_split IS TRUE) = (agreed_at IS NOT NULL)),
  CHECK ((additional_answer IS NULL) = (answer_submitted_at IS NULL)),
  CHECK (answer_score IS NULL OR answer_submitted_at IS NOT NULL)
);

CREATE FUNCTION reject_tie_answer_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.answer_submitted_at IS NOT NULL AND
     (NEW.additional_answer IS DISTINCT FROM OLD.additional_answer OR NEW.answer_submitted_at IS DISTINCT FROM OLD.answer_submitted_at) THEN
    RAISE EXCEPTION 'Submitted tie answers are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tie_answers_immutable BEFORE UPDATE ON tie_decision_participants
  FOR EACH ROW EXECUTE FUNCTION reject_tie_answer_mutation();

CREATE TABLE winner_selections (
  id BIGSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  participant_id BIGINT NOT NULL REFERENCES participants(id),
  method TEXT NOT NULL CHECK (method IN ('highest_score', 'additional_question', 'unanimous_split')),
  tie_decision_id BIGINT REFERENCES tie_decisions(id),
  selected_by BIGINT NOT NULL,
  selected_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE rewards (
  id BIGSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  participant_id BIGINT NOT NULL REFERENCES participants(id),
  amount_etb NUMERIC(12,6) NOT NULL CHECK (amount_etb > 0),
  payee TEXT NOT NULL,
  paid_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'cancelled')),
  reference TEXT,
  recorded_by BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE retention_reviews (
  id BIGSERIAL PRIMARY KEY,
  campaign_id SMALLINT NOT NULL REFERENCES campaigns(id),
  reviewed_by BIGINT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('retain', 'preserve_financial_or_legal_records', 'approved_manual_review')),
  notes TEXT NOT NULL,
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE admin_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  admin_telegram_id BIGINT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX admin_audit_logs_created_idx ON admin_audit_logs (created_at DESC);

CREATE TABLE schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
