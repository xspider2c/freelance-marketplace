-- Exercise 5: Project workspace, messaging, submissions, lifecycle and reviews
-- Run against an existing database created from database/schema.sql.

ALTER TYPE project_status ADD VALUE IF NOT EXISTS 'submitted';
ALTER TYPE project_status ADD VALUE IF NOT EXISTS 'revision_requested';

CREATE TABLE IF NOT EXISTS project_messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  recipient_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  content TEXT NOT NULL CHECK (char_length(trim(content)) BETWEEN 1 AND 5000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ,
  CONSTRAINT chk_message_participants CHECK (sender_id <> recipient_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_project_created ON project_messages(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_recipient_unread ON project_messages(recipient_id, project_id) WHERE read_at IS NULL;

CREATE TABLE IF NOT EXISTS project_submissions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  freelancer_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version > 0),
  title VARCHAR(200) NOT NULL,
  description TEXT NOT NULL,
  deliverable_url VARCHAR(1000),
  status VARCHAR(30) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'revision_requested', 'superseded')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  UNIQUE(project_id, version)
);
CREATE INDEX IF NOT EXISTS idx_submissions_project ON project_submissions(project_id, version DESC);

CREATE TABLE IF NOT EXISTS submission_revisions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  submission_id BIGINT NOT NULL REFERENCES project_submissions(id) ON DELETE RESTRICT,
  employer_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  description TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 5000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_revisions_submission ON submission_revisions(submission_id, created_at);

CREATE TABLE IF NOT EXISTS project_reviews (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  reviewer_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewee_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL CHECK (char_length(trim(comment)) BETWEEN 1 AND 3000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_review_per_user_project UNIQUE(project_id, reviewer_id),
  CONSTRAINT chk_review_different_users CHECK (reviewer_id <> reviewee_id)
);
CREATE INDEX IF NOT EXISTS idx_reviews_reviewee ON project_reviews(reviewee_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  content TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, created_at DESC) WHERE is_read = false;

-- Enforce the full lifecycle in the database as well as in the API.
CREATE OR REPLACE FUNCTION fn_project_status_rules() RETURNS trigger AS $$
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF NOT (
    (OLD.status = 'draft' AND NEW.status IN ('open','cancelled')) OR
    (OLD.status = 'open' AND NEW.status IN ('in_progress','cancelled','draft')) OR
    (OLD.status = 'in_progress' AND NEW.status IN ('submitted','cancelled')) OR
    (OLD.status = 'submitted' AND NEW.status IN ('revision_requested','completed')) OR
    (OLD.status = 'revision_requested' AND NEW.status = 'submitted')
  ) THEN
    RAISE EXCEPTION 'Invalid project status transition % -> %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- Validate message participants: only the employer and accepted freelancer can communicate.
CREATE OR REPLACE FUNCTION fn_project_message_participants() RETURNS trigger AS $$
DECLARE employer BIGINT; freelancer BIGINT;
BEGIN
  SELECT p.employer_id, pr.freelancer_id INTO employer, freelancer
  FROM projects p JOIN proposals pr ON pr.project_id = p.id AND pr.status = 'accepted'
  WHERE p.id = NEW.project_id;
  IF employer IS NULL OR NOT (
    (NEW.sender_id = employer AND NEW.recipient_id = freelancer) OR
    (NEW.sender_id = freelancer AND NEW.recipient_id = employer)
  ) THEN RAISE EXCEPTION 'Message participants are not authorized for this project'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_project_message_participants ON project_messages;
CREATE TRIGGER trg_project_message_participants BEFORE INSERT ON project_messages
FOR EACH ROW EXECUTE FUNCTION fn_project_message_participants();
