import assert from "node:assert/strict";
import test from "node:test";
import {
  allQuestionsApproved,
  campaignEnd,
  campaignTransition,
  logicQuestionTwo,
  logicQuestionTwoCriteria,
  MINIMUM_QUALIFYING_SCORE,
  isQualifiedScore,
  publicQuestionText,
  resolveAdditionalQuestionScores
} from "../src/campaign.js";

const readyQuestions = Array.from({ length: 5 }, () => ({
  question_text: "Question?",
  private_criteria: ["approved answer"],
  approved: true
}));

test("campaign cannot open before schedule or while any question is incomplete", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  assert.equal(campaignTransition({
    state: "upcoming", scheduledAt: new Date(now.getTime() + 1), endsAt: null, now, questionsReady: true
  }), "none");
  assert.equal(allQuestionsApproved(readyQuestions.slice(0, 4)), false);
  assert.equal(campaignTransition({
    state: "upcoming", scheduledAt: new Date(now.getTime() - 1), endsAt: null, now, questionsReady: false
  }), "none");
});

test("opening requires five approved question criteria and ends exactly 72 hours later", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  assert.equal(allQuestionsApproved(readyQuestions), true);
  assert.equal(campaignTransition({
    state: "upcoming", scheduledAt: now, endsAt: null, now, questionsReady: true
  }), "open");
  assert.equal(campaignEnd(now).toISOString(), "2026-01-04T12:00:00.000Z");
});

test("campaign ends at the exact deadline and not before it", () => {
  const endsAt = new Date("2026-01-04T12:00:00Z");
  assert.equal(campaignTransition({
    state: "active", scheduledAt: null, endsAt, now: new Date(endsAt.getTime() - 1), questionsReady: true
  }), "none");
  assert.equal(campaignTransition({
    state: "active", scheduledAt: null, endsAt, now: endsAt, questionsReady: true
  }), "end");
});

test("additional tie-break results either select one winner or carry the still-tied group forward", () => {
  assert.deepEqual(resolveAdditionalQuestionScores([
    { participantId: 1, score: 0 }, { participantId: 2, score: 0 }
  ]), { outcome: "no_unique_winner", winners: [], nextTieParticipants: [1, 2] });
  assert.deepEqual(resolveAdditionalQuestionScores([
    { participantId: 1, score: 1 }, { participantId: 2, score: 1 }, { participantId: 3, score: 0 }
  ]), { outcome: "no_unique_winner", winners: [], nextTieParticipants: [1, 2] });
  assert.deepEqual(resolveAdditionalQuestionScores([
    { participantId: 1, score: 1 }, { participantId: 2, score: 0 }
  ]), { outcome: "winner_selected", winners: [1], nextTieParticipants: [] });
});

test("public service prompts do not expose configured prompts and logic question two stays exact", () => {
  assert.match(publicQuestionText(1, "private service name") ?? "", /Guess 1 of 3/);
  assert.doesNotMatch(publicQuestionText(2, "private feature") ?? "", /private feature/i);
  assert.equal(publicQuestionText(5, "edited question"), logicQuestionTwo);
  assert.match(logicQuestionTwo, /ETB 1,200/);
  assert.match(logicQuestionTwo, /How much money should C receive in total\? Show how you calculate your answer\./);
  assert.equal(logicQuestionTwoCriteria, "ETB 240; includes ETB 200 returned contribution plus ETB 40 profit share.");
});


test("minimum qualifying score is enforced at 3 out of 5", () => {
  assert.equal(MINIMUM_QUALIFYING_SCORE, 3);
  assert.equal(isQualifiedScore(0), false);
  assert.equal(isQualifiedScore(2), false);
  assert.equal(isQualifiedScore(3), true);
  assert.equal(isQualifiedScore(5), true);
  assert.equal(isQualifiedScore(3.5), false);
});
