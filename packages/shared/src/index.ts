import { z } from "zod";

export const agreementText = "I have read and agree with the campaign rules.";
export const challengeQuestions = [
  { position: 1, kind: "service" },
  { position: 2, kind: "service" },
  { position: 3, kind: "service" },
  { position: 4, kind: "logic" },
  { position: 5, kind: "logic" }
] as const;

const answerSchema = z.string().trim().min(1).max(500);

export const submissionSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(5).max(32),
  telegramUsername: z.string().trim().regex(/^@?[A-Za-z0-9_]{5,32}$/),
  answers: z.tuple([answerSchema, answerSchema, answerSchema, answerSchema, answerSchema]),
  agreement: z.literal(agreementText)
}).strict();

export const campaignUpdateSchema = z.object({
  scheduledAt: z.string().datetime().nullable().optional(),
  endedAnnouncement: z.string().trim().max(2000).optional(),
  introduction: z.string().trim().max(3000).optional()
}).strict();

export const questionUpdateSchema = z.object({
  questionText: z.string().trim().min(1).max(1000),
  privateCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
  explanation: z.string().trim().max(2000).optional(),
  approved: z.literal(true)
}).strict();

export const scoreUpdateSchema = z.object({
  score: z.union([z.literal(0), z.literal(1)]),
  notes: z.string().trim().max(2000).default("")
}).strict();

export const tieDecisionSchema = z.object({
  method: z.enum(["additional_question", "unanimous_split"]).default("additional_question"),
  participantIds: z.array(z.number().int().positive().safe()).min(2).refine((ids) => new Set(ids).size === ids.length),
  additionalQuestion: z.string().trim().min(1).max(1000).optional()
}).strict().superRefine((value, context) => {
  if (value.method === "additional_question" && !value.additionalQuestion) {
    context.addIssue({ code: "custom", path: ["additionalQuestion"], message: "Required for an additional-question tie-breaker" });
  }
  if (value.method === "unanimous_split" && value.additionalQuestion) {
    context.addIssue({ code: "custom", path: ["additionalQuestion"], message: "Not used for a unanimous split" });
  }
});

export const tieResolutionSchema = z.object({
  participants: z.array(z.object({
    participantId: z.number().int().positive().safe(),
    score: z.union([z.literal(0), z.literal(1)]).optional()
  }).strict()).min(2)
}).strict();

export const tieAnswerSchema = z.object({
  answer: z.string().trim().min(1).max(500)
}).strict();

export const rewardSchema = z.object({
  participantId: z.number().int().positive().safe(),
  amountEtb: z.number().min(0.000001).max(300)
    .refine((amount) => Number.isInteger(amount * 1_000_000), "Amount must use ETB precision up to six decimal places"),
  payee: z.string().trim().min(1).max(200),
  status: z.enum(["pending", "paid", "cancelled"]),
  reference: z.string().trim().max(200).optional(),
  paidAt: z.string().datetime().optional()
}).strict().superRefine((value, context) => {
  if (value.status === "paid" && !value.paidAt) {
    context.addIssue({ code: "custom", path: ["paidAt"], message: "Payment time is required for paid rewards" });
  }
});

export const retentionReviewSchema = z.object({
  outcome: z.enum(["retain", "preserve_financial_or_legal_records", "approved_manual_review"]),
  notes: z.string().trim().min(1).max(2000)
}).strict();

export const winnerSelectionSchema = z.object({
  participantId: z.number().int().positive().safe()
}).strict();

export type SubmissionInput = z.infer<typeof submissionSchema>;
export type CampaignUpdate = z.infer<typeof campaignUpdateSchema>;
export type QuestionUpdate = z.infer<typeof questionUpdateSchema>;
export type ScoreUpdate = z.infer<typeof scoreUpdateSchema>;
