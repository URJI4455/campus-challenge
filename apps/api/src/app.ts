import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { FastifyError } from "@fastify/error";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import helmet from "@fastify/helmet";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  agreementText,
  campaignUpdateSchema,
  questionUpdateSchema,
  retentionReviewSchema,
  rewardSchema,
  scoreUpdateSchema,
  submissionSchema,
  tieAnswerSchema,
  tieDecisionSchema,
  tieResolutionSchema,
  winnerSelectionSchema
} from "@challenge/shared";
import { adminIds, config } from "./config.js";
import { pool, withTransaction } from "./db.js";
import { checkChannelMembership, sendEntryConfirmation, telegramApi, verifyTelegramInitData, type TelegramIdentity } from "./telegram.js";
import { allQuestionsApproved, campaignTransition, logicQuestionTwo, logicQuestionTwoCriteria, publicQuestionText, resolveAdditionalQuestionScores } from "./campaign.js";

type AuthenticatedRequest = FastifyRequest & { telegramUser?: TelegramIdentity };
const MINIMUM_QUALIFYING_SCORE = 3;
const rules = [
  "The challenge is open to eligible participants who are members of the official Campus Telegram channel.",
  "Participants must join the channel before submitting. Membership is verified by the campaign server.",
  "Each Telegram account may submit one entry only.",
  "An entry requires a full name, phone number, and Telegram username.",
  "Each entry contains five required short-answer questions.",
  "Each question is worth one point, giving a maximum score of five points.",
  "Participants must score at least 3 out of 5 points to be eligible to win the prize.",
  "The challenge runs for exactly 72 hours from its actual opening time, unless ended early by the campaign administrator.",
  "Entries are accepted only while the campaign is active. Submissions close automatically when the campaign ends.",
  "Participants must read and agree to these rules before submitting.",
  "The 300 ETB prize goes to the eligible participant with the highest score, provided they meet the minimum score of 3 out of 5.",
  "If multiple eligible participants share the highest score, an additional question is the default tie-breaking method. Further questions may be used if necessary until a unique winner is determined.",
  "Alternatively, the prize may be divided equally among tied participants, but only if every tied participant explicitly agrees.",
  "Answers and the winner will be announced on the official Campus Telegram channel on Campus's official relaunch day. The 300 ETB prize will be awarded that same day.",
  "Information provided by participants will be used to administer the challenge and contact participants about their entries and the prize. Personal contact details will not be published publicly."
];

function authHeader(request: FastifyRequest): string | undefined {
  const value = request.headers["x-telegram-init-data"];
  return typeof value === "string" ? value : undefined;
}

async function authenticate(request: AuthenticatedRequest, reply: FastifyReply): Promise<void> {
  const initData = authHeader(request);
  if (!initData) {
    await reply.code(401).send({ error: "Telegram authentication is required" });
    return;
  }
  try {
    request.telegramUser = verifyTelegramInitData(initData);
  } catch {
    await reply.code(401).send({ error: "Telegram authentication is invalid or expired" });
  }
}

async function requireAdmin(request: AuthenticatedRequest, reply: FastifyReply): Promise<void> {
  await authenticate(request, reply);
  if (reply.sent) return;
  if (!adminIds.has(String(request.telegramUser?.id))) {
    await reply.code(403).send({ error: "Administrator access is required" });
  }
}

async function writeAudit(adminId: number, action: string, entityType: string, entityId: string | null, details: unknown) {
  await pool.query(
    "INSERT INTO admin_audit_logs (admin_telegram_id, action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4, $5)",
    [adminId, action, entityType, entityId, JSON.stringify(details)]
  );
}

async function ensureCampaignState(client: import("pg").PoolClient) {
  await client.query("SELECT id FROM campaigns WHERE id = 1 FOR UPDATE");
  let { rows: [campaign] } = await client.query("SELECT * FROM campaigns WHERE id = 1");
  const activeQuestions = campaign.state === "upcoming" && campaign.scheduled_at &&
      new Date(campaign.scheduled_at).getTime() <= Date.now()
    ? await client.query(
      "SELECT position, question_text, private_criteria, approved FROM campaign_questions WHERE campaign_id = 1 ORDER BY position"
    )
    : null;
  const ready = activeQuestions ? allQuestionsApproved(activeQuestions.rows) : false;
  const transition = campaignTransition({
    state: campaign.state,
    scheduledAt: campaign.scheduled_at ? new Date(campaign.scheduled_at) : null,
    endsAt: campaign.ends_at ? new Date(campaign.ends_at) : null,
    now: new Date(),
    questionsReady: ready
  });
  if (transition === "end") {
    await client.query("UPDATE campaigns SET state = 'ended', ended_at = ends_at, updated_at = now() WHERE id = 1");
    await client.query(
      `INSERT INTO campaign_events (campaign_id, event_type, previous_state, next_state, details)
       VALUES (1, 'ended_deadline', 'active', 'ended', '{"cause":"72-hour deadline"}'::jsonb)`
    );
  } else if (transition === "open") {
    await client.query("UPDATE campaign_questions SET frozen_criteria = private_criteria WHERE campaign_id = 1");
    const { rows: [opened] } = await client.query(
      `UPDATE campaigns SET state = 'active', started_at = now(), ends_at = now() + interval '72 hours',
        opened_criteria_snapshot = (SELECT jsonb_agg(jsonb_build_object('position', position, 'question', question_text,
          'criteria', private_criteria, 'approved', approved) ORDER BY position) FROM campaign_questions WHERE campaign_id = 1),
        updated_at = now() WHERE id = 1 RETURNING started_at, ends_at`
    );
    await client.query(
      `INSERT INTO campaign_events (campaign_id, event_type, previous_state, next_state, details)
       VALUES (1, 'opened', 'upcoming', 'active', $1)`,
      [JSON.stringify({ startedAt: opened.started_at, endsAt: opened.ends_at })]
    );
  }
  ({ rows: [campaign] } = await client.query("SELECT * FROM campaigns WHERE id = 1"));
  return campaign as Record<string, unknown>;
}

async function getCampaign() {
  return withTransaction((client) => ensureCampaignState(client));
}

function scoreRowsSql(whereClause = "") {
  return `WITH latest AS (
    SELECT DISTINCT ON (sr.submission_id, sr.question_id) sr.submission_id, sr.question_id, sr.score
    FROM score_reviews sr ORDER BY sr.submission_id, sr.question_id, sr.reviewed_at DESC, sr.id DESC
  ), totals AS (
    SELECT s.id AS submission_id, s.entry_code, s.submitted_at, p.id AS participant_id,
      p.full_name, p.telegram_username, COALESCE(SUM(l.score), 0)::int AS total_score,
      (COALESCE(SUM(l.score), 0)::int >= ${MINIMUM_QUALIFYING_SCORE}) AS qualified,
      COUNT(l.score)::int AS reviewed_questions
    FROM submissions s JOIN participants p ON p.id = s.participant_id
    LEFT JOIN latest l ON l.submission_id = s.id
    ${whereClause}
    GROUP BY s.id, p.id
  ) SELECT * FROM totals`;
}

export async function buildApp() {
  const app = Fastify({
    logger: config.NODE_ENV !== "test",
    bodyLimit: 32 * 1024,
    trustProxy: config.NODE_ENV === "production"
  });
  const allowedOrigins = new Set([config.MINI_APP_URL, config.PUBLIC_APP_URL]);
  await app.register(cors, { origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)), credentials: false });
  await app.register(helmet, {
    ...(config.NODE_ENV === "production" ? {} : { hsts: false }),
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"]
      }
    }
  });
  await app.register(rateLimit, { max: 60, timeWindow: "1 minute" });
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error.validation) return reply.code(400).send({ error: "Request validation failed" });
    app.log.error(error);
    return reply.code(500).send({ error: "An unexpected server error occurred" });
  });

  app.get("/api/health", async (_request, reply) => {
    await pool.query("SELECT 1");
    return reply.send({ status: "ok" });
  });

  app.get("/api/campaign", async (_request, reply) => {
    const campaign = await getCampaign();
    const { rows: questions } = await pool.query(
      "SELECT position, question_text FROM campaign_questions WHERE campaign_id = 1 ORDER BY position"
    );
    const { rows: readiness } = await pool.query(
      "SELECT position, question_text, private_criteria, approved FROM campaign_questions WHERE campaign_id = 1 ORDER BY position"
    );
    const state = campaign.state === "upcoming" && campaign.scheduled_at &&
      new Date(campaign.scheduled_at as string).getTime() <= Date.now()
      ? "upcoming" : campaign.state;
    const openingPendingReview = state === "upcoming" && Boolean(campaign.scheduled_at) &&
      new Date(campaign.scheduled_at as string).getTime() <= Date.now() && !allQuestionsApproved(readiness);
    return reply.send({
      state,
      openingPendingReview,
      prizeAmount: campaign.prize_amount,
      winnerCount: campaign.winner_count,
      scheduledAt: campaign.scheduled_at,
      startedAt: campaign.started_at,
      endsAt: campaign.ends_at,
      serverTime: new Date().toISOString(),
      introduction: campaign.introduction,
      endedAnnouncement: campaign.ended_announcement,
      questions: state === "active" ? questions.map((question) => ({
        position: question.position,
        question_text: publicQuestionText(question.position, question.question_text)
      })) : [],
      rules
    });
  });

  app.get("/api/participants/me", { preHandler: authenticate }, async (request: AuthenticatedRequest, reply) => {
    const identity = request.telegramUser!;
    const campaign = await getCampaign();
    const existing = await pool.query(
      `SELECT s.entry_code, s.submitted_at, n.status AS notification_status FROM submissions s
       JOIN participants p ON p.id = s.participant_id LEFT JOIN submission_notifications n ON n.submission_id = s.id
       WHERE s.campaign_id = 1 AND p.telegram_user_id = $1`,
      [identity.id]
    );
    const { rows: [pendingTie] } = await pool.query(
      `SELECT td.id, td.method, td.additional_question, tdp.additional_answer FROM tie_decisions td
       JOIN tie_decision_participants tdp ON tdp.decision_id = td.id
       JOIN participants p ON p.id = tdp.participant_id
       WHERE td.campaign_id = 1 AND td.status = 'pending' AND td.method = 'unanimous_split'
         AND p.telegram_user_id = $1 AND tdp.agreed_to_split IS DISTINCT FROM true
       UNION ALL
       SELECT td.id, td.method, td.additional_question, tdp.additional_answer FROM tie_decisions td
       JOIN tie_decision_participants tdp ON tdp.decision_id = td.id
       JOIN participants p ON p.id = tdp.participant_id
       WHERE td.campaign_id = 1 AND td.status = 'pending' AND td.method = 'additional_question'
         AND p.telegram_user_id = $1 AND tdp.answer_submitted_at IS NULL
       LIMIT 1`,
      [identity.id]
    );
    let member = false;
    if (config.TELEGRAM_CHANNEL_ID) {
      try {
        member = await checkChannelMembership(identity.id);
      } catch {
        return reply.code(503).send({ error: "Channel membership could not be verified. Please try again." });
      }
    }
    if (campaign.state === "upcoming") {
      await withTransaction(async (client) => {
        const { rows: [currentCampaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
        if (currentCampaign.state === "upcoming") {
          await client.query(
            `INSERT INTO membership_baselines (campaign_id, telegram_user_id, was_member)
             VALUES (1, $1, $2)
             ON CONFLICT (campaign_id, telegram_user_id) DO UPDATE
             SET was_member = EXCLUDED.was_member, recorded_at = now()`,
            [identity.id, member]
          );
        }
      });
    }
    return reply.send({ campaignState: campaign.state, isMember: member, joinUrl: config.TELEGRAM_CHANNEL_URL,
      entry: existing.rows[0] ?? null, pendingTieDecision: pendingTie ?? null });
  });

  app.post("/api/submissions", {
    preHandler: authenticate,
    config: { rateLimit: { max: 5, timeWindow: "1 hour" } }
  }, async (request: AuthenticatedRequest, reply) => {
    const parsed = submissionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Check all required fields and answers" });
    const identity = request.telegramUser!;
    if (!config.TELEGRAM_CHANNEL_ID) return reply.code(503).send({ error: "Channel membership verification is not configured" });
    let member: boolean;
    try {
      member = await checkChannelMembership(identity.id);
    } catch {
      return reply.code(503).send({ error: "Channel membership could not be verified. Please try again." });
    }
    if (!member) return reply.code(403).send({ error: "Join the campaign channel before submitting", joinUrl: config.TELEGRAM_CHANNEL_URL });

    const input = parsed.data;
    let entry: { id: string; entry_code: string; submitted_at: Date };
    try {
      entry = await withTransaction(async (client) => {
        const campaign = await ensureCampaignState(client);
        if (campaign.state !== "active") throw new Error(campaign.state === "ended" ? "CAMPAIGN_ENDED" : "CAMPAIGN_NOT_OPEN");
        const existing = await client.query(
          `SELECT s.entry_code, s.submitted_at FROM submissions s JOIN participants p ON p.id = s.participant_id
           WHERE s.campaign_id = 1 AND p.telegram_user_id = $1`,
          [identity.id]
        );
        if (existing.rowCount) throw new Error("DUPLICATE_ENTRY");
        const { rows: [participant] } = await client.query(
          `INSERT INTO participants (telegram_user_id, full_name, phone, telegram_username)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (telegram_user_id) DO UPDATE SET full_name = EXCLUDED.full_name, phone = EXCLUDED.phone,
             telegram_username = EXCLUDED.telegram_username
           RETURNING id`,
          [identity.id, input.fullName, input.phone, input.telegramUsername.replace(/^@/, "")]
        );
        const { rows: [sequence] } = await client.query("SELECT nextval('entry_number_seq') AS number");
        const { rows: [clock] } = await client.query("SELECT now() AS submitted_at");
        const submittedAt = clock.submitted_at as Date;
        const year = new Intl.DateTimeFormat("en", { timeZone: config.APP_TIMEZONE, year: "numeric" }).format(submittedAt);
        const entryCode = `CC-${year}-${String(sequence.number).padStart(4, "0")}`;
        const { rows: [created] } = await client.query(
          `INSERT INTO submissions (campaign_id, participant_id, entry_code, agreement_text, agreement_accepted_at, submitted_at)
           VALUES (1, $1, $2, $3, now(), now()) RETURNING id, submitted_at`,
          [participant.id, entryCode, agreementText]
        );
        await client.query("INSERT INTO submission_notifications (submission_id) VALUES ($1)", [created.id]);
        const { rows: questions } = await client.query("SELECT id FROM campaign_questions WHERE campaign_id = 1 ORDER BY position");
        if (questions.length !== 5 || input.answers.length !== 5) throw new Error("QUESTIONS_NOT_READY");
        for (let index = 0; index < questions.length; index += 1) {
          await client.query("INSERT INTO submission_answers (submission_id, question_id, answer) VALUES ($1, $2, $3)",
            [created.id, questions[index].id, input.answers[index]]);
        }
        return { id: created.id as string, entry_code: entryCode, submitted_at: created.submitted_at as Date };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "DUPLICATE_ENTRY") return reply.code(409).send({ error: "An entry has already been submitted for this Telegram account" });
      if (message === "CAMPAIGN_NOT_OPEN") return reply.code(409).send({ error: "The campaign is not open" });
      if (message === "CAMPAIGN_ENDED") return reply.code(410).send({ error: "The campaign has ended" });
      if (message === "QUESTIONS_NOT_READY") return reply.code(503).send({ error: "Campaign questions are not ready" });
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "An entry has already been submitted for this Telegram account" });
      throw error;
    }

    let notificationStatus: "sent" | "failed" = "sent";
    try {
      await sendEntryConfirmation(identity.id, entry.entry_code);
    } catch (error) {
      notificationStatus = "failed";
      request.log.error({ entryCode: entry.entry_code }, "Submission committed but Telegram confirmation failed");
    }
    await pool.query(
      "UPDATE submission_notifications SET status = $1, updated_at = now() WHERE submission_id = $2",
      [notificationStatus, entry.id]
    );
    return reply.code(201).send({ entryCode: entry.entry_code, submittedAt: entry.submitted_at, notificationStatus,
      message: notificationStatus === "sent" ? "Entry submitted successfully." : "Entry saved; confirmation could not be sent. Use the retry option." });
  });

  app.post("/api/participants/me/notification/retry", {
    preHandler: authenticate,
    config: { rateLimit: { max: 3, timeWindow: "1 hour" } }
  }, async (request: AuthenticatedRequest, reply) => {
    const { rows: [entry] } = await pool.query(
      `SELECT s.id, s.entry_code, n.status FROM submissions s JOIN participants p ON p.id = s.participant_id
       JOIN submission_notifications n ON n.submission_id = s.id
       WHERE s.campaign_id = 1 AND p.telegram_user_id = $1`, [request.telegramUser!.id]
    );
    if (!entry) return reply.code(404).send({ error: "No entry found" });
    if (entry.status === "sent") return reply.code(409).send({ error: "The confirmation was already sent" });
    try {
      await sendEntryConfirmation(request.telegramUser!.id, entry.entry_code);
      await pool.query("UPDATE submission_notifications SET status = 'sent', updated_at = now() WHERE submission_id = $1", [entry.id]);
      return reply.send({ notificationStatus: "sent" });
    } catch {
      await pool.query("UPDATE submission_notifications SET status = 'failed', updated_at = now() WHERE submission_id = $1", [entry.id]);
      return reply.code(503).send({ error: "Confirmation could not be sent. Please retry later." });
    }
  });

  app.post("/api/telegram/webhook", async (request, reply) => {
    const providedSecret = request.headers["x-telegram-bot-api-secret-token"];
    if (!config.TELEGRAM_WEBHOOK_SECRET || providedSecret !== config.TELEGRAM_WEBHOOK_SECRET) {
      return reply.code(401).send({ error: "Invalid webhook secret" });
    }
    if (!request.body || typeof request.body !== "object") return reply.code(400).send({ error: "Invalid Telegram update" });
    const update = request.body as {
      message?: { text?: string; chat: { id: number } };
      my_chat_member?: { chat: { id: number }; from: { id: number }; old_chat_member: { status: string }; new_chat_member: { status: string } };
      chat_member?: { date: number; chat: { id: number }; old_chat_member: { status: string; is_member?: boolean }; new_chat_member: { status: string; is_member?: boolean; user: { id: number } }; invite_link?: { invite_link: string; name?: string } };
    };
    const change = update.chat_member ?? update.my_chat_member;
    if (change && String(change.chat.id) === config.TELEGRAM_CHANNEL_ID) {
      const invite = update.chat_member?.invite_link?.invite_link;
      const affectedUserId = update.chat_member?.new_chat_member.user.id;
      if (!affectedUserId) return reply.send({ ok: true });
      const knownInvite = invite ? await pool.query("SELECT 1 FROM campaign_invite_links WHERE invite_link = $1 AND revoked_at IS NULL", [invite]) : null;
      const activeStatuses = ["member", "administrator", "creator"];
      const newMember = activeStatuses.includes(change.new_chat_member.status) ||
        (change.new_chat_member.status === "restricted" && update.chat_member?.new_chat_member.is_member === true);
      const wasMember = activeStatuses.includes(change.old_chat_member.status) ||
        (change.old_chat_member.status === "restricted" && update.chat_member?.old_chat_member.is_member === true);
      await pool.query(
        `INSERT INTO membership_events (telegram_user_id, old_status, new_status, new_is_member, invite_link, is_campaign_invite, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE(to_timestamp($7::double precision), now()))`,
        [affectedUserId, change.old_chat_member.status, change.new_chat_member.status,
          change.new_chat_member.status === "restricted" ? update.chat_member?.new_chat_member.is_member ?? null : newMember,
          invite ?? null, Boolean(knownInvite?.rowCount && !wasMember && newMember), update.chat_member?.date ?? null]
      );
      return reply.send({ ok: true });
    }
    const message = update.message;
    if (message?.text) {
      const commandToken = message.text.split(/\s+/)[0] ?? "";
      const command = commandToken.split("@")[0] ?? "";
      const statusCampaign = command === "/status" ? await getCampaign() : null;
      const statusText = statusCampaign
        ? statusCampaign.state === "active"
          ? `The challenge is active and ends ${new Intl.DateTimeFormat("en-ET", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Addis_Ababa" }).format(new Date(statusCampaign.ends_at as string))} EAT.`
          : statusCampaign.state === "ended"
            ? "The challenge has ended. Results will be announced at the relaunch."
            : statusCampaign.scheduled_at
              ? `The challenge is upcoming and scheduled for ${new Intl.DateTimeFormat("en-ET", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Addis_Ababa" }).format(new Date(statusCampaign.scheduled_at as string))} EAT.`
              : "The challenge is upcoming. The opening time has not been scheduled yet."
        : "";
      const responses: Record<string, string> = {
        "/start": `Welcome to the Campus 300 ETB Challenge. Open the campaign app: ${config.MINI_APP_URL}`,
        "/challenge": `Open the Campus 300 ETB Challenge: ${config.MINI_APP_URL}`,
        "/rules": rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n"),
        "/status": `${statusText}\n\nOpen the app: ${config.MINI_APP_URL}`,
        "/help": "Commands: /start, /challenge, /rules, /status, /help"
      };
      if (responses[command]) await telegramApi("sendMessage", {
        chat_id: message.chat.id,
        text: responses[command],
        reply_markup: { inline_keyboard: [[{ text: "Open challenge", web_app: { url: config.MINI_APP_URL } }]] }
      });
    }
    return reply.send({ ok: true });
  });

  app.get("/api/admin/campaign", { preHandler: requireAdmin }, async (_request, reply) => {
    const campaign = await getCampaign();
    const [questions, events] = await Promise.all([
      pool.query("SELECT * FROM campaign_questions WHERE campaign_id = 1 ORDER BY position"),
      pool.query("SELECT * FROM campaign_events WHERE campaign_id = 1 ORDER BY occurred_at DESC")
    ]);
    return reply.send({ campaign, questions: questions.rows, events: events.rows });
  });

  app.patch("/api/admin/campaign", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = campaignUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid campaign settings" });
    const patch = parsed.data;
    const result = await withTransaction(async (client) => {
      const { rows: [campaign] } = await client.query("SELECT * FROM campaigns WHERE id = 1 FOR UPDATE");
      if (campaign.state !== "upcoming" && (Object.hasOwn(patch, "scheduledAt") || Object.hasOwn(patch, "introduction"))) throw new Error("CAMPAIGN_FROZEN");
      return client.query(
        `UPDATE campaigns SET
         scheduled_at = CASE WHEN $1::boolean THEN $2::timestamptz ELSE scheduled_at END,
         ended_announcement = COALESCE($3, ended_announcement), introduction = COALESCE($4, introduction), updated_at = now()
         WHERE id = 1 RETURNING *`,
        [Object.hasOwn(patch, "scheduledAt"), patch.scheduledAt ?? null, patch.endedAnnouncement ?? null, patch.introduction ?? null]
      );
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "CAMPAIGN_FROZEN") return null;
      throw error;
    });
    if (!result) return reply.code(409).send({ error: "Campaign settings are frozen after opening" });
    await writeAudit(request.telegramUser!.id, "campaign.updated", "campaign", "1", patch);
    return reply.send(result.rows[0]);
  });

  app.put("/api/admin/campaign/questions/:position", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const position = Number((request.params as { position: string }).position);
    const parsed = questionUpdateSchema.safeParse(request.body);
    if (!Number.isInteger(position) || position < 1 || position > 5 || !parsed.success) {
      return reply.code(400).send({ error: "A complete, approved question configuration is required" });
    }
    const update = parsed.data;
    if (position === 5 && (update.questionText !== logicQuestionTwo ||
        update.privateCriteria.length !== 1 || update.privateCriteria[0] !== logicQuestionTwoCriteria)) {
      return reply.code(400).send({ error: "Question 5 must retain its approved text and answer key" });
    }
    const result = await withTransaction(async (client) => {
      const { rows: [campaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
      if (campaign.state !== "upcoming") throw new Error("CAMPAIGN_FROZEN");
      return client.query(
        `UPDATE campaign_questions SET question_text = $1, private_criteria = $2, explanation = $3, approved = true
         WHERE campaign_id = 1 AND position = $4 RETURNING position, kind, question_text, approved`,
        [update.questionText, JSON.stringify(update.privateCriteria), update.explanation ?? null, position]
      );
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "CAMPAIGN_FROZEN") return null;
      throw error;
    });
    if (!result) return reply.code(409).send({ error: "Question criteria are frozen after opening" });
    if (!result.rowCount) return reply.code(404).send({ error: "Question not found" });
    await writeAudit(request.telegramUser!.id, "question.approved", "question", String(position), {
      questionText: update.questionText, criteriaCount: update.privateCriteria.length
    });
    return reply.send(result.rows[0]);
  });

  app.post("/api/admin/campaign/activate", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const result = await withTransaction(async (client) => {
      const { rows: [campaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
      if (campaign.state !== "upcoming") return { error: "Only an upcoming campaign can be activated" };
      const { rows: questions } = await client.query(
        "SELECT question_text, private_criteria, approved FROM campaign_questions WHERE campaign_id = 1 ORDER BY position"
      );
      if (!allQuestionsApproved(questions)) return { error: "Approve all five questions before activation" };
      await client.query("UPDATE campaigns SET scheduled_at = now(), updated_at = now() WHERE id = 1");
      return { campaign: await ensureCampaignState(client) };
    });
    if ("error" in result) return reply.code(409).send(result);
    await writeAudit(request.telegramUser!.id, "campaign.activated", "campaign", "1", result.campaign);
    return reply.send(result);
  });

  app.post("/api/admin/campaign/end", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const result = await withTransaction(async (client) => {
      const { rows: [campaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
      if (campaign.state !== "active") return null;
      const { rows: [ended] } = await client.query(
        `UPDATE campaigns SET state = 'ended', ended_at = now(), updated_at = now()
         WHERE id = 1 RETURNING id, ended_at`
      );
      await client.query(
        `INSERT INTO campaign_events (campaign_id, event_type, previous_state, next_state)
         VALUES (1, 'ended_early', 'active', 'ended')`
      );
      return ended;
    });
    if (!result) return reply.code(409).send({ error: "Only an active campaign can be ended early" });
    await writeAudit(request.telegramUser!.id, "campaign.ended_early", "campaign", "1", result);
    return reply.send({ state: "ended", endedAt: result.ended_at });
  });

  app.get("/api/admin/overview", { preHandler: requireAdmin }, async (_request, reply) => {
    const [campaign, totals, ranked] = await Promise.all([
      getCampaign(),
      pool.query(`SELECT COUNT(*)::int AS submissions FROM submissions WHERE campaign_id = 1`),
      pool.query(`${scoreRowsSql()} ORDER BY total_score DESC, submitted_at ASC`)
    ]);
    const rankedRows = ranked.rows;
    return reply.send({ campaign, submissionCount: totals.rows[0].submissions,
      fullyReviewedCount: rankedRows.filter((row) => row.reviewed_questions === 5).length,
      topScore: rankedRows[0]?.total_score ?? 0 });
  });

  app.get("/api/admin/membership", { preHandler: requireAdmin }, async (_request, reply) => {
    const { rows } = await pool.query(
      `WITH latest_event AS (
         SELECT DISTINCT ON (telegram_user_id) telegram_user_id, new_status, new_is_member, observed_at
         FROM membership_events ORDER BY telegram_user_id, observed_at DESC, id DESC
       ), campaign_invites AS (
         SELECT telegram_user_id, BOOL_OR(is_campaign_invite) AS joined_by_campaign_invite
         FROM membership_events GROUP BY telegram_user_id
       )
       SELECT COALESCE(mb.telegram_user_id, le.telegram_user_id) AS telegram_user_id,
         mb.was_member AS baseline_member, mb.recorded_at AS baseline_observed_at,
         le.new_status AS last_observed_status, le.observed_at AS last_observed_at,
         COALESCE(ci.joined_by_campaign_invite, false) AS campaign_invite_join_observed,
         CASE WHEN mb.was_member THEN 'member_at_pre-opening-observation'
              WHEN COALESCE(ci.joined_by_campaign_invite, false) THEN 'campaign-invite-join-observed'
              WHEN le.new_status IN ('member', 'administrator', 'creator')
                OR (le.new_status = 'restricted' AND le.new_is_member = true) THEN 'member-at-last-observation'
              ELSE 'membership-unconfirmed' END AS classification
       FROM membership_baselines mb FULL OUTER JOIN latest_event le ON le.telegram_user_id = mb.telegram_user_id
       LEFT JOIN campaign_invites ci ON ci.telegram_user_id = COALESCE(mb.telegram_user_id, le.telegram_user_id)
       ORDER BY last_observed_at DESC NULLS LAST`
    );
    return reply.send({ items: rows, note: "Telegram membership is only known as of the recorded observation; last-observed status does not prove membership at relaunch." });
  });

  app.get("/api/admin/retention", { preHandler: requireAdmin }, async (_request, reply) => {
    const { rows: [retention] } = await pool.query(
      `WITH paid AS (
          SELECT ws.participant_id, CASE WHEN COALESCE(SUM(r.amount_etb), 0) >= COALESCE((td.result->>'amountEach')::numeric, 300)
            THEN MAX(r.paid_at) ELSE NULL END AS paid_at
          FROM winner_selections ws LEFT JOIN tie_decisions td ON td.id = ws.tie_decision_id LEFT JOIN rewards r
           ON r.campaign_id = ws.campaign_id AND r.participant_id = ws.participant_id AND r.status = 'paid'
          WHERE ws.campaign_id = 1 GROUP BY ws.participant_id, td.result
       ), distribution AS (
         SELECT COUNT(*)::int AS winners, COUNT(paid_at)::int AS paid_winners, MAX(paid_at) AS latest_paid_at FROM paid
       )
       SELECT c.state, c.ended_at, d.winners, d.paid_winners, d.latest_paid_at,
         CASE WHEN c.ended_at IS NOT NULL AND d.winners > 0 AND d.winners = d.paid_winners
           THEN GREATEST(c.ended_at, d.latest_paid_at) + interval '30 days' ELSE NULL END AS retention_review_due_at
       FROM campaigns c CROSS JOIN distribution d WHERE c.id = 1`
    );
    const reviews = await pool.query(
      "SELECT * FROM retention_reviews WHERE campaign_id = 1 ORDER BY reviewed_at DESC"
    );
    return reply.send({
      retention,
      reviews: reviews.rows,
      note: "This is a review date only. No automated or API deletion is performed; preserve financial and legal records."
    });
  });

  app.post("/api/admin/retention/review", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = retentionReviewSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid retention review" });
    const { rows: [review] } = await pool.query(
      `INSERT INTO retention_reviews (campaign_id, reviewed_by, outcome, notes)
       VALUES (1, $1, $2, $3) RETURNING *`,
      [request.telegramUser!.id, parsed.data.outcome, parsed.data.notes]
    );
    await writeAudit(request.telegramUser!.id, "retention.reviewed", "campaign", "1", {
      outcome: parsed.data.outcome,
      notes: parsed.data.notes
    });
    return reply.code(201).send(review);
  });

  app.post("/api/admin/retention/remove-contact", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const body = request.body as { participantId?: unknown; confirmation?: unknown } | null;
    if (!body || typeof body.participantId !== "number" || !Number.isSafeInteger(body.participantId) ||
        body.participantId < 1 || body.confirmation !== "REMOVE CONTACT DETAILS") {
      return reply.code(400).send({ error: "A participant ID and explicit confirmation are required" });
    }
    const participantId = body.participantId;
    const result = await withTransaction(async (client) => {
      await client.query("SELECT id FROM campaigns WHERE id = 1 FOR UPDATE");
      const { rows: [eligible] } = await client.query(
        `WITH paid AS (
           SELECT ws.participant_id, COALESCE(SUM(r.amount_etb), 0) AS amount, MAX(r.paid_at) AS paid_at,
             COALESCE((td.result->>'amountEach')::numeric, 300) AS expected
           FROM winner_selections ws LEFT JOIN tie_decisions td ON td.id = ws.tie_decision_id
           LEFT JOIN rewards r ON r.campaign_id = ws.campaign_id AND r.participant_id = ws.participant_id AND r.status = 'paid'
           WHERE ws.campaign_id = 1 GROUP BY ws.participant_id, td.result
         )
         SELECT 1 FROM campaigns c WHERE c.id = 1 AND c.state = 'ended' AND c.ended_at IS NOT NULL
           AND EXISTS (SELECT 1 FROM paid) AND NOT EXISTS (SELECT 1 FROM paid WHERE amount < expected OR paid_at IS NULL)
           AND GREATEST(c.ended_at, (SELECT MAX(paid_at) FROM paid)) + interval '30 days' <= now()
           AND EXISTS (SELECT 1 FROM retention_reviews WHERE campaign_id = 1 AND outcome = 'approved_manual_review'
             AND reviewed_at >= GREATEST(c.ended_at, (SELECT MAX(paid_at) FROM paid)) + interval '30 days')`
      );
      if (!eligible) return { error: "A completed distribution, elapsed retention period and approved review are required" };
      const { rows: [participant] } = await client.query(
        `SELECT p.id, p.telegram_user_id FROM participants p JOIN submissions s ON s.participant_id = p.id
         WHERE p.id = $1 AND s.campaign_id = 1 AND p.personal_data_removed_at IS NULL FOR UPDATE OF p`, [participantId]
      );
      if (!participant) return { error: "Participant not found or contact details already removed" };
      const anonymousId = -Number(participant.id);
      await client.query("UPDATE membership_events SET telegram_user_id = $1 WHERE telegram_user_id = $2", [anonymousId, participant.telegram_user_id]);
      await client.query("UPDATE membership_baselines SET telegram_user_id = $1 WHERE telegram_user_id = $2 AND campaign_id = 1", [anonymousId, participant.telegram_user_id]);
      await client.query(
        `UPDATE participants SET telegram_user_id = $2, full_name = $3, phone = 'Removed',
         telegram_username = $4, personal_data_removed_at = now() WHERE id = $1`,
        [participantId, anonymousId, `Removed participant #${participantId}`, `removed_${participantId}`]
      );
      await client.query(
        `INSERT INTO admin_audit_logs (admin_telegram_id, action, entity_type, entity_id, details)
         VALUES ($1, 'participant.contact_removed', 'participant', $2, '{"scope":"contact and Telegram identifiers"}'::jsonb)`,
        [request.telegramUser!.id, String(participantId)]
      );
      return { removed: true };
    });
    if ("error" in result) return reply.code(409).send(result);
    return reply.send(result);
  });

  app.get("/api/admin/submissions", { preHandler: requireAdmin }, async (request, reply) => {
    const query = request.query as { page?: string; pageSize?: string; search?: string; sort?: string };
    const page = Math.max(1, Math.min(10000, Number(query.page) || 1));
    const pageSize = Math.max(1, Math.min(100, Number(query.pageSize) || 25));
    const search = (query.search ?? "").trim().slice(0, 120);
    const result = await pool.query(
      `SELECT * FROM (${scoreRowsSql("WHERE s.campaign_id = 1")}) ranked
       WHERE ($1 = '' OR full_name ILIKE '%' || $1 || '%' OR telegram_username ILIKE '%' || $1 || '%' OR entry_code ILIKE '%' || $1 || '%')
       ORDER BY ${query.sort === "oldest" ? "submitted_at ASC" : query.sort === "newest" ? "submitted_at DESC" : "total_score DESC, submitted_at ASC"}, submission_id ASC LIMIT $2 OFFSET $3`,
      [search, pageSize, (page - 1) * pageSize]
    );
    const count = await pool.query(
      `SELECT COUNT(*)::int AS count FROM submissions s JOIN participants p ON p.id = s.participant_id
       WHERE s.campaign_id = 1 AND ($1 = '' OR p.full_name ILIKE '%' || $1 || '%' OR p.telegram_username ILIKE '%' || $1 || '%' OR s.entry_code ILIKE '%' || $1 || '%')`,
      [search]
    );
    return reply.send({ items: result.rows, page, pageSize, total: count.rows[0].count });
  });

  app.get("/api/admin/submissions/:id", { preHandler: requireAdmin }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const [entry, scoreHistory] = await Promise.all([
      pool.query(
        `SELECT s.*, p.full_name, p.phone, p.telegram_username, p.telegram_user_id,
          (s.submitted_at AT TIME ZONE 'Africa/Addis_Ababa') AS submitted_at_addis,
          COALESCE(jsonb_agg(jsonb_build_object('position', q.position, 'question', q.question_text, 'answer', a.answer)
            ORDER BY q.position) FILTER (WHERE q.position IS NOT NULL), '[]'::jsonb) AS answers
         FROM submissions s JOIN participants p ON p.id = s.participant_id
         LEFT JOIN submission_answers a ON a.submission_id = s.id
         LEFT JOIN campaign_questions q ON q.id = a.question_id
         WHERE s.id = $1 AND s.campaign_id = 1 GROUP BY s.id, p.id`,
        [id]
      ),
      pool.query(
        `SELECT sr.*, q.position FROM score_reviews sr JOIN campaign_questions q ON q.id = sr.question_id
         WHERE sr.submission_id = $1 ORDER BY sr.reviewed_at DESC, sr.id DESC`, [id]
      )
    ]);
    if (!entry.rowCount) return reply.code(404).send({ error: "Submission not found" });
    return reply.send({ submission: entry.rows[0], scoreHistory: scoreHistory.rows });
  });

  app.put("/api/admin/submissions/:id/scores/:position", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const { id } = request.params as { id: string };
    const position = Number((request.params as { position: string }).position);
    const parsed = scoreUpdateSchema.safeParse(request.body);
    if (!Number.isInteger(position) || position < 1 || position > 5 || !parsed.success) {
      return reply.code(400).send({ error: "Invalid score review" });
    }
    const inserted = await withTransaction(async (client) => {
      await client.query("SELECT id FROM campaigns WHERE id = 1 FOR UPDATE");
      const { rows: resolutions } = await client.query(
        `SELECT 1 FROM winner_selections WHERE campaign_id = 1
         UNION ALL SELECT 1 FROM tie_decisions WHERE campaign_id = 1 LIMIT 1`
      );
      if (resolutions.length) return { frozen: true as const, row: null };
      const { rows: [row] } = await client.query(
        `INSERT INTO score_reviews (submission_id, question_id, score, notes, reviewer_telegram_id)
         SELECT s.id, q.id, $3, $4, $5 FROM submissions s JOIN campaign_questions q ON q.campaign_id = s.campaign_id
         WHERE s.id = $1 AND s.campaign_id = 1 AND q.position = $2 RETURNING *`,
        [id, position, parsed.data.score, parsed.data.notes, request.telegramUser!.id]
      );
      return { frozen: false as const, row };
    });
    if (inserted.frozen) return reply.code(409).send({ error: "Scores are frozen after tie resolution begins" });
    if (!inserted.row) return reply.code(404).send({ error: "Submission or question not found" });
    await writeAudit(request.telegramUser!.id, "score.recorded", "submission", id, { position, ...parsed.data });
    return reply.code(201).send(inserted.row);
  });

  app.get("/api/admin/rankings", { preHandler: requireAdmin }, async (_request, reply) => {
    const result = await pool.query(`${scoreRowsSql("WHERE s.campaign_id = 1")} ORDER BY total_score DESC, submitted_at ASC`);
    return reply.send({ rankings: result.rows });
  });

  app.post("/api/admin/winner/tie-decision", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = tieDecisionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid tie decision" });
    const body = parsed.data;
    let decision;
    try {
      decision = await withTransaction(async (client) => {
        const { rows: [campaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
        if (campaign.state !== "ended") throw new Error("CAMPAIGN_NOT_ENDED");
        const { rows: winners } = await client.query("SELECT 1 FROM winner_selections WHERE campaign_id = 1 LIMIT 1");
        if (winners.length) throw new Error("WINNER_ALREADY_SELECTED");
        const { rows: pendingDecisions } = await client.query(
          "SELECT 1 FROM tie_decisions WHERE campaign_id = 1 AND status = 'pending' LIMIT 1"
        );
        if (pendingDecisions.length) throw new Error("TIE_DECISION_PENDING");
        const { rows: ranked } = await client.query(
          `${scoreRowsSql("WHERE s.campaign_id = 1")} ORDER BY total_score DESC`
        );
        if (!ranked.length || ranked.some((row) => row.reviewed_questions !== 5)) throw new Error("SCORES_INCOMPLETE");
        const highest = ranked[0].total_score;
        if (highest < MINIMUM_QUALIFYING_SCORE) throw new Error("NO_QUALIFIED_PARTICIPANTS");
        const tied = ranked.filter((row) => row.total_score === highest);
        const tiedIds = new Set(tied.map((row) => Number(row.participant_id)));
        const { rows: [priorTie] } = await client.query(
          `SELECT result FROM tie_decisions WHERE campaign_id = 1 AND status = 'resolved'
           AND result->>'outcome' = 'no_unique_winner' ORDER BY id DESC LIMIT 1`
        );
        const priorCandidates = priorTie?.result?.nextTieParticipants as number[] | undefined;
        const eligibleIds = priorCandidates?.length ? new Set(priorCandidates.map(Number)) : tiedIds;
        if (eligibleIds.size < 2 || body.participantIds.some((id) => !eligibleIds.has(id)) ||
            body.participantIds.length !== eligibleIds.size) throw new Error("TIE_PARTICIPANTS_MISMATCH");
        const { rows: [created] } = await client.query(
          `INSERT INTO tie_decisions (campaign_id, method, status, additional_question, created_by)
           VALUES (1, $1, 'pending', $2, $3) RETURNING *`,
          [body.method, body.additionalQuestion ?? null, request.telegramUser!.id]
        );
        for (const participantId of body.participantIds) {
          await client.query("INSERT INTO tie_decision_participants (decision_id, participant_id) VALUES ($1, $2)",
            [created.id, participantId]);
        }
        return created;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "TIE_PARTICIPANTS_MISMATCH") return reply.code(409).send({ error: "Tie participants changed or do not match" });
      if (message === "SCORES_INCOMPLETE") return reply.code(409).send({ error: "Review all questions for every submission before resolving the winner" });
      if (message === "NO_QUALIFIED_PARTICIPANTS") return reply.code(409).send({ error: "No participant reached the minimum qualifying score of 3 out of 5" });
      if (message === "WINNER_ALREADY_SELECTED") return reply.code(409).send({ error: "A winner has already been resolved" });
      if (message === "TIE_DECISION_PENDING") return reply.code(409).send({ error: "Resolve the existing tie decision first" });
      if (message === "CAMPAIGN_NOT_ENDED") return reply.code(409).send({ error: "Winner resolution is available after the campaign ends" });
      throw error;
    }
    await writeAudit(request.telegramUser!.id, "tie.created", "tie_decision", String(decision.id), decision);
    return reply.code(201).send(decision);
  });

  app.post("/api/admin/winner/tie-decision/:id/resolve", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const { id } = request.params as { id: string };
    const parsed = tieResolutionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid tie resolution" });
    const body = parsed.data;
    let decision;
    try {
      decision = await withTransaction(async (client) => {
      const { rows: [campaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
      if (campaign.state !== "ended") throw new Error("CAMPAIGN_NOT_ENDED");
      const { rows: [tie] } = await client.query("SELECT * FROM tie_decisions WHERE id = $1 FOR UPDATE", [id]);
      if (!tie || tie.status !== "pending") return null;
      const { rows: currentWinners } = await client.query("SELECT 1 FROM winner_selections WHERE campaign_id = 1 LIMIT 1");
      if (currentWinners.length) throw new Error("WINNER_ALREADY_SELECTED");
      const { rows: participants } = await client.query(
        `SELECT participant_id, agreed_to_split, additional_answer, answer_submitted_at
         FROM tie_decision_participants WHERE decision_id = $1 ORDER BY participant_id`, [id]
      );
      const supplied = body.participants;
      const suppliedIds = new Set(supplied.map((item) => item.participantId));
      if (participants.length < 2 || supplied.length !== participants.length ||
          participants.some((p) => !suppliedIds.has(Number(p.participant_id)))) {
        throw new Error("TIE_PARTICIPANTS_MISMATCH");
      }
      const { rows: ranked } = await client.query(
        `${scoreRowsSql("WHERE s.campaign_id = 1")} ORDER BY total_score DESC`
      );
      if (!ranked.length || ranked.some((row) => row.reviewed_questions !== 5)) throw new Error("SCORES_INCOMPLETE");
      const highest = ranked[0].total_score;
      if (highest < MINIMUM_QUALIFYING_SCORE) throw new Error("NO_QUALIFIED_PARTICIPANTS");
      const currentTopIds = new Set(ranked.filter((row) => row.total_score === highest).map((row) => Number(row.participant_id)));
      const { rows: [priorTie] } = await client.query(
        `SELECT result FROM tie_decisions WHERE campaign_id = 1 AND id < $1 AND status = 'resolved'
         AND result->>'outcome' = 'no_unique_winner' ORDER BY id DESC LIMIT 1`, [id]
      );
      const priorCandidates = priorTie?.result?.nextTieParticipants as number[] | undefined;
      const eligibleIds = priorCandidates?.length ? new Set(priorCandidates.map(Number)) : currentTopIds;
      if (eligibleIds.size !== participants.length || participants.some((p) => !eligibleIds.has(Number(p.participant_id)))) {
        throw new Error("TIE_PARTICIPANTS_MISMATCH");
      }
      let result: Record<string, unknown>;
      if (tie.method === "unanimous_split") {
        const { rows: consents } = await client.query(
          "SELECT participant_id FROM tie_decision_participants WHERE decision_id = $1 AND agreed_to_split = true", [id]
        );
        if (consents.length !== participants.length) throw new Error("UNANIMOUS_AGREEMENT_REQUIRED");
        const amountEach = Math.floor((300 / supplied.length) * 1_000_000) / 1_000_000;
        result = { winners: supplied.map((item) => item.participantId), amountEach };
      } else {
        if (participants.some((participant) => !participant.answer_submitted_at) ||
            supplied.some((item) => item.score === undefined)) {
          throw new Error("TIE_RESULT_REQUIRED");
        }
        const scored = supplied.filter((item): item is { participantId: number; score: 0 | 1 } =>
          item.score === 0 || item.score === 1);
        if (scored.length !== supplied.length) throw new Error("TIE_RESULT_REQUIRED");
        const resolution = resolveAdditionalQuestionScores(scored);
        result = {
          ...resolution,
          scores: scored.map(({ participantId, score }) => ({
            participantId,
            score,
            answer: participants.find((participant) => Number(participant.participant_id) === participantId)?.additional_answer
          }))
        };
        for (const item of supplied) {
          await client.query(
            "UPDATE tie_decision_participants SET answer_score = $3 WHERE decision_id = $1 AND participant_id = $2",
            [id, item.participantId, item.score]
          );
        }
      }
      const { rows: [updated] } = await client.query(
        `UPDATE tie_decisions SET status = 'resolved', result = $2, resolved_at = now(), resolved_by = $3,
          decision_note = $4 WHERE id = $1 RETURNING *`,
        [id, JSON.stringify(result), request.telegramUser!.id, "Resolved by administrator"]
      );
      const winnerIds = (result.winners as number[]).map((participantId) => participants.find((p) => Number(p.participant_id) === participantId)?.participant_id);
      for (const participantId of winnerIds) {
        await client.query(
          `INSERT INTO winner_selections (campaign_id, participant_id, method, tie_decision_id, selected_by)
           VALUES (1, $1, $2, $3, $4)`,
          [participantId, tie.method, id, request.telegramUser!.id]
        );
      }
      return updated;
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "TIE_PARTICIPANTS_MISMATCH") return reply.code(409).send({ error: "Decision participants must remain the highest-scoring tied group" });
      if (reason === "UNANIMOUS_AGREEMENT_REQUIRED") return reply.code(409).send({ error: "Every tied participant must personally agree before splitting" });
      if (reason === "TIE_RESULT_REQUIRED" || reason === "TIE_WINNER_REQUIRED") return reply.code(409).send({ error: "The additional question must produce exactly one winner" });
      if (reason === "WINNER_ALREADY_SELECTED") return reply.code(409).send({ error: "A winner has already been resolved" });
      if (reason === "SCORES_INCOMPLETE") return reply.code(409).send({ error: "Review all submissions before resolving a tie" });
      if (reason === "NO_QUALIFIED_PARTICIPANTS") return reply.code(409).send({ error: "No participant reached the minimum qualifying score of 3 out of 5" });
      if (reason === "CAMPAIGN_NOT_ENDED") return reply.code(409).send({ error: "Winner resolution is available after the campaign ends" });
      throw error;
    }
    if (!decision) return reply.code(404).send({ error: "Pending tie decision not found" });
    await writeAudit(request.telegramUser!.id, "tie.resolved", "tie_decision", id, decision);
    return reply.send(decision);
  });

  app.get("/api/admin/winner", { preHandler: requireAdmin }, async (_request, reply) => {
    const [ties, rewards, ranking] = await Promise.all([
      pool.query("SELECT td.*, jsonb_agg(jsonb_build_object('participantId', tdp.participant_id, 'agreedToSplit', tdp.agreed_to_split, 'agreedAt', tdp.agreed_at, 'answer', tdp.additional_answer, 'answerSubmittedAt', tdp.answer_submitted_at, 'score', tdp.answer_score)) AS participants FROM tie_decisions td LEFT JOIN tie_decision_participants tdp ON tdp.decision_id = td.id GROUP BY td.id ORDER BY td.id DESC"),
      pool.query("SELECT r.*, p.full_name, p.telegram_username FROM rewards r JOIN participants p ON p.id = r.participant_id WHERE r.campaign_id = 1 ORDER BY r.created_at DESC"),
      pool.query(`${scoreRowsSql("WHERE s.campaign_id = 1")} ORDER BY total_score DESC`)
    ]);
    const winners = await pool.query(
      `SELECT ws.*, p.full_name, p.telegram_username, td.result->>'amountEach' AS expected_share
       FROM winner_selections ws JOIN participants p ON p.id = ws.participant_id
       LEFT JOIN tie_decisions td ON td.id = ws.tie_decision_id
       WHERE ws.campaign_id = 1 ORDER BY ws.selected_at DESC`
    );
    const lastUnresolvedTie = ties.rows.find((decision) => decision.result?.outcome === "no_unique_winner");
    const eligibleParticipantIds = lastUnresolvedTie
      ? lastUnresolvedTie.result.nextTieParticipants
      : ranking.rows.length && ranking.rows[0].total_score >= MINIMUM_QUALIFYING_SCORE
        ? ranking.rows.filter((row) => row.total_score === ranking.rows[0].total_score).map((row) => Number(row.participant_id))
        : [];
    return reply.send({
      tieDecisions: ties.rows, rewards: rewards.rows, rankings: ranking.rows, winners: winners.rows, eligibleParticipantIds, minimumQualifyingScore: MINIMUM_QUALIFYING_SCORE
    });
  });

  app.post("/api/admin/winner/select", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = winnerSelectionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid participant" });
    const body = parsed.data;
    const result = await withTransaction(async (client) => {
      const { rows: [campaign] } = await client.query("SELECT state FROM campaigns WHERE id = 1 FOR UPDATE");
      if (campaign.state !== "ended") return { error: "Winner selection is available after the campaign ends" };
      const { rows: winners } = await client.query("SELECT 1 FROM winner_selections WHERE campaign_id = 1 LIMIT 1");
      if (winners.length) return { error: "A winner has already been resolved" };
      const { rows: ranked } = await client.query(
        `${scoreRowsSql("WHERE s.campaign_id = 1")} ORDER BY total_score DESC`
      );
      if (!ranked.length || ranked.some((row) => row.reviewed_questions !== 5)) {
        return { error: "Review all submissions before selecting a winner" };
      }
      const highest = ranked[0].total_score;
      if (highest < MINIMUM_QUALIFYING_SCORE) return { error: "No participant reached the minimum qualifying score of 3 out of 5" };
      const topGroup = ranked.filter((row) => row.total_score === highest);
      if (topGroup.length !== 1 || Number(topGroup[0].participant_id) !== body.participantId) {
        return { error: "Winner selection is limited to the sole highest-scoring participant; resolve ties first" };
      }
      const { rows: [selection] } = await client.query(
        `INSERT INTO winner_selections (campaign_id, participant_id, method, selected_by)
         VALUES (1, $1, 'highest_score', $2) RETURNING *`,
        [body.participantId, request.telegramUser!.id]
      );
      return { selection };
    });
    if ("error" in result) return reply.code(409).send({ error: result.error });
    const selection = result.selection;
    await writeAudit(request.telegramUser!.id, "winner.selected", "participant", String(body.participantId), selection);
    return reply.code(201).send(selection);
  });

  app.post("/api/participants/me/tie-consent/:decisionId", { preHandler: authenticate }, async (request: AuthenticatedRequest, reply) => {
    const { decisionId } = request.params as { decisionId: string };
    if (!/^\d+$/.test(decisionId)) return reply.code(400).send({ error: "Invalid tie decision" });
    const { rows: [participant] } = await pool.query(
      `SELECT p.id FROM participants p WHERE p.telegram_user_id = $1`, [request.telegramUser!.id]
    );
    if (!participant) return reply.code(404).send({ error: "Participant not found" });
    const result = await pool.query(
      `UPDATE tie_decision_participants tdp SET agreed_to_split = true, agreed_at = COALESCE(agreed_at, now()) FROM tie_decisions td
       WHERE tdp.decision_id = td.id AND td.id = $1 AND td.status = 'pending' AND td.method = 'unanimous_split'
         AND tdp.participant_id = $2`,
      [decisionId, participant.id]
    );
    if (!result.rowCount) return reply.code(404).send({ error: "Pending split decision not found" });
    return reply.send({ agreed: true });
  });

  app.post("/api/participants/me/tie-answer/:decisionId", { preHandler: authenticate }, async (request: AuthenticatedRequest, reply) => {
    const { decisionId } = request.params as { decisionId: string };
    if (!/^\d+$/.test(decisionId)) return reply.code(400).send({ error: "Invalid tie decision" });
    const parsed = tieAnswerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter a short answer" });
    const result = await pool.query(
      `UPDATE tie_decision_participants tdp SET additional_answer = $3, answer_submitted_at = now()
       FROM tie_decisions td, participants p
       WHERE tdp.decision_id = td.id AND tdp.participant_id = p.id AND td.id = $1
         AND td.status = 'pending' AND td.method = 'additional_question'
         AND tdp.answer_submitted_at IS NULL AND p.telegram_user_id = $2`,
      [decisionId, request.telegramUser!.id, parsed.data.answer]
    );
    if (!result.rowCount) return reply.code(409).send({ error: "No pending tie question is available, or your answer was already submitted" });
    return reply.code(201).send({ submitted: true });
  });

  app.post("/api/admin/rewards", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = rewardSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid reward record" });
    const body = parsed.data;
    const result = await withTransaction(async (client) => {
      await client.query("SELECT id FROM campaigns WHERE id = 1 FOR UPDATE");
      const { rows: [winner] } = await client.query(
        "SELECT method, tie_decision_id FROM winner_selections WHERE campaign_id = 1 AND participant_id = $1 LIMIT 1", [body.participantId]
      );
      if (!winner) return { error: "Rewards can only be recorded for a resolved winner" };
      if (winner.method !== "unanimous_split" && body.amountEtb !== 300) {
        return { error: "The winner's reward must be 300 ETB" };
      }
      if (winner.method === "unanimous_split") {
        const { rows: [decision] } = await client.query("SELECT result->>'amountEach' AS amount_each FROM tie_decisions WHERE id = $1", [winner.tie_decision_id]);
        if (Math.abs(body.amountEtb - Number(decision.amount_each)) > 0.0000005) {
          return { error: `This equal-split winner's recorded reward must be ${decision.amount_each} ETB` };
        }
      }
      const { rows: [existing] } = await client.query(
        "SELECT id, status FROM rewards WHERE campaign_id = 1 AND participant_id = $1 AND status <> 'cancelled' ORDER BY id DESC LIMIT 1 FOR UPDATE",
        [body.participantId]
      );
      if (existing?.status === "paid") return { error: "This winner's reward is already marked paid" };
      const { rows: [total] } = await client.query(
        "SELECT COALESCE(SUM(amount_etb), 0)::numeric AS amount FROM rewards WHERE campaign_id = 1 AND status <> 'cancelled' AND ($1::bigint IS NULL OR id <> $1)",
        [existing?.id ?? null]
      );
      if (body.status !== "cancelled" && Number(total.amount) + body.amountEtb > 300) {
        return { error: "Recorded rewards cannot exceed the 300 ETB prize" };
      }
      const values = [body.participantId, body.amountEtb, body.payee, body.status, body.reference ?? null,
        body.status === "paid" ? body.paidAt : null, request.telegramUser!.id];
      const { rows: [reward] } = existing
        ? await client.query(
          `UPDATE rewards SET amount_etb = $2, payee = $3, status = $4, reference = $5, paid_at = $6, recorded_by = $7
           WHERE participant_id = $1 AND id = $8 RETURNING *`, [...values, existing.id])
        : await client.query(
          `INSERT INTO rewards (campaign_id, participant_id, amount_etb, payee, status, reference, paid_at, recorded_by)
           VALUES (1, $1, $2, $3, $4, $5, $6, $7) RETURNING *`, values);
      return { reward };
    });
    if ("error" in result) return reply.code(409).send({ error: result.error });
    const reward = result.reward;
    if (!reward) return reply.code(404).send({ error: "Participant not found" });
    await writeAudit(request.telegramUser!.id, "reward.recorded", "reward", String(reward.id), reward);
    return reply.code(201).send(reward);
  });

  app.get("/api/admin/audit", { preHandler: requireAdmin }, async (request, reply) => {
    const { limit: rawLimit, before: rawBefore } = request.query as { limit?: string; before?: string };
    const limit = Math.max(1, Math.min(100, Number(rawLimit) || 50));
    const before = rawBefore && /^\d+$/.test(rawBefore) ? rawBefore : null;
    const result = await pool.query(
      `SELECT * FROM admin_audit_logs WHERE ($1::bigint IS NULL OR id < $1) ORDER BY id DESC LIMIT $2`,
      [before, limit]
    );
    return reply.send({ items: result.rows });
  });

  app.post("/api/admin/telegram/invite-links", { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    if (!config.TELEGRAM_CHANNEL_ID) return reply.code(503).send({ error: "Telegram channel is not configured" });
    const invite = await telegramApi<{ invite_link: string }>("createChatInviteLink", {
      chat_id: config.TELEGRAM_CHANNEL_ID,
      name: "Campus Challenge",
      creates_join_request: false
    });
    await pool.query("INSERT INTO campaign_invite_links (invite_link, created_by) VALUES ($1, $2)",
      [invite.invite_link, request.telegramUser!.id]);
    await writeAudit(request.telegramUser!.id, "campaign.invite_created", "invite_link", null, { created: true });
    return reply.code(201).send({ inviteLink: invite.invite_link });
  });


  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  await app.register(fastifyStatic, { root: webRoot, wildcard: false, prefix: "/" });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
    return reply.sendFile("index.html");
  });
  return app;
}

