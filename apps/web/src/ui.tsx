import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { agreementText } from "@challenge/shared";

declare global {
  interface Window {
    Telegram?: { WebApp?: { initData: string; ready(): void; expand(): void } };
  }
}

type Campaign = {
  state: "upcoming" | "active" | "ended";
  openingPendingReview: boolean;
  prizeAmount: number;
  scheduledAt: string | null;
  startedAt: string | null;
  endsAt: string | null;
  introduction: string;
  endedAnnouncement: string;
  questions: Array<{ position: number; question_text: string }>;
  rules: string[];
  serverTime: string;
};
type ParticipantStatus = {
  isMember: boolean;
  joinUrl: string;
  entry: { entry_code: string; submitted_at: string; notification_status: string } | null;
  pendingTieDecision: { id: number; method: string; additional_question: string | null; additional_answer: string | null } | null;
};

const api = async <T,>(url: string, options: RequestInit = {}, authenticated = false): Promise<T> => {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("content-type", "application/json");
  if (authenticated) headers.set("x-telegram-init-data", window.Telegram?.WebApp?.initData ?? "");
  const response = await fetch(url, { ...options, headers });
  const body = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
};

function localTime(value: string | null | undefined) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Not recorded";
  return new Intl.DateTimeFormat("en-ET", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Addis_Ababa"
  }).format(date) + " EAT";
}

function toEATInput(value: unknown) {
  if (typeof value !== "string" || !value) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(value));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

function Countdown({ target, offset }: { target: string | null; offset: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (!target) return <span>Not scheduled yet</span>;
  const remaining = Math.max(0, new Date(target).getTime() - (now + offset));
  const days = Math.floor(remaining / 86_400_000);
  const hours = Math.floor((remaining % 86_400_000) / 3_600_000);
  const minutes = Math.floor((remaining % 3_600_000) / 60_000);
  const seconds = Math.floor((remaining % 60_000) / 1000);
  return <span aria-live="off">{days ? `${days}d ` : ""}{String(hours).padStart(2, "0")}:{String(minutes).padStart(2, "0")}:{String(seconds).padStart(2, "0")}</span>;
}

export function App() {
  const [dark, setDark] = useState(() => localStorage.getItem("challenge-theme") !== "light");
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [status, setStatus] = useState<ParticipantStatus | null>(null);
  const [offset, setOffset] = useState(0);
  const [showRules, setShowRules] = useState(false);
  const [showQuestions, setShowQuestions] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState("");
  const [answers, setAnswers] = useState(["", "", "", "", ""]);
  const [pasteAttempted, setPasteAttempted] = useState(false);
  const [profile, setProfile] = useState({ fullName: "", phone: "", telegramUsername: "" });
  const [tieAnswer, setTieAnswer] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [isAdminPage, setIsAdminPage] = useState(() => window.location.pathname.startsWith("/admin"));
  const navigateView = (admin: boolean) => {
    window.history.pushState(null, "", admin ? "/admin" : "/");
    setIsAdminPage(admin);
    window.scrollTo(0, 0);
  };
  useEffect(() => {
    const onPopState = () => setIsAdminPage(window.location.pathname.startsWith("/admin"));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const webApp = window.Telegram?.WebApp;
    webApp?.ready();
    webApp?.expand();
  }, []);
  useEffect(() => {
    localStorage.setItem("challenge-theme", dark ? "dark" : "light");
  }, [dark]);

  const refresh = useCallback(async () => {
    try {
      const next = await api<Campaign>("/api/campaign");
      setCampaign(next);
      setOffset(Date.parse(next.serverTime) - Date.now());
      if (window.Telegram?.WebApp?.initData) {
        const me = await api<ParticipantStatus>("/api/participants/me", {}, true);
        setStatus(me);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load the campaign");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => { void refresh(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setMessage("");
    setSubmitting(true);
    try {
      const result = await api<{ entryCode: string; submittedAt: string; notificationStatus: string; message: string }>(
        "/api/submissions",
        { method: "POST", body: JSON.stringify({ ...profile, answers, agreement: agreed ? agreementText : "" }) },
        true
      );
      setStatus((current) => current ? { ...current, entry: {
        entry_code: result.entryCode, submitted_at: result.submittedAt, notification_status: result.notificationStatus
      } } : current);
      setMessage(`${result.message} Entry ID: ${result.entryCode}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Submission failed. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const retryNotification = async () => {
    try {
      await api("/api/participants/me/notification/retry", { method: "POST" }, true);
      await refresh();
      setMessage("Confirmation sent.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not send confirmation.");
    }
  };
  const submitTieAnswer = async () => {
    const decision = status?.pendingTieDecision;
    if (!decision) return;
    try {
      const route = decision.method === "unanimous_split"
        ? `/api/participants/me/tie-consent/${decision.id}`
        : `/api/participants/me/tie-answer/${decision.id}`;
      await api(route, {
        method: "POST",
        ...(decision.method === "additional_question" ? { body: JSON.stringify({ answer: tieAnswer }) } : {})
      }, true);
      setStatus({ ...status!, pendingTieDecision: null });
      setTieAnswer("");
      setMessage(decision.method === "unanimous_split"
        ? "Your agreement to split the prize equally has been recorded."
        : "Your tie-break answer has been recorded.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record your agreement.");
    }
  };

  return (
    <div className={dark ? "app dark" : "app light"}>
      <header className="topbar">
        <a className="brand" href="/" onClick={(event) => { event.preventDefault(); navigateView(false); }} aria-label="Campus Challenge home"><img className="campus-logo" src="/campus-logo.png" alt="Campus" /><span>Challenge</span></a>
        <div className="header-actions">
          {window.Telegram?.WebApp?.initData && !isAdminPage && <a className="text-button" href="/admin" onClick={(event) => { event.preventDefault(); navigateView(true); }}>Administration</a>}
          <span className={`state-badge ${campaign?.state ?? "upcoming"}`}>{campaign?.state ?? "loading"}</span>
          <button className="icon-button" type="button" onClick={() => setDark(!dark)} aria-label={`Switch to ${dark ? "light" : "dark"} theme`}>{dark ? "☀" : "☾"}</button>
        </div>
      </header>
      {isAdminPage
        ? <AdminPanel onBack={() => navigateView(false)} />
        : <main className="main-content">
            <section className="hero">
              <div className="eyebrow">ONE CAMPAIGN · ONE WINNER</div>
              <h1>Campus <span>300 ETB</span><br />Challenge</h1>
              <p className="hero-copy">{campaign?.introduction ?? "A focused challenge for our community."}</p>
              <div className="prize-card">
                <div className="prize-icon" aria-hidden="true">★</div>
                <div><small>CAMPAIGN PRIZE</small><strong>{campaign?.prizeAmount ?? 300} ETB</strong></div>
                <span className="prize-single">1 WINNER</span>
              </div>
            </section>
            <section className="campaign-card">
              <div className="card-heading"><div><span className="eyebrow">CAMPAIGN STATUS</span><h2>{campaign?.state === "active" ? "Time remaining" : campaign?.state === "ended" ? "Challenge ended" : "Starts in"}</h2></div>
                <span className={`state-dot ${campaign?.state ?? "upcoming"}`}></span></div>
              <div className="countdown"><Countdown target={campaign?.state === "active" ? campaign.endsAt : campaign?.scheduledAt ?? null} offset={offset} /></div>
              <p className="time-caption">{campaign?.state === "active" ? `Ends ${localTime(campaign.endsAt)}` : campaign?.state === "ended" ? "The campaign has ended." : campaign?.openingPendingReview ? "Opening is awaiting its final campaign readiness review." : campaign?.scheduledAt ? `Scheduled ${localTime(campaign.scheduledAt)}` : "Opening time not scheduled yet."}</p>
              <div className="info-row"><span>Campaign duration</span><strong>72 hours</strong></div>
              <div className="info-row"><span>Questions</span><strong>5 · 1 point each</strong></div>
              {campaign && campaign.state !== "ended" && <button className="text-button" type="button" onClick={() => setShowQuestions(!showQuestions)} aria-expanded={showQuestions} aria-controls="question-overview">{showQuestions ? "Hide questions" : "View questions"}</button>}
              <button className="text-button" onClick={() => setShowRules(!showRules)} aria-expanded={showRules}>{showRules ? "Hide" : "Read"} campaign rules <span aria-hidden="true">↗</span></button>
            </section>
            {showQuestions && campaign && campaign.state !== "ended" && <section id="question-overview" className="rules-card" aria-label="Challenge questions">
              <div className="eyebrow">CHALLENGE QUESTIONS</div><h2>{campaign.state === "active" ? "Questions" : "Question preview"}</h2>
              {campaign.state === "active"
                ? <ol>{campaign.questions.map((question) => <li key={question.position}>{question.question_text}</li>)}</ol>
                : <><p>Actual questions will appear when the campaign opens. The form is available during the active period.</p>
                    <ol><li>Upcoming service guess 1</li><li>Upcoming service guess 2</li><li>Upcoming service guess 3</li><li>Logic question 1</li><li>Logic question 2</li></ol></>}
            </section>}
            {showRules && <section className="rules-card" aria-label="Campaign rules"><div className="eyebrow">PLEASE READ BEFORE ENTERING</div><h2>Campaign rules</h2><ol>{(campaign?.rules ?? []).map((rule, index) => <li key={index}>{rule}</li>)}</ol></section>}
            {campaign?.state === "active" && <section className="form-card">
              <div className="eyebrow">YOUR ENTRY</div><h2>Join the challenge</h2>
              {!window.Telegram?.WebApp?.initData
                ? <div className="notice">Open this page from the official Telegram Mini App to authenticate and submit.</div>
                : status === null
                  ? <div className="notice">Telegram authentication could not be verified. Reopen the campaign from Telegram and try again.</div>
                : status?.entry
                  ? <div className="success-panel"><span className="success-icon">✓</span><h3>Entry received</h3><p>Your entry ID</p><strong className="entry-code">{status.entry.entry_code}</strong><p>Submitted {localTime(status.entry.submitted_at)}</p>{status.entry.notification_status !== "sent" && <button className="secondary-button" onClick={() => void retryNotification()}>Retry Telegram confirmation</button>}</div>
                  : status?.isMember === false
                    ? <div className="notice">Join the official channel before submitting.<a className="primary-button" href={status.joinUrl} target="_blank" rel="noreferrer">Join channel</a><button className="secondary-button" onClick={() => void refresh()}>I joined — check membership</button></div>
                    : <form className="entry-form" onSubmit={(event) => void submit(event)}>
                        <p className="small-muted integrity-note">Answer independently. Please do not screenshot, copy, or share the challenge questions or answers with other participants.</p>
                        <div className="form-grid">
                          <label>Full name<input autoComplete="name" required maxLength={120} value={profile.fullName} onChange={(e) => setProfile({ ...profile, fullName: e.target.value })} /></label>
                          <label>Phone number<input autoComplete="tel" required maxLength={32} type="tel" value={profile.phone} onChange={(e) => setProfile({ ...profile, phone: e.target.value })} /></label>
                        </div>
                        <label>Telegram username<input required maxLength={32} placeholder="@username" value={profile.telegramUsername} onChange={(e) => setProfile({ ...profile, telegramUsername: e.target.value })} /></label>
                        {campaign.questions.map((question, index) => <div className="challenge-question" key={question.position} onCopy={(event) => event.preventDefault()} onCut={(event) => event.preventDefault()} onContextMenu={(event) => event.preventDefault()} onDragStart={(event) => event.preventDefault()}>
                          <div className="question-prompt"><span className="question-label">Question {index + 1}</span><p>{question.question_text}</p><span className="question-watermark" aria-hidden="true">CAMPUS CHALLENGE · {profile.telegramUsername || "PARTICIPANT"}</span></div>
                          <label>Your answer<textarea required rows={3} maxLength={500} value={answers[index]} onChange={(e) => setAnswers(answers.map((answer, i) => i === index ? e.target.value : answer))} onPaste={(event) => { event.preventDefault(); setPasteAttempted(true); }} /></label>
                        </div>)} 
                        {pasteAttempted && <div className="notice paste-warning" role="status">Pasting is disabled in answer fields. Please enter your answers yourself.</div>}
                        <label className="agreement"><input type="checkbox" required checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /><span>{agreementText}</span></label>
                        <details><summary>Read campaign rules</summary><ol>{(campaign.rules ?? []).map((rule, index) => <li key={index}>{rule}</li>)}</ol></details>
                        <button className="primary-button submit-button" disabled={submitting}>{submitting ? "Submitting…" : "Submit my entry"}</button>
                      </form>}
            </section>}
            {campaign?.state !== "active" && status?.entry && <section className="form-card success-panel">
              <span className="success-icon">✓</span><h3>Entry received</h3><p>Your entry ID</p>
              <strong className="entry-code">{status.entry.entry_code}</strong>
              <p>Submitted {localTime(status.entry.submitted_at)}</p>
              {status.entry.notification_status !== "sent" &&
                <button className="secondary-button" onClick={() => void retryNotification()}>Retry Telegram confirmation</button>}
            </section>}
            {campaign?.state === "ended" && <section className="notice ended-notice">{campaign.endedAnnouncement}</section>}
            {status?.pendingTieDecision && <section className="notice split-notice"><strong>Tie-break decision</strong>
              {status.pendingTieDecision.method === "unanimous_split"
                ? <><p>The tied participants are being asked whether they agree to split the prize equally.</p><button className="secondary-button" onClick={() => void submitTieAnswer()}>I agree to an equal split</button></>
                : <><p>{status.pendingTieDecision.additional_question}</p><label>Your answer<textarea rows={3} maxLength={500} required value={tieAnswer} onChange={(e) => setTieAnswer(e.target.value)} onPaste={(event) => { event.preventDefault(); setMessage("Pasting is disabled. Please enter your tie-break answer yourself."); }} /></label><button className="secondary-button" disabled={!tieAnswer.trim()} onClick={() => void submitTieAnswer()}>Submit tie-break answer</button></>}
            </section>}
            {message && <div className="toast" role="status">{message}</div>}
            {loading && <div className="loading" role="status">Loading campaign…</div>}
            <footer><span>Campus 300 ETB Challenge</span><span>Times shown in East Africa Time</span></footer>
          </main>}
    </div>
  );
}

type AdminCampaign = { campaign: Record<string, unknown>; questions: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>> };
type SubmissionList = { items: Array<Record<string, unknown>>; total: number; page: number; pageSize: number };
type AdminOverview = { submissionCount: number; fullyReviewedCount: number; topScore: number };

function AdminPanel({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<AdminCampaign | null>(null);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [list, setList] = useState<SubmissionList | null>(null);
  const [search, setSearch] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [sort, setSort] = useState("newest");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  const [questionPosition, setQuestionPosition] = useState(1);
  const [questionText, setQuestionText] = useState("");
  const [criteria, setCriteria] = useState("");
  const [explanation, setExplanation] = useState("");
  const [introduction, setIntroduction] = useState("");
  const [notice, setNotice] = useState("");
  const [activationFeedback, setActivationFeedback] = useState("");
  const [questionFeedback, setQuestionFeedback] = useState("");
  const [activating, setActivating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [date, setDate] = useState("");
  const [tab, setTab] = useState("submissions");
  const [tieParticipants, setTieParticipants] = useState("");
  const [tieMethod, setTieMethod] = useState("additional_question");
  const [tieQuestion, setTieQuestion] = useState("");
  const [tieAnswers, setTieAnswers] = useState<Record<string, { answer: string; score: string }>>({});
  const [winnerData, setWinnerData] = useState<Record<string, unknown> | null>(null);
  const [winnerParticipant, setWinnerParticipant] = useState("");
  const [reward, setReward] = useState({ participantId: "", amountEtb: "300", payee: "", reference: "", status: "pending", paidAt: "" });
  const token = window.Telegram?.WebApp?.initData ?? "";
  const initializedQuestion = useRef(false);

  const load = useCallback(async () => {
    try {
      const [admin, submissions, summary] = await Promise.all([
        api<AdminCampaign>("/api/admin/campaign", {}, true),
        api<SubmissionList>(`/api/admin/submissions?page=${page}&pageSize=25&search=${encodeURIComponent(searchQuery)}&sort=${sort}`, {}, true),
        api<AdminOverview>("/api/admin/overview", {}, true)
      ]);
      setData(admin);
      setList(submissions);
      setOverview(summary);
      if (!initializedQuestion.current) {
        const currentQuestion = admin.questions.find((item) => item.position === questionPosition);
        setQuestionText(String(currentQuestion?.question_text ?? ""));
        setCriteria(Array.isArray(currentQuestion?.private_criteria) ? (currentQuestion.private_criteria as string[]).join("\n") : "");
        setExplanation(String(currentQuestion?.explanation ?? ""));
        initializedQuestion.current = true;
      }
      setIntroduction(String(admin.campaign.introduction ?? ""));
      setDate(toEATInput(admin.campaign.scheduled_at));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Admin access failed");
    } finally {
      setLoading(false);
    }
  }, [page, searchQuery, sort]);
  useEffect(() => {
    if (!token) { setLoading(false); setNotice("Open this admin page from an allowlisted Telegram account in the Mini App."); return; }
    void load();
  }, [load, token]);
  const loadWinner = useCallback(async () => {
    try { setWinnerData(await api("/api/admin/winner", {}, true)); }
    catch (error) { setNotice(error instanceof Error ? error.message : "Could not load winner records"); }
  }, []);
  useEffect(() => { if (tab === "winner" && token) void loadWinner(); }, [loadWinner, tab, token]);

  const run = async (url: string, method: string, body?: unknown) => {
    try {
      const response = await api<{ inviteLink?: string }>(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, true);
      setNotice(response.inviteLink ? `Tracked campaign invite link: ${response.inviteLink}` : "Saved.");
      await load();
      if (tab === "winner") await loadWinner();
      return { ok: true, message: "Saved." };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Request failed";
      setNotice(message);
      return { ok: false, message };
    }
  };
  const searchSubmissions = () => {
    setPage(1);
    setSearchQuery(search);
  };
  const openSubmission = async (id: string) => {
    try { setSelected(await api(`/api/admin/submissions/${id}`, {}, true)); }
    catch (error) { setNotice(error instanceof Error ? error.message : "Could not load submission"); }
  };
  const missingQuestions = (data?.questions ?? []).filter((item) =>
    !item.approved || !String(item.question_text ?? "").trim() ||
    !Array.isArray(item.private_criteria) || item.private_criteria.length === 0
  );
  const readyToActivate = data?.questions.length === 5 && missingQuestions.length === 0;
  const selectQuestion = (position: number, jump = false) => {
    const found = data?.questions.find((item) => Number(item.position) === position);
    if (!found) return;
    setQuestionPosition(position);
    setQuestionText(String(found.question_text ?? ""));
    setCriteria(Array.isArray(found.private_criteria) ? (found.private_criteria as string[]).join("\n") : "");
    setExplanation(String(found.explanation ?? ""));
    setQuestionFeedback("");
    if (jump) requestAnimationFrame(() => {
      document.getElementById("question-editor")?.scrollIntoView({ behavior: "smooth", block: "start" });
      document.getElementById("question-text")?.focus({ preventScroll: true });
    });
  };
  const question = data?.questions.find((item) => item.position === questionPosition);
  const rankings = useMemo(() => list?.items ?? [], [list]);

  if (loading) return <main className="admin-wrap"><div className="loading">Loading admin…</div></main>;
  return <main className="admin-wrap">
    <div className="admin-title"><div><div className="eyebrow">RESTRICTED ACCESS</div><h1>Campaign administration</h1></div><a className="text-button" href="/" onClick={(event) => { event.preventDefault(); onBack(); }}>← Participant view</a></div>
    {notice && <div className="notice" role="status">{notice}</div>}
    {!token && <div className="notice">Open the challenge through the Telegram bot, then choose Administration to view the five question slots. This page cannot load private questions in a regular browser.</div>}
    {data && <>
      <section className="admin-card"><div className="eyebrow">CAMPAIGN OVERVIEW</div><div className="admin-grid">
        <div><strong>{overview?.submissionCount ?? 0}</strong><div className="small-muted">Entries</div></div>
        <div><strong>{overview?.fullyReviewedCount ?? 0}</strong><div className="small-muted">Fully reviewed</div></div>
        <div><strong>{overview?.topScore ?? 0}/5</strong><div className="small-muted">Current top score</div></div>
      </div></section>
      <section className="admin-card">
        <div className="card-heading"><div><div className="eyebrow">CAMPAIGN SETTINGS</div><h2>{String(data.campaign.state).toUpperCase()}</h2></div><span>{String(data.campaign.state) === "active" ? `Ends ${localTime(String(data.campaign.ends_at))}` : data.campaign.scheduled_at ? `Scheduled ${localTime(data.campaign.scheduled_at as string)}` : "No opening time scheduled"}</span></div>
        <div className="admin-grid"><label>Set opening time (EAT)<input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} /></label><button className="primary-button" disabled={!date} onClick={() => void run("/api/admin/campaign", "PATCH", { scheduledAt: new Date(`${date}:00+03:00`).toISOString() })}>Save schedule</button><button className="secondary-button" disabled={!date} onClick={() => {
          setDate("");
          void run("/api/admin/campaign", "PATCH", { scheduledAt: null });
        }}>Clear schedule</button></div>
        <label>Ended announcement<textarea rows={2} defaultValue={String(data.campaign.ended_announcement ?? "")} id="announcement" /></label>
        <button className="secondary-button" onClick={() => {
          const input = document.getElementById("announcement") as HTMLTextAreaElement;
          void run("/api/admin/campaign", "PATCH", { endedAnnouncement: input.value });
        }}>Save announcement</button>
        <label>Campaign introduction<textarea rows={2} value={introduction} onChange={(e) => setIntroduction(e.target.value)} /></label>
        <button className="secondary-button" onClick={() => void run("/api/admin/campaign", "PATCH", { introduction })}>Save introduction</button>
        {data.events?.length ? <div><h3>Campaign state history</h3><div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Time</th><th scope="col" role="columnheader">Event</th><th scope="col" role="columnheader">Transition</th></tr></thead><tbody role="rowgroup">{data.events.map((event) => <tr role="row" key={String(event.id)}><td role="cell" data-label="Time">{localTime(String(event.occurred_at))}</td><td role="cell" data-label="Event">{String(event.event_type)}</td><td role="cell" data-label="Transition">{String(event.previous_state)} → {String(event.next_state)}</td></tr>)}</tbody></table></div></div> : null}
        {String(data.campaign.state) === "upcoming" && <div className="notice" role="status">
          <strong>Opening readiness</strong>
          {readyToActivate ? <p>All five questions are approved. The campaign can be activated.</p> :
            <><p>Complete and approve these questions before activation.</p>
              <div className="admin-tabs">{missingQuestions.map((item) => <button type="button" key={Number(item.position)} onClick={() => selectQuestion(Number(item.position), true)}>Edit Q{String(item.position)}</button>)}</div></>}
          {Boolean(data.campaign.scheduled_at) && new Date(String(data.campaign.scheduled_at)).getTime() <= Date.now() &&
            <p>The scheduled time has passed. Once the final question is approved, the campaign may open automatically. Clear the schedule first if you want to review before opening.</p>}
          <button className="primary-button" type="button" disabled={!readyToActivate || activating} onClick={async () => {
            if (!window.confirm("Activate the campaign now?")) return;
            setActivating(true);
            const result = await run("/api/admin/campaign/activate", "POST");
            setActivationFeedback(result.ok ? "Campaign activation requested. Check the current state above." : result.message);
            setActivating(false);
          }}>{activating ? "Activating…" : "Activate campaign"}</button>
          {activationFeedback && <p role="status">{activationFeedback}</p>}
        </div>}
        {String(data.campaign.state) === "active" && <button className="danger-button" onClick={() => {
          if (window.confirm("End the active campaign now?")) void run("/api/admin/campaign/end", "POST");
        }}>End campaign early</button>}
      </section>
      <section className="admin-card">
        <div className="eyebrow">PRIVATE QUESTION CONFIGURATION</div><h2>Approved questions and criteria</h2>
        <div className="admin-grid" aria-label="Question configuration status">
          {data.questions.map((item) => <button type="button" key={Number(item.position)} className="secondary-button" onClick={() => selectQuestion(Number(item.position), true)}>
            Q{String(item.position)} · {String(item.kind)} · {item.approved ? "Approved" : "Needs review"}
          </button>)}
        </div>
        <div id="question-editor" className="admin-grid"><label>Question position<select value={questionPosition} onChange={(e) => selectQuestion(Number(e.target.value))}>{data.questions.map((item) => <option value={Number(item.position)} key={Number(item.position)}>Q{String(item.position)} · {String(item.kind)}</option>)}</select></label><span className="small-muted">Criteria remain server-side and are never returned to participants.</span></div>
        <label>Question text<input id="question-text" value={questionText} onChange={(e) => setQuestionText(e.target.value)} /></label>
        <label>Accepted answers / scoring criteria (one per line)<textarea rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} /></label>
        <label>Private explanation<input value={explanation} onChange={(e) => setExplanation(e.target.value)} placeholder="Optional private explanation" /></label>
        <div className="small-muted">Question prompts and private accepted-answer criteria are locked at opening. Keep all public campaign copy generic; never include service names or features.</div>
        <button className="secondary-button" type="button" onClick={async () => {
          const privateCriteria = criteria.split("\n").map((value) => value.trim()).filter(Boolean);
          if (!questionText.trim() || !privateCriteria.length) {
            setQuestionFeedback("Enter the question text and at least one approved answer or criterion.");
            return;
          }
          const result = await run(`/api/admin/campaign/questions/${questionPosition}`, "PUT", {
            questionText, privateCriteria, explanation, approved: true
          });
          setQuestionFeedback(result.ok ? `Q${questionPosition} saved and approved.` : result.message);
        }}>Save and approve criteria</button>
        {questionFeedback && <div className="notice" role="status">{questionFeedback}</div>}
        <div className="small-muted">Opening is automatically blocked until all five questions, criteria, and approvals are complete.</div>
      </section>
      <nav className="admin-tabs" aria-label="Administration sections">
        {["submissions", "rankings", "winner", "membership", "retention", "audit"].map((name) => <button className={tab === name ? "selected" : ""} key={name} onClick={() => setTab(name)}>{name}</button>)}
      </nav>
      {tab === "submissions" && <section className="admin-card"><div className="card-heading"><div><div className="eyebrow">ALL ENTRIES · {list?.total ?? 0}</div><h2>Submissions</h2></div></div>
        <div className="search-row"><input placeholder="Search name, username, entry ID" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void searchSubmissions(); }} /><button className="secondary-button" onClick={() => void searchSubmissions()}>Search</button></div>
        <label>Submission order<select value={sort} onChange={(e) => { setPage(1); setSort(e.target.value); }}><option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></label>
        <div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Entry</th><th scope="col" role="columnheader">Name</th><th scope="col" role="columnheader">Participant ID</th><th scope="col" role="columnheader">Score</th><th scope="col" role="columnheader">Prize eligibility</th><th scope="col" role="columnheader">Submitted (EAT)</th></tr></thead><tbody role="rowgroup">{list?.items.map((entry) => <tr role="row" key={String(entry.submission_id)} onClick={() => void openSubmission(String(entry.submission_id))}><td role="cell" data-label="Entry"><button className="table-link">{String(entry.entry_code)}</button></td><td role="cell" data-label="Name">{String(entry.full_name)}</td><td role="cell" data-label="Participant ID">{String(entry.participant_id)}</td><td role="cell" data-label="Score">{String(entry.total_score)}/5 · {String(entry.reviewed_questions)}/5</td><td role="cell" data-label="Prize eligibility">{Number(entry.reviewed_questions) < 5 ? "Pending review" : entry.qualified ? "Eligible (3/5 minimum)" : "Not eligible (below 3/5)"}</td><td role="cell" data-label="Submitted (EAT)">{localTime(String(entry.submitted_at))}</td></tr>)}</tbody></table></div>
        <div className="search-row"><button className="secondary-button" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button><span className="small-muted">Page {page} · {list?.total ?? 0} total entries</span><button className="secondary-button" disabled={page * (list?.pageSize ?? 25) >= (list?.total ?? 0)} onClick={() => setPage(page + 1)}>Next</button></div>
        {selected && <div className="detail-panel"><button className="text-button" onClick={() => setSelected(null)}>Close details ×</button><h3>{String((selected.submission as Record<string, unknown>).entry_code)} · {String((selected.submission as Record<string, unknown>).full_name)}</h3><p>{String((selected.submission as Record<string, unknown>).phone)} · @{String((selected.submission as Record<string, unknown>).telegram_username)}</p><p>Telegram ID: {String((selected.submission as Record<string, unknown>).telegram_user_id)}</p><p>Agreement: {String((selected.submission as Record<string, unknown>).agreement_text)} · {localTime(String((selected.submission as Record<string, unknown>).agreement_accepted_at))}</p><p>Submitted: {localTime(String((selected.submission as Record<string, unknown>).submitted_at))}</p>
          <h4>Score review history</h4>{((selected.scoreHistory ?? []) as Array<Record<string, unknown>>).length === 0
            ? <p className="small-muted">No scores have been recorded.</p>
            : <div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Question</th><th scope="col" role="columnheader">Score</th><th scope="col" role="columnheader">Reviewer ID</th><th scope="col" role="columnheader">Reviewed (EAT)</th><th scope="col" role="columnheader">Notes</th></tr></thead><tbody role="rowgroup">{((selected.scoreHistory ?? []) as Array<Record<string, unknown>>).map((item) =>
              <tr role="row" key={String(item.id)}><td role="cell" data-label="Question">Q{String(item.position)}</td><td role="cell" data-label="Score">{String(item.score)}</td><td role="cell" data-label="Reviewer ID">{String(item.reviewer_telegram_id)}</td><td role="cell" data-label="Reviewed (EAT)">{localTime(String(item.reviewed_at))}</td><td role="cell" data-label="Notes">{String(item.notes)}</td></tr>)}</tbody></table></div>}
          {((selected.submission as Record<string, unknown>).answers as Array<Record<string, unknown>>).map((item) => <div className="answer-review" key={String(item.position)}><strong>Q{String(item.position)}: {String(item.question)}</strong><p>{String(item.answer)}</p><label>Score<select id={`score-${String(item.position)}`} defaultValue=""><option value="">Choose score…</option><option value="0">0</option><option value="1">1</option></select></label><label>Review notes<input id={`notes-${String(item.position)}`} /></label><button className="secondary-button" onClick={() => {
            const scoreText = (document.getElementById(`score-${String(item.position)}`) as HTMLSelectElement).value;
            if (scoreText !== "0" && scoreText !== "1") { setNotice("Choose a score of 0 or 1 before saving."); return; }
            const score = Number(scoreText);
            const notes = (document.getElementById(`notes-${String(item.position)}`) as HTMLInputElement).value;
            void run(`/api/admin/submissions/${String((selected.submission as Record<string, unknown>).id)}/scores/${String(item.position)}`, "PUT", { score, notes });
          }}>Record score review</button></div>)}
        </div>}
      </section>}
      {tab === "rankings" && <section className="admin-card"><div className="eyebrow">CURRENT SCORES</div><h2>Rankings</h2><div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Entry</th><th scope="col" role="columnheader">Name</th><th scope="col" role="columnheader">Score</th><th scope="col" role="columnheader">Reviewed</th></tr></thead><tbody role="rowgroup">{rankings.map((row) => <tr role="row" key={String(row.submission_id)}><td role="cell" data-label="Entry">{String(row.entry_code)}</td><td role="cell" data-label="Name">{String(row.full_name)}</td><td role="cell" data-label="Score">{String(row.total_score)}/5</td><td role="cell" data-label="Reviewed">{String(row.reviewed_questions)}/5</td></tr>)}</tbody></table></div><button className="secondary-button" onClick={async () => {
        try { const result = await api<{ rankings: Array<Record<string, unknown>> }>("/api/admin/rankings", {}, true); setList({ items: result.rankings, total: result.rankings.length, page: 1, pageSize: result.rankings.length }); }
        catch (error) { setNotice(error instanceof Error ? error.message : "Could not load rankings"); }
      }}>Refresh complete rankings</button></section>}
      {tab === "winner" && <section className="admin-card"><div className="eyebrow">WINNER & REWARD</div><h2>Resolve outcome</h2>
        <p className="small-muted">Current eligible tied participant IDs: {((winnerData?.eligibleParticipantIds ?? []) as number[]).join(", ") || "None"}</p>
        <button className="text-button" onClick={() => setTieParticipants(((winnerData?.eligibleParticipantIds ?? []) as number[]).join(", "))}>Use current tied group</button>
        <label>Participant database IDs tied for top score (comma-separated)<input value={tieParticipants} onChange={(e) => setTieParticipants(e.target.value)} /></label>
        <label>Tie method<select value={tieMethod} onChange={(e) => setTieMethod(e.target.value)}><option value="additional_question">Additional question (default)</option><option value="unanimous_split">Equal split (requires every participant's consent)</option></select></label>
        {tieMethod === "additional_question" && <label>Additional question<input value={tieQuestion} onChange={(e) => setTieQuestion(e.target.value)} /></label>}
        <button className="secondary-button" onClick={() => void run("/api/admin/winner/tie-decision", "POST", {
          method: tieMethod, participantIds: tieParticipants.split(",").map(Number).filter(Number.isSafeInteger),
          ...(tieQuestion ? { additionalQuestion: tieQuestion } : {})
        })}>Create tie decision</button>
        {(winnerData?.tieDecisions as Array<Record<string, unknown>> | undefined)?.map((decision) => {
          const participants = (decision.participants ?? []) as Array<Record<string, unknown>>;
          const isSplit = decision.method === "unanimous_split";
          const allAgreed = participants.length > 0 && participants.every((participant) => participant.agreedToSplit === true);
          const tieScores = participants.map((participant) => {
            const localScore = tieAnswers[`${String(decision.id)}:${Number(participant.participantId)}`]?.score;
            return decision.status === "pending"
              ? localScore ?? ""
              : participant.score === null || participant.score === undefined ? "" : String(participant.score);
          });
          const validScores = tieScores.length > 1 && tieScores.every((score) => score !== "");
          const uniqueTopScore = tieScores.filter((score) => score === "1").length === 1;
          return <div className="detail-panel" key={String(decision.id)}>
            <strong>{String(decision.method).replaceAll("_", " ")} · {String(decision.status)}</strong>
            {Boolean(decision.additional_question) && <p>{String(decision.additional_question)}</p>}
            {(decision.result as Record<string, unknown> | null)?.outcome === "no_unique_winner" &&
              <p className="notice">No unique winner from this question. Create another question for the remaining tied group shown above.</p>}
            {participants.map((participant) => {
              const participantId = Number(participant.participantId);
              const resultKey = `${String(decision.id)}:${participantId}`;
              const result = tieAnswers[resultKey] ?? { answer: "", score: "" };
              return <div className="answer-review" key={participantId}><span>Participant #{participantId}{isSplit ? ` · agreed: ${String(participant.agreedToSplit === true)}${participant.agreedAt ? ` at ${localTime(String(participant.agreedAt))}` : ""}` : ""}</span>
                  {!isSplit && <><p>Submitted answer: {String(participant.answer || "Waiting for answer")}</p><select aria-label={`Additional score for participant ${participantId}`} value={decision.status === "pending" ? result.score : (participant.score === null || participant.score === undefined ? "" : String(participant.score))} disabled={decision.status !== "pending"} onChange={(e) => setTieAnswers({ ...tieAnswers, [resultKey]: { ...result, score: e.target.value } })}><option value="">Score…</option><option value="0">0</option><option value="1">1</option></select></>}
              </div>;
            })}
            {decision.status === "pending" && <button className="secondary-button" disabled={isSplit ? !allAgreed : !validScores} onClick={() => void run(`/api/admin/winner/tie-decision/${String(decision.id)}/resolve`, "POST", {
              participants: participants.map((participant) => {
                const participantId = Number(participant.participantId);
                const value = tieAnswers[`${String(decision.id)}:${participantId}`] ?? { answer: "", score: "" };
                  return { participantId, ...(isSplit ? {} : { score: Number(value.score) }) };
              })
              })}>{isSplit ? "Resolve unanimous split" : uniqueTopScore ? "Resolve additional question" : "Record results and continue tie-break"}</button>}
          </div>;
        })}
        <div className="admin-grid"><label>Unique top participant ID<input value={winnerParticipant} onChange={(e) => setWinnerParticipant(e.target.value)} /></label><button className="secondary-button" onClick={() => void run("/api/admin/winner/select", "POST", { participantId: Number(winnerParticipant) })}>Select sole highest scorer</button></div>
        {(winnerData?.winners as Array<Record<string, unknown>> | undefined)?.map((winner) => <p key={String(winner.id)}>Resolved winner: {String(winner.full_name)} · {String(winner.method)}</p>)}
        {(() => {
          const selectedWinner = ((winnerData?.winners ?? []) as Array<Record<string, unknown>>)
            .find((item) => Number(item.participant_id) === Number(reward.participantId));
          return selectedWinner?.expected_share
            ? <div className="small-muted">Equal split amount for this winner: {String(selectedWinner.expected_share)} ETB.</div>
            : null;
        })()}
        <h3>Record reward</h3><div className="admin-grid"><label>Winner participant ID<input value={reward.participantId} onChange={(e) => setReward({ ...reward, participantId: e.target.value })} /></label><label>Amount ETB<input type="number" min="0.000001" max="300" step="0.000001" value={reward.amountEtb} onChange={(e) => setReward({ ...reward, amountEtb: e.target.value })} /></label><label>Payee<input value={reward.payee} onChange={(e) => setReward({ ...reward, payee: e.target.value })} /></label><label>Payment status<select value={reward.status} onChange={(e) => setReward({ ...reward, status: e.target.value })}><option value="pending">Pending</option><option value="paid">Paid</option><option value="cancelled">Cancelled</option></select></label><label>Paid at (EAT)<input type="datetime-local" value={reward.paidAt} onChange={(e) => setReward({ ...reward, paidAt: e.target.value })} /></label><label>Payment reference<input value={reward.reference} onChange={(e) => setReward({ ...reward, reference: e.target.value })} /></label></div>
        <button className="secondary-button" onClick={() => void run("/api/admin/rewards", "POST", {
          ...reward,
          participantId: Number(reward.participantId),
          amountEtb: Number(reward.amountEtb),
          paidAt: reward.status === "paid" && reward.paidAt ? new Date(`${reward.paidAt}:00+03:00`).toISOString() : undefined
        })}>Record reward</button>
        <div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Winner</th><th scope="col" role="columnheader">Amount</th><th scope="col" role="columnheader">Status</th><th scope="col" role="columnheader">Paid at (EAT)</th><th scope="col" role="columnheader">Payee / reference</th></tr></thead><tbody role="rowgroup">{((winnerData?.rewards ?? []) as Array<Record<string, unknown>>).map((item) =>
          <tr role="row" key={String(item.id)}><td role="cell" data-label="Winner">{String(item.full_name)}</td><td role="cell" data-label="Amount">{String(item.amount_etb)} ETB</td><td role="cell" data-label="Status">{String(item.status)}</td><td role="cell" data-label="Paid at (EAT)">{item.paid_at ? localTime(String(item.paid_at)) : "—"}</td><td role="cell" data-label="Payee / reference">{String(item.payee)} · {String(item.reference ?? "No reference")}</td></tr>)}</tbody></table></div>
        <button className="secondary-button" onClick={() => void run("/api/admin/telegram/invite-links", "POST")}>Create tracked campaign invite link</button>
      </section>}
      {tab === "membership" && <MembershipPanel />}
      {tab === "retention" && <RetentionPanel />}
      {tab === "audit" && <AuditPanel />}
    </>}
  </main>;
}

function AuditPanel() {
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const load = useCallback(async (before?: string) => {
    setLoading(true);
    try {
      const result = await api<{ items: Array<Record<string, unknown>> }>(
        `/api/admin/audit?limit=100${before ? `&before=${before}` : ""}`, {}, true
      );
      setItems((current) => before ? [...current, ...result.items] : result.items);
      setHasMore(result.items.length === 100);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Audit history unavailable");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const oldestId = items[items.length - 1]?.id;
  return <section className="admin-card"><div className="eyebrow">AUDIT TRAIL</div><h2>Administrator actions</h2>{error && <p>{error}</p>}<div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Time</th><th scope="col" role="columnheader">Administrator</th><th scope="col" role="columnheader">Action</th><th scope="col" role="columnheader">Details</th></tr></thead><tbody role="rowgroup">{items.map((item) => <tr role="row" key={String(item.id)}><td role="cell" data-label="Time">{localTime(String(item.created_at))}</td><td role="cell" data-label="Administrator">{String(item.admin_telegram_id)}</td><td role="cell" data-label="Action">{String(item.action)}</td><td role="cell" data-label="Details"><code>{JSON.stringify(item.details)}</code></td></tr>)}</tbody></table></div>
    {hasMore && <button className="secondary-button" disabled={loading || oldestId === undefined} onClick={() => { if (oldestId !== undefined) void load(String(oldestId)); }}>{loading ? "Loading…" : "Load older audit entries"}</button>}
  </section>;
}

function MembershipPanel() {
  const [result, setResult] = useState<{ items: Array<Record<string, unknown>>; note: string } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    void api<{ items: Array<Record<string, unknown>>; note: string }>("/api/admin/membership", {}, true)
      .then(setResult).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Membership history unavailable"));
  }, []);
  return <section className="admin-card"><div className="eyebrow">OBSERVED MEMBERSHIP</div><h2>Membership and invite attribution</h2>
    {error && <p>{error}</p>}<div className="small-muted">{result?.note}</div>
    <div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Telegram ID</th><th scope="col" role="columnheader">Classification</th><th scope="col" role="columnheader">Baseline observed (EAT)</th><th scope="col" role="columnheader">Latest status / time</th></tr></thead><tbody role="rowgroup">{result?.items.map((item) =>
      <tr role="row" key={String(item.telegram_user_id)}><td role="cell" data-label="Telegram ID">{String(item.telegram_user_id)}</td><td role="cell" data-label="Classification">{String(item.classification)}</td><td role="cell" data-label="Baseline observed (EAT)">{item.baseline_observed_at ? localTime(String(item.baseline_observed_at)) : "—"}</td><td role="cell" data-label="Latest status / time">{String(item.last_observed_status ?? "not observed")}{item.last_observed_at ? ` · ${localTime(String(item.last_observed_at))}` : ""}</td></tr>)}</tbody></table></div>
  </section>;
}

function RetentionPanel() {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [outcome, setOutcome] = useState("retain");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [participantId, setParticipantId] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const load = useCallback(async () => {
    try { setData(await api("/api/admin/retention", {}, true)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Retention review unavailable"); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const saveReview = async () => {
    try {
      await api("/api/admin/retention/review", { method: "POST", body: JSON.stringify({ outcome, notes }) }, true);
      setNotes("");
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not record review"); }
  };
  const retention = data?.retention as Record<string, unknown> | undefined;
  const reviews = (data?.reviews ?? []) as Array<Record<string, unknown>>;
  return <section className="admin-card"><div className="eyebrow">CONTROLLED DATA RETENTION</div><h2>Retention review</h2>
    {error && <div className="notice">{error}</div>}
    <div className="info-row"><span>Campaign closed</span><strong>{localTime(String(retention?.ended_at ?? ""))}</strong></div>
    <div className="info-row"><span>Reward distribution complete</span><strong>{Number(retention?.winners ?? 0) > 0 && retention?.winners === retention?.paid_winners ? "Yes" : "No"}</strong></div>
    <div className="info-row"><span>Earliest review date</span><strong>{retention?.retention_review_due_at ? localTime(String(retention.retention_review_due_at)) : "Not yet established"}</strong></div>
    <div className="small-muted">{String(data?.note ?? "No records are automatically deleted; preserve financial and legal records.")}</div>
    <label>Review outcome<select value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="retain">Retain records</option><option value="preserve_financial_or_legal_records">Preserve financial/legal records</option><option value="approved_manual_review">Manual retention action reviewed</option></select></label>
    <label>Review notes<textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
    <button className="secondary-button" disabled={!notes.trim()} onClick={() => void saveReview()}>Record audited review (no deletion)</button>
    <h3>Remove participant contact details</h3>
    <p>After the retention period and an approved manual review, remove contact details for one participant. Answers, payment records and audit history remain for separate review.</p>
    <label>Participant database ID<input value={participantId} onChange={(e) => setParticipantId(e.target.value)} /></label>
    <label>Type REMOVE CONTACT DETAILS<input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} /></label>
    <button className="danger-button" disabled={!/^\d+$/.test(participantId) || confirmation !== "REMOVE CONTACT DETAILS"} onClick={async () => {
      if (!window.confirm("Permanently remove this participant's contact details?")) return;
      try {
        await api("/api/admin/retention/remove-contact", { method: "POST", body: JSON.stringify({ participantId: Number(participantId), confirmation }) }, true);
        setParticipantId(""); setConfirmation(""); setError("Contact details removed.");
      } catch (reason) { setError(reason instanceof Error ? reason.message : "Removal failed"); }
    }}>Remove contact details</button>
    <h3>Prior reviews</h3><div className="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Time</th><th scope="col" role="columnheader">Admin</th><th scope="col" role="columnheader">Outcome</th><th scope="col" role="columnheader">Notes</th></tr></thead><tbody role="rowgroup">{reviews.map((review) => <tr role="row" key={String(review.id)}><td role="cell" data-label="Time">{localTime(String(review.reviewed_at))}</td><td role="cell" data-label="Admin">{String(review.reviewed_by)}</td><td role="cell" data-label="Outcome">{String(review.outcome)}</td><td role="cell" data-label="Notes">{String(review.notes)}</td></tr>)}</tbody></table></div>
  </section>;
}

