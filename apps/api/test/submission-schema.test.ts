import assert from "node:assert/strict";
import test from "node:test";
import { agreementText, rewardSchema, submissionSchema, tieDecisionSchema, tieResolutionSchema } from "@challenge/shared";

const validSubmission = {
  fullName: "Ada Lovelace",
  phone: "+251911000000",
  telegramUsername: "@ada_l",
  answers: ["one", "two", "three", "four", "five"],
  agreement: agreementText
};

test("submission requires exact agreement and five nonempty answers", () => {
  assert.equal(submissionSchema.safeParse(validSubmission).success, true);
  assert.equal(submissionSchema.safeParse({ ...validSubmission, agreement: "I agree" }).success, false);
  assert.equal(submissionSchema.safeParse({ ...validSubmission, answers: ["one", "", "three", "four", "five"] }).success, false);
  assert.equal(submissionSchema.safeParse({ ...validSubmission, email: "not-collected@example.com" }).success, false);
});

test("winner tie and reward validation prevents incomplete or over-budget decisions", () => {
  assert.equal(tieDecisionSchema.safeParse({
    method: "unanimous_split", participantIds: [1, 2]
  }).success, true);
  assert.equal(tieDecisionSchema.safeParse({
    method: "additional_question", participantIds: [1, 1], additionalQuestion: "Question?"
  }).success, false);
  assert.equal(tieResolutionSchema.safeParse({
    participants: [{ participantId: 1, score: 1 }, { participantId: 2, score: 0 }]
  }).success, true);
  assert.equal(rewardSchema.safeParse({
    participantId: 1, amountEtb: 300.01, payee: "Winner", status: "paid", paidAt: new Date().toISOString()
  }).success, false);
  assert.equal(rewardSchema.safeParse({
    participantId: 1, amountEtb: 42.857142, payee: "Winner", status: "pending"
  }).success, true);
  assert.equal(rewardSchema.safeParse({
    participantId: 1, amountEtb: 0.0000001, payee: "Winner", status: "pending"
  }).success, false);
});
