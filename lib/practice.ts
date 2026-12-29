import type { ExamGoal } from "./family";
import { createId } from "./ids.ts";
import { parseSubject, type PracticeSubject } from "./subjects.ts";
import { thinkingKnowledge } from "./thinking-knowledge.ts";
import { nowIso } from "./time.ts";

export type PracticeMode = "diagnostic" | "daily" | "timed" | "focus";
export type PracticeOptionKey = "A" | "B" | "C" | "D" | "E";

const WEAK_BLUEPRINT_LIMIT = 3;
const SHORT_SET_SIZE = 10;

/** Official paper length / minutes for a timed Thinking Skills set. */
export function timedPaperSpec(goal: ExamGoal) {
  return goal === "oc"
    ? { questions: 30, minutes: 30, label: "30-question timed paper" }
    : { questions: 40, minutes: 40, label: "40-question timed paper" };
}

/** Official clock minutes for any timed MCQ paper. */
export function timedPaperLimitMinutes(subject: PracticeSubject, goal: ExamGoal) {
  if (subject === "reading") return goal === "oc" ? 40 : 45;
  if (subject === "mathematics") return 40;
  if (subject === "writing") return 30;
  return timedPaperSpec(goal).minutes;
}

/** True once the official timed-paper clock has run out (5s early skew allowed). */
export function timedPaperExpired(
  session: { mode: string; subject: PracticeSubject; examGoal: ExamGoal; startedAt: string },
  now = Date.now(),
) {
  if (session.mode !== "timed") return false;
  const endsAt = Date.parse(session.startedAt) + timedPaperLimitMinutes(session.subject, session.examGoal) * 60_000;
  return now + 5_000 >= endsAt;
}

export type PracticeQuestion = {
  id: string;
  version: number;
  blueprintId: string;
  blueprintVersion: number;
  prompt: string;
  optionsJson: string;
  correctOption: string;
  imageKey: string | null;
  explanationEn: string | null;
  practicePool?: "general" | "focus";
};

export type PracticeAttemptView = {
  id: string;
  questionId: string | null;
  questionVersion: number | null;
  blueprintId: string | null;
  blueprintTitle: string | null;
  skill: string | null;
  prompt: string;
  options: Record<string, string>;
  imageKey: string | null;
  selectedOption: string | null;
  correctOption: string | null;
  isCorrect: boolean | null;
  confidence: number | null;
  timeMs: number | null;
  draftNotes: string | null;
  explanationEn: string | null;
  attemptReviewEn: string | null;
  finalizedAt: string | null;
  createdAt: string;
};

export type PracticeSessionView = {
  id: string;
  profileId: string;
  examGoal: ExamGoal;
  subject: PracticeSubject;
  mode: PracticeMode;
  status: "active" | "completed" | "abandoned";
  startedAt: string;
  completedAt: string | null;
  attempts: PracticeAttemptView[];
};

export type PracticeEvidenceItem = {
  id: string;
  sessionId: string;
  mode: string;
  prompt: string;
  options: Record<string, string>;
  imageKey: string | null;
  blueprintTitle: string | null;
  skill: string | null;
  selectedOption: string;
  correctOption: string;
  isCorrect: boolean;
  confidence: number | null;
  timeMs: number | null;
  draftNotes: string | null;
  explanationEn: string | null;
  attemptReviewEn: string | null;
  finalizedAt: string;
};

export type PracticeEvidenceSession = {
  id: string;
  mode: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  total: number;
  correct: number;
  incorrect: number;
  attempts: PracticeEvidenceItem[];
};

const parentAccess = `EXISTS (
  SELECT 1 FROM guardian_grants g WHERE g.family_id = p.family_id AND g.user_id = ?
    AND g.revoked_at IS NULL
    AND (g.profile_id = p.id OR (g.profile_id IS NULL AND g.role IN ('owner', 'admin')))
)`;

type AttemptRow = {
  id: string;
  sessionId: string;
  questionId: string | null;
  questionVersion: number | null;
  blueprintId: string | null;
  blueprintVersion: number | null;
  blueprintTitle: string | null;
  skill: string | null;
  prompt: string;
  optionsJson: string;
  imageKey: string | null;
  correctOption: string;
  selectedOption: string | null;
  isCorrect: number | null;
  confidence: number | null;
  timeMs: number | null;
  draftNotes: string | null;
  explanationEn: string | null;
  attemptReviewEn: string | null;
  finalizedAt: string | null;
  createdAt: string;
  mode?: string;
};

function parseOptions(json: string) {
  try {
    const value = JSON.parse(json) as Record<string, string>;
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function toAttemptView(row: AttemptRow, revealAnswer: boolean): PracticeAttemptView {
  return {
    id: row.id,
    questionId: row.questionId,
    questionVersion: row.questionVersion,
    blueprintId: row.blueprintId,
    blueprintTitle: row.blueprintTitle,
    skill: row.skill,
    prompt: row.prompt,
    options: parseOptions(row.optionsJson),
    imageKey: row.imageKey,
    selectedOption: row.selectedOption,
    correctOption: revealAnswer || row.finalizedAt ? row.correctOption : null,
    isCorrect: row.isCorrect === null ? null : Boolean(row.isCorrect),
    confidence: row.confidence,
    timeMs: row.timeMs,
    draftNotes: row.draftNotes,
    explanationEn: row.finalizedAt ? row.explanationEn : null,
    attemptReviewEn: row.finalizedAt ? row.attemptReviewEn : null,
    finalizedAt: row.finalizedAt,
    createdAt: row.createdAt,
  };
}

function shuffleQuestions(bank: PracticeQuestion[]) {
  const copy = [...bank];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

/** Opening fingerprint so near-identical templates are not served together. */
export function thinkingStemKey(prompt: string) {
  return prompt.replace(/\s+/g, " ").trim().slice(0, 56).toLowerCase();
}

export type DiversePickItem = {
  id: string;
  blueprintId: string | null;
  prompt: string;
};

export type PracticePickMix = {
  weakIds: string[];
  recentAccuracy: number | null;
  recentBlueprintCounts?: Record<string, number>;
};

export const HIGH_ACCURACY_THRESHOLD = 0.75;

function shuffleItems<T>(bank: T[]) {
  const copy = [...bank];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap]!, copy[index]!];
  }
  return copy;
}

/** Round-robin across skills, preferring unused stem openings, then filling if needed. */
export function pickDiverseQuestions<T extends DiversePickItem>(
  bank: T[],
  limit: number,
  recentBlueprintCounts: Record<string, number> = {},
) {
  if (!bank.length || limit <= 0) return [] as T[];
  const shuffled = shuffleItems(bank);
  const groups = new Map<string, T[]>();
  for (const question of shuffled) {
    const key = question.blueprintId || "unclassified";
    const group = groups.get(key) ?? [];
    group.push(question);
    groups.set(key, group);
  }
  const orderedKeys = [...groups.keys()].sort((left, right) =>
    (recentBlueprintCounts[left] ?? 0) - (recentBlueprintCounts[right] ?? 0)
    || left.localeCompare(right),
  );
  const paper: T[] = [];
  const usedStems = new Set<string>();

  while (paper.length < limit) {
    let added = false;
    for (const key of orderedKeys) {
      const group = groups.get(key);
      if (paper.length >= limit) break;
      if (!group?.length) continue;
      const fresh = group.findIndex((question) => !usedStems.has(thinkingStemKey(question.prompt)));
      const [question] = group.splice(fresh >= 0 ? fresh : 0, 1);
      if (!question) continue;
      paper.push(question);
      usedStems.add(thinkingStemKey(question.prompt));
      added = true;
    }
    if (!added) break;
  }
  return shuffleItems(paper);
}

/**
 * Daily mix: keep testing repeated misses, and when accuracy is high,
 * spend the rest of the set probing less-seen skills for gaps.
 */
export function pickAdaptiveDailyQuestions<T extends DiversePickItem>(
  unused: T[],
  limit: number,
  mix?: PracticePickMix,
) {
  if (!mix?.weakIds.length) {
    return pickDiverseQuestions(unused, limit, mix?.recentBlueprintCounts);
  }
  const weak = new Set(mix.weakIds);
  const weakUnused = unused.filter((question) => question.blueprintId && weak.has(question.blueprintId));
  const otherUnused = unused.filter((question) => !question.blueprintId || !weak.has(question.blueprintId));
  const highAccuracy = mix.recentAccuracy != null && mix.recentAccuracy >= HIGH_ACCURACY_THRESHOLD;
  const weakSlots = weakUnused.length
    ? Math.min(weakUnused.length, highAccuracy ? 3 : 5, limit)
    : 0;
  const fromWeak = pickDiverseQuestions(weakUnused, weakSlots, mix.recentBlueprintCounts);
  const fromOther = pickDiverseQuestions(
    otherUnused,
    Math.max(0, limit - fromWeak.length),
    mix.recentBlueprintCounts,
  );
  const picked = [...fromWeak, ...fromOther];
  if (picked.length >= limit) return shuffleItems(picked).slice(0, limit);
  const used = new Set(picked.map((question) => question.id));
  const fill = pickDiverseQuestions(
    unused.filter((question) => !used.has(question.id)),
    limit - picked.length,
    mix.recentBlueprintCounts,
  );
  return shuffleItems([...picked, ...fill]);
}

export function pickQuestions(
  bank: PracticeQuestion[],
  mode: PracticeMode,
  goal: ExamGoal,
  mix?: PracticePickMix,
) {
  if (!bank.length) return [];
  if (mode === "diagnostic") return bank;
  const shuffled = shuffleQuestions(bank);
  if (mode === "timed") {
    return pickDiverseQuestions(shuffled, timedPaperSpec(goal).questions);
  }
  if (mode === "focus") {
    const reserved = shuffled.filter((question) => question.practicePool === "focus");
    const general = shuffled.filter((question) => question.practicePool !== "focus");
    if (reserved.length >= SHORT_SET_SIZE) {
      return pickDiverseQuestions(reserved, SHORT_SET_SIZE);
    }
    const fromReserved = pickDiverseQuestions(reserved, reserved.length);
    const fromGeneral = pickDiverseQuestions(general, SHORT_SET_SIZE - fromReserved.length);
    return shuffleQuestions([...fromReserved, ...fromGeneral]);
  }
  return pickAdaptiveDailyQuestions(shuffled, Math.min(SHORT_SET_SIZE, shuffled.length), mix);
}

export async function recentPracticeAccuracy(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  subject: PracticeSubject,
  limit = 40,
) {
  const row = await db.prepare(
    `SELECT AVG(is_correct) AS accuracy
     FROM (
       SELECT is_correct
       FROM practice_attempts
       WHERE profile_id = ? AND exam_goal = ? AND subject = ?
         AND finalized_at IS NOT NULL AND is_correct IS NOT NULL
       ORDER BY finalized_at DESC
       LIMIT ?
     ) recent`,
  ).bind(profileId, examGoal, subject, Math.max(1, limit)).first<{ accuracy: number | null }>();
  return row?.accuracy == null ? null : Number(row.accuracy);
}

export async function recentThinkingBlueprintCounts(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  limit = 80,
) {
  const { results } = await db.prepare(
    `SELECT blueprint_id AS blueprintId, COUNT(*) AS n
     FROM (
       SELECT blueprint_id
       FROM practice_attempts
       WHERE profile_id = ? AND exam_goal = ? AND subject = 'thinking'
         AND finalized_at IS NOT NULL AND blueprint_id IS NOT NULL
       ORDER BY finalized_at DESC
       LIMIT ?
     ) recent
     GROUP BY blueprint_id`,
  ).bind(profileId, examGoal, Math.max(1, limit)).all<{ blueprintId: string; n: number }>();
  return Object.fromEntries(results.map((row) => [row.blueprintId, Number(row.n)]));
}

/** Blueprints this learner misses most often (for focused short rounds). */
export async function listWeakBlueprintIds(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  limit = WEAK_BLUEPRINT_LIMIT,
) {
  const { results } = await db.prepare(
    `SELECT a.blueprint_id AS blueprintId, COUNT(*) AS misses
     FROM practice_attempts a
     WHERE a.profile_id = ? AND a.exam_goal = ? AND a.subject = 'thinking'
       AND a.finalized_at IS NOT NULL AND a.is_correct = 0
       AND a.selected_option IS NOT NULL
       AND a.blueprint_id IS NOT NULL
     GROUP BY a.blueprint_id
     ORDER BY misses DESC, a.blueprint_id
     LIMIT ?`,
  ).bind(profileId, examGoal, Math.max(1, limit)).all<{ blueprintId: string; misses: number }>();
  return results.map((row) => row.blueprintId);
}

export async function countUnusedWeakPracticeQuestions(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
) {
  const weakIds = await listWeakBlueprintIds(db, profileId, examGoal);
  if (!weakIds.length) return 0;
  const unused = await loadUnusedPracticeQuestions(db, profileId, examGoal, weakIds, "focus");
  return unused.length;
}

export async function learnerProfile(db: D1Database, userId: string) {
  return db.prepare(
    `SELECT p.id, p.exam_goal AS examGoal, p.nickname
     FROM learner_links l JOIN profiles p ON p.id = l.profile_id WHERE l.user_id = ?`,
  ).bind(userId).first<{ id: string; examGoal: ExamGoal; nickname: string }>();
}

/** Linked learner, or a coached child the signed-in coach can view. */
export async function resultsViewerProfile(
  db: D1Database,
  userId: string,
  preferredProfileId?: string | null,
) {
  const learner = await learnerProfile(db, userId);
  if (learner) return learner;
  if (preferredProfileId) {
    const preferred = await db.prepare(
      `SELECT p.id, p.exam_goal AS examGoal, p.nickname
       FROM coach_links c JOIN profiles p ON p.id = c.profile_id
       WHERE c.user_id = ? AND c.profile_id = ?`,
    ).bind(userId, preferredProfileId).first<{ id: string; examGoal: ExamGoal; nickname: string }>();
    if (preferred) return preferred;
  }
  return db.prepare(
    `SELECT p.id, p.exam_goal AS examGoal, p.nickname
     FROM coach_links c JOIN profiles p ON p.id = c.profile_id
     WHERE c.user_id = ?
     ORDER BY c.linked_at, p.id LIMIT 1`,
  ).bind(userId).first<{ id: string; examGoal: ExamGoal; nickname: string }>();
}

export async function activePracticeSession(db: D1Database, profileId: string, examGoal: ExamGoal) {
  return db.prepare(
    `SELECT id FROM practice_sessions
     WHERE profile_id = ? AND exam_goal = ? AND subject = 'thinking' AND status = 'active'
     ORDER BY started_at DESC LIMIT 1`,
  ).bind(profileId, examGoal).first<{ id: string }>();
}

/** Prefer an in-progress session; otherwise the most recent completed one for the learner room. */
export async function latestPracticeSession(db: D1Database, profileId: string, examGoal: ExamGoal) {
  const active = await activePracticeSession(db, profileId, examGoal);
  if (active) return active;
  return db.prepare(
    `SELECT id FROM practice_sessions
     WHERE profile_id = ? AND exam_goal = ? AND subject = 'thinking' AND status = 'completed'
     ORDER BY completed_at DESC, started_at DESC LIMIT 1`,
  ).bind(profileId, examGoal).first<{ id: string }>();
}

/** Latest active bank items whose blueprints apply to the exam goal. */
export async function loadActivePracticeQuestions(
  db: D1Database,
  blueprintIds: string[],
  examGoal: ExamGoal,
  mode: PracticeMode = "daily",
) {
  if (!blueprintIds.length) return [] as PracticeQuestion[];
  const placeholders = blueprintIds.map(() => "?").join(", ");
  const { results } = await db.prepare(
    `SELECT q.id, q.version, q.blueprint_id AS blueprintId, q.blueprint_version AS blueprintVersion,
            q.prompt, q.options_json AS optionsJson, q.correct_option AS correctOption,
            q.image_key AS imageKey, q.explanation_en AS explanationEn,
            q.practice_pool AS practicePool
     FROM practice_questions q
     WHERE q.status = 'active' AND q.subject = 'thinking'
       AND q.blueprint_id IN (${placeholders})
       AND q.version = (
         SELECT MAX(other.version) FROM practice_questions other
         WHERE other.id = q.id AND other.status = 'active' AND other.subject = 'thinking'
       )
       AND (q.exam_goal IS NULL OR q.exam_goal = ?)
       AND (q.practice_pool = 'general' OR ? = 'focus')
     ORDER BY q.blueprint_id, q.id`,
  ).bind(...blueprintIds, examGoal, mode).all<PracticeQuestion>();
  return results;
}

/** Active bank items this learner has not yet answered for the current question version. */
export async function loadUnusedPracticeQuestions(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  blueprintIds: string[],
  mode: PracticeMode = "daily",
) {
  if (!blueprintIds.length) return [] as PracticeQuestion[];
  const placeholders = blueprintIds.map(() => "?").join(", ");
  const { results } = await db.prepare(
    `SELECT q.id, q.version, q.blueprint_id AS blueprintId, q.blueprint_version AS blueprintVersion,
            q.prompt, q.options_json AS optionsJson, q.correct_option AS correctOption,
            q.image_key AS imageKey, q.explanation_en AS explanationEn,
            q.practice_pool AS practicePool
     FROM practice_questions q
     WHERE q.status = 'active' AND q.subject = 'thinking'
       AND q.blueprint_id IN (${placeholders})
       AND q.version = (
         SELECT MAX(other.version) FROM practice_questions other
         WHERE other.id = q.id AND other.status = 'active' AND other.subject = 'thinking'
       )
       AND (q.exam_goal IS NULL OR q.exam_goal = ?)
       AND (q.practice_pool = 'general' OR ? = 'focus')
       AND NOT EXISTS (
         SELECT 1 FROM practice_attempts a
         WHERE a.profile_id = ? AND a.exam_goal = ? AND a.subject = 'thinking'
           AND a.question_id = q.id AND a.question_version = q.version
           AND a.finalized_at IS NOT NULL
       )
     ORDER BY q.blueprint_id, q.id`,
  ).bind(...blueprintIds, examGoal, mode, profileId, examGoal).all<PracticeQuestion>();
  return results;
}

export async function countUnusedPracticeQuestions(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  subject: PracticeSubject = "thinking",
) {
  if (subject !== "thinking") return 0;
  const { blueprints } = await thinkingKnowledge(db, examGoal);
  const unused = await loadUnusedPracticeQuestions(
    db,
    profileId,
    examGoal,
    blueprints.map((item) => item.id),
  );
  return unused.length;
}

async function loadAttempts(db: D1Database, sessionId: string, subject: PracticeSubject = "thinking") {
  const mathematicsJoins = subject === "mathematics"
    ? `LEFT JOIN mathematics_questions mq
         ON a.subject = 'mathematics' AND mq.id = a.question_id AND mq.version = a.question_version
       LEFT JOIN mathematics_blueprints mb
         ON mb.id = mq.blueprint_id
        AND mb.version = (
          SELECT MAX(other.version) FROM mathematics_blueprints other WHERE other.id = mq.blueprint_id
        )`
    : "";
  const titleExpr = subject === "mathematics" ? "COALESCE(b.title, mb.title)" : "b.title";
  const skillExpr = subject === "mathematics" ? "COALESCE(b.skill, mb.skill)" : "b.skill";
  const { results } = await db.prepare(
    `SELECT a.id, a.session_id AS sessionId, a.question_id AS questionId, a.question_version AS questionVersion,
            a.blueprint_id AS blueprintId, a.blueprint_version AS blueprintVersion,
            ${titleExpr} AS blueprintTitle,
            ${skillExpr} AS skill,
            a.question_prompt AS prompt, a.options_json AS optionsJson,
            a.image_key AS imageKey, a.correct_option AS correctOption, a.selected_option AS selectedOption,
            a.is_correct AS isCorrect, a.confidence, a.time_ms AS timeMs, a.draft_notes AS draftNotes,
            a.explanation_en AS explanationEn, a.attempt_review_en AS attemptReviewEn,
            a.finalized_at AS finalizedAt, a.created_at AS createdAt
     FROM practice_attempts a
     LEFT JOIN thinking_blueprints b ON b.id = a.blueprint_id AND b.version = a.blueprint_version
     ${mathematicsJoins}
     WHERE a.session_id = ?
     ORDER BY a.created_at, a.id`,
  ).bind(sessionId).all<AttemptRow>();
  return results;
}

function storedSessionMode(mode: PracticeMode): { mode: "diagnostic" | "daily" | "timed"; isFocus: number } {
  if (mode === "focus") return { mode: "daily", isFocus: 1 };
  return { mode, isFocus: 0 };
}

function modeFilterSql(mode: PracticeEvidenceModeFilter) {
  if (mode === "all") return { clause: "", bind: null as string | null };
  if (mode === "focus") return { clause: " AND s.is_focus = 1", bind: null as string | null };
  if (mode === "daily") return { clause: " AND s.mode = 'daily' AND s.is_focus = 0", bind: null as string | null };
  return { clause: " AND s.mode = ? AND s.is_focus = 0", bind: mode };
}

const sessionModeSelect = `CASE WHEN s.is_focus = 1 THEN 'focus' ELSE s.mode END AS mode`;

export async function getPracticeSession(db: D1Database, sessionId: string, userId: string) {
  const session = await db.prepare(
    `SELECT s.id, s.profile_id AS profileId, s.exam_goal AS examGoal, s.subject, ${sessionModeSelect}, s.status,
            s.started_at AS startedAt, s.completed_at AS completedAt
     FROM practice_sessions s
     JOIN learner_links l ON l.profile_id = s.profile_id AND l.user_id = ?
     WHERE s.id = ?`,
  ).bind(userId, sessionId).first<{
    id: string;
    profileId: string;
    examGoal: ExamGoal;
    subject: PracticeSubject;
    mode: PracticeMode;
    status: "active" | "completed" | "abandoned";
    startedAt: string;
    completedAt: string | null;
  }>();
  if (!session) return null;
  const subject = parseSubject(session.subject) ?? "thinking";
  const attempts = await loadAttempts(db, session.id, subject);
  return {
    ...session,
    subject,
    attempts: attempts.map((row) => toAttemptView(row, session.status !== "active")),
  } satisfies PracticeSessionView;
}

export async function startPracticeSession(
  db: D1Database,
  userId: string,
  mode: PracticeMode,
): Promise<{ ok: true; session: PracticeSessionView } | { ok: false; status: number; error: string }> {
  const profile = await learnerProfile(db, userId);
  if (!profile) return { ok: false, status: 403, error: "Link a learner profile before starting practice." };

  const existing = await activePracticeSession(db, profile.id, profile.examGoal);
  if (existing) {
    const session = await getPracticeSession(db, existing.id, userId);
    if (session) return { ok: true, session };
  }

  const { blueprints } = await thinkingKnowledge(db, profile.examGoal);
  const allBlueprintIds = blueprints.map((item) => item.id);
  let dealBlueprintIds = allBlueprintIds;
  if (mode === "focus") {
    const weakIds = await listWeakBlueprintIds(db, profile.id, profile.examGoal);
    if (!weakIds.length) {
      return {
        ok: false,
        status: 409,
        error: "Weak-spot practice needs a few incorrect answers first. Do a short Practice set, then try again.",
      };
    }
    dealBlueprintIds = weakIds.filter((id) => allBlueprintIds.includes(id));
    if (!dealBlueprintIds.length) {
      return {
        ok: false,
        status: 409,
        error: "Your weak-spot skills are not in this exam archive’s bank yet. Ask your family to refresh the practice bank.",
      };
    }
  }

  const unused = await loadUnusedPracticeQuestions(
    db,
    profile.id,
    profile.examGoal,
    dealBlueprintIds,
    mode,
  );
  if (!unused.length) {
    const bank = await loadActivePracticeQuestions(db, dealBlueprintIds, profile.examGoal, mode);
    if (!bank.length && mode === "focus") {
      return {
        ok: false,
        status: 409,
        error: "No unused questions left for your weak spots. Ask your family to refresh the practice bank for those skills.",
      };
    }
    if (!bank.length) {
      return { ok: false, status: 503, error: "Practice questions for this exam goal are not ready yet." };
    }
    return {
      ok: false,
      status: 409,
      error: mode === "focus"
        ? "No unused questions left for your weak spots. Ask your family to refresh the practice bank for those skills."
        : "You have finished every practice question available right now. Ask your family to refresh the practice bank for new ones.",
    };
  }
  if (mode === "timed") {
    const paper = timedPaperSpec(profile.examGoal);
    if (unused.length < paper.questions) {
      return {
        ok: false,
        status: 409,
        error: `A ${paper.label} needs ${paper.questions} unused questions. ${unused.length} left in the bank — ask your family to refresh, or use Practice for a short set.`,
      };
    }
  }
  const mix = mode === "daily"
    ? {
      weakIds: await listWeakBlueprintIds(db, profile.id, profile.examGoal),
      recentAccuracy: await recentPracticeAccuracy(db, profile.id, profile.examGoal, "thinking"),
      recentBlueprintCounts: await recentThinkingBlueprintCounts(db, profile.id, profile.examGoal),
    }
    : undefined;
  const questions = pickQuestions(unused, mode, profile.examGoal, mix);

  const sessionId = createId("psn");
  const startedAt = nowIso();
  const stored = storedSessionMode(mode);
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO practice_sessions (id, profile_id, exam_goal, mode, status, started_at, is_focus, subject)
         VALUES (?, ?, ?, ?, 'active', ?, ?, 'thinking')`,
      ).bind(sessionId, profile.id, profile.examGoal, stored.mode, startedAt, stored.isFocus),
      ...questions.map((question, index) => {
        const stamp = new Date(Date.parse(startedAt) + index).toISOString();
        return db.prepare(
          `INSERT INTO practice_attempts
             (id, session_id, profile_id, exam_goal, subject, question_id, question_version,
              blueprint_id, blueprint_version, question_prompt, options_json, correct_option,
              image_key, explanation_en, created_at)
           VALUES (?, ?, ?, ?, 'thinking', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          createId("pat"),
          sessionId,
          profile.id,
          profile.examGoal,
          question.id,
          question.version,
          question.blueprintId,
          question.blueprintVersion,
          question.prompt,
          question.optionsJson,
          question.correctOption,
          question.imageKey,
          question.explanationEn,
          stamp,
        );
      }),
    ]);
  } catch {
    return { ok: false, status: 503, error: "Could not start practice. Try again." };
  }

  const session = await getPracticeSession(db, sessionId, userId);
  if (!session) return { ok: false, status: 503, error: "Could not load the new practice session." };
  return { ok: true, session };
}

async function writeAttemptEvidence(
  db: D1Database,
  session: PracticeSessionView,
  attemptId: string,
  summary: string,
  stamp: string,
) {
  await db.prepare(
    `INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at)
     VALUES (?, ?, ?, ?, 'attempt', ?, ?, ?)`,
  ).bind(
    createId("evd"),
    session.profileId,
    session.examGoal,
    session.subject,
    attemptId,
    summary.slice(0, 4000),
    stamp,
  ).run();
}

/** Timed paper: save or change an answer without locking the paper. */
export async function saveTimedDraft(
  db: D1Database,
  userId: string,
  sessionId: string,
  input: {
    attemptId: string;
    selectedOption: string;
    timeMs: number;
  },
): Promise<{ ok: true; session: PracticeSessionView; attempt: PracticeAttemptView } | { ok: false; status: number; error: string }> {
  const option = input.selectedOption.trim().toUpperCase();
  if (!/^[A-E]$/.test(option)) return { ok: false, status: 400, error: "Choose one of the answer options." };
  if (!Number.isInteger(input.timeMs) || input.timeMs < 0 || input.timeMs > 60 * 60 * 1000) {
    return { ok: false, status: 400, error: "Practice time looks invalid. Try again." };
  }

  const session = await getPracticeSession(db, sessionId, userId);
  if (!session) return { ok: false, status: 404, error: "That practice session is unavailable." };
  if (session.status !== "active") return { ok: false, status: 409, error: "This practice session is already finished." };
  if (session.mode !== "timed") return { ok: false, status: 409, error: "Draft answers are only for timed papers." };

  const current = session.attempts.find((item) => item.id === input.attemptId);
  if (!current) return { ok: false, status: 404, error: "That question is not part of this session." };
  if (current.finalizedAt) return { ok: false, status: 409, error: "That answer is already locked." };

  const prior = await db.prepare(
    `SELECT time_ms AS timeMs FROM practice_attempts
     WHERE id = ? AND session_id = ? AND finalized_at IS NULL`,
  ).bind(input.attemptId, sessionId).first<{ timeMs: number | null }>();
  if (!prior) return { ok: false, status: 404, error: "That question is not part of this session." };

  const totalTime = Math.min(60 * 60 * 1000, Math.max(0, Number(prior.timeMs ?? 0) + input.timeMs));
  const updated = await db.prepare(
    `UPDATE practice_attempts
     SET selected_option = ?, time_ms = ?, confidence = COALESCE(confidence, 3), draft_notes = NULL
     WHERE id = ? AND session_id = ? AND finalized_at IS NULL`,
  ).bind(option, totalTime, input.attemptId, sessionId).run();
  if (!updated.meta.changes) return { ok: false, status: 409, error: "Could not save that answer." };

  const next = await getPracticeSession(db, sessionId, userId);
  if (!next) return { ok: false, status: 503, error: "Answer saved, but the session could not be reloaded." };
  const attempt = next.attempts.find((item) => item.id === input.attemptId);
  if (!attempt) return { ok: false, status: 503, error: "Answer saved, but the attempt could not be reloaded." };
  return { ok: true, session: next, attempt };
}

/** Timed paper: lock every answered question, score them, and complete the session. */
export async function submitTimedPaper(
  db: D1Database,
  userId: string,
  sessionId: string,
  options: { force?: boolean } = {},
): Promise<{ ok: true; session: PracticeSessionView } | { ok: false; status: number; error: string }> {
  const session = await getPracticeSession(db, sessionId, userId);
  if (!session) return { ok: false, status: 404, error: "That practice session is unavailable." };
  if (session.status !== "active") return { ok: false, status: 409, error: "This practice session is already finished." };
  if (session.mode !== "timed") return { ok: false, status: 409, error: "Only timed papers use a final submit." };

  const force = Boolean(options.force);
  if (force && !timedPaperExpired(session)) {
    return {
      ok: false,
      status: 409,
      error: "Time is still left on this paper. Finish unanswered questions, then submit.",
    };
  }

  const unanswered = session.attempts.filter((item) => !item.selectedOption).length;
  if (unanswered > 0 && !force) {
    return {
      ok: false,
      status: 409,
      error: `${unanswered} question${unanswered === 1 ? "" : "s"} still unanswered. Go back and choose an answer for each, then submit.`,
    };
  }

  const stamp = nowIso();
  const openRows = await db.prepare(
    `SELECT id, correct_option AS correctOption, selected_option AS selectedOption,
            question_prompt AS prompt, confidence, time_ms AS timeMs
     FROM practice_attempts
     WHERE session_id = ? AND finalized_at IS NULL`,
  ).bind(sessionId).all<{
    id: string;
    correctOption: string;
    selectedOption: string | null;
    prompt: string;
    confidence: number | null;
    timeMs: number | null;
  }>();

  try {
    await db.batch([
      ...openRows.results.map((row) => {
        const answered = Boolean(row.selectedOption);
        const correct = answered && row.selectedOption === row.correctOption;
        return db.prepare(
          `UPDATE practice_attempts
           SET is_correct = ?, confidence = COALESCE(confidence, 3), finalized_at = ?
           WHERE id = ? AND session_id = ? AND finalized_at IS NULL`,
        ).bind(correct ? 1 : 0, stamp, row.id, sessionId);
      }),
      db.prepare(
        `UPDATE practice_sessions SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'active'`,
      ).bind(stamp, sessionId),
    ]);
  } catch {
    return { ok: false, status: 503, error: "Could not submit the paper. Try again." };
  }

  for (const row of openRows.results) {
    const answered = Boolean(row.selectedOption);
    const correct = answered && row.selectedOption === row.correctOption;
    const summary = [
      !answered ? "Unanswered · time expired" : correct ? "Correct" : "Incorrect",
      answered ? `answer ${row.selectedOption}` : null,
      `confidence ${row.confidence ?? 3}/5`,
      `${Math.round(Number(row.timeMs ?? 0) / 1000)}s`,
      row.prompt.slice(0, 180),
    ].filter(Boolean).join(" · ");
    await writeAttemptEvidence(db, session, row.id, summary, stamp);
  }

  const next = await getPracticeSession(db, sessionId, userId);
  if (!next) return { ok: false, status: 503, error: "Paper submitted, but the session could not be reloaded." };
  return { ok: true, session: next };
}

export async function submitPracticeAttempt(
  db: D1Database,
  userId: string,
  sessionId: string,
  input: {
    attemptId: string;
    selectedOption: string;
    confidence: number;
    timeMs: number;
    draftNotes: string;
  },
): Promise<{ ok: true; session: PracticeSessionView; attempt: PracticeAttemptView } | { ok: false; status: number; error: string }> {
  const option = input.selectedOption.trim().toUpperCase();
  if (!/^[A-E]$/.test(option)) return { ok: false, status: 400, error: "Choose one of the answer options." };
  if (!Number.isInteger(input.confidence) || input.confidence < 1 || input.confidence > 5) {
    return { ok: false, status: 400, error: "Confidence must be a whole number from 1 to 5." };
  }
  if (!Number.isInteger(input.timeMs) || input.timeMs < 0 || input.timeMs > 60 * 60 * 1000) {
    return { ok: false, status: 400, error: "Practice time looks invalid. Try again." };
  }
  const notes = input.draftNotes.trim();
  if (notes.length > 8000) return { ok: false, status: 400, error: "Keep draft notes under 8000 characters." };

  const session = await getPracticeSession(db, sessionId, userId);
  if (!session) return { ok: false, status: 404, error: "That practice session is unavailable." };
  if (session.status !== "active") return { ok: false, status: 409, error: "This practice session is already finished." };
  if (session.mode === "timed") {
    return { ok: false, status: 409, error: "Timed papers save drafts as you go. Use Submit paper when you are finished." };
  }

  const current = session.attempts.find((item) => item.id === input.attemptId);
  if (!current) return { ok: false, status: 404, error: "That question is not part of this session." };
  if (current.finalizedAt) return { ok: false, status: 409, error: "That answer is already saved." };

  const open = session.attempts.find((item) => !item.finalizedAt);
  if (!open || open.id !== input.attemptId) {
    return { ok: false, status: 409, error: "Answer the current question before moving on." };
  }

  const row = await db.prepare(
    `SELECT correct_option AS correctOption, question_prompt AS prompt, blueprint_id AS blueprintId
     FROM practice_attempts WHERE id = ? AND session_id = ? AND finalized_at IS NULL`,
  ).bind(input.attemptId, sessionId).first<{ correctOption: string; prompt: string; blueprintId: string | null }>();
  if (!row) return { ok: false, status: 404, error: "That question is not part of this session." };

  const correct = row.correctOption === option;
  const stamp = nowIso();
  const updated = await db.prepare(
    `UPDATE practice_attempts
     SET selected_option = ?, is_correct = ?, confidence = ?, time_ms = ?, draft_notes = ?, finalized_at = ?
     WHERE id = ? AND session_id = ? AND finalized_at IS NULL`,
  ).bind(option, correct ? 1 : 0, input.confidence, input.timeMs, notes || null, stamp, input.attemptId, sessionId).run();
  if (!updated.meta.changes) return { ok: false, status: 409, error: "That answer is already saved." };

  const summary = [
    correct ? "Correct" : "Incorrect",
    `answer ${option}`,
    `confidence ${input.confidence}/5`,
    `${Math.round(input.timeMs / 1000)}s`,
    row.prompt.slice(0, 180),
  ].join(" · ");
  await writeAttemptEvidence(db, session, input.attemptId, summary, stamp);

  const remaining = await db.prepare(
    `SELECT COUNT(*) AS openCount FROM practice_attempts WHERE session_id = ? AND finalized_at IS NULL`,
  ).bind(sessionId).first<{ openCount: number }>();
  if (remaining && Number(remaining.openCount) === 0) {
    await db.prepare(
      `UPDATE practice_sessions SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'active'`,
    ).bind(stamp, sessionId).run();
  }

  const next = await getPracticeSession(db, sessionId, userId);
  if (!next) return { ok: false, status: 503, error: "Answer saved, but the session could not be reloaded." };
  const attempt = next.attempts.find((item) => item.id === input.attemptId);
  if (!attempt) return { ok: false, status: 503, error: "Answer saved, but the attempt could not be reloaded." };
  return { ok: true, session: next, attempt };
}

const attemptViewerAccess = `EXISTS (
  SELECT 1 FROM (
    SELECT profile_id, user_id FROM learner_links
    UNION ALL
    SELECT profile_id, user_id FROM coach_links
  ) v WHERE v.profile_id = a.profile_id AND v.user_id = ?
)`;

export async function findAttemptImage(
  db: D1Database,
  attemptId: string,
  userId: string,
  entry: "learner" | "parent" | "coach",
) {
  if (entry === "learner" || entry === "coach") {
    return db.prepare(
      `SELECT a.image_key AS key
       FROM practice_attempts a
       WHERE a.id = ? AND a.image_key IS NOT NULL AND ${attemptViewerAccess}`,
    ).bind(attemptId, userId).first<{ key: string }>();
  }
  return db.prepare(
    `SELECT a.image_key AS key
     FROM practice_attempts a
     JOIN profiles p ON p.id = a.profile_id
     WHERE a.id = ? AND a.image_key IS NOT NULL AND ${parentAccess}`,
  ).bind(attemptId, userId).first<{ key: string }>();
}

const EVIDENCE_SESSION_LIMIT = 20;

export type PracticeEvidenceModeFilter = PracticeMode | "all";

export type PracticeResultSessionSummary = {
  id: string;
  mode: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  total: number;
  correct: number;
  incorrect: number;
};

export function parseEvidenceModeFilter(value: unknown): PracticeEvidenceModeFilter | null {
  if (value === undefined || value === null || value === "" || value === "all") return "all";
  return parsePracticeMode(value);
}

async function listPracticeSessionSummaries(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  accessSql: string,
  accessBind: string,
  options?: {
    sessionLimit?: number;
    sessionOffset?: number;
    mode?: PracticeEvidenceModeFilter;
    subject?: PracticeSubject;
  },
) {
  const limit = Math.min(Math.max(options?.sessionLimit ?? EVIDENCE_SESSION_LIMIT, 1), 50);
  const offset = Math.max(options?.sessionOffset ?? 0, 0);
  const mode = options?.mode ?? "all";
  const subject = options?.subject ?? "thinking";
  const filter = modeFilterSql(mode);
  const binds = filter.bind
    ? [profileId, examGoal, subject, filter.bind, accessBind, limit, offset]
    : [profileId, examGoal, subject, accessBind, limit, offset];

  const sessions = await db.prepare(
    `SELECT s.id, ${sessionModeSelect}, s.status, s.started_at AS startedAt, s.completed_at AS completedAt,
            COUNT(a.id) AS total,
            SUM(CASE WHEN a.is_correct = 1 THEN 1 ELSE 0 END) AS correctCount
     FROM practice_sessions s
     JOIN profiles p ON p.id = s.profile_id
     JOIN practice_attempts a ON a.session_id = s.id AND a.finalized_at IS NOT NULL
     WHERE s.profile_id = ? AND s.exam_goal = ? AND s.subject = ?${filter.clause} AND ${accessSql}
     GROUP BY s.id
     ORDER BY COALESCE(s.completed_at, s.started_at) DESC, s.id DESC
     LIMIT ? OFFSET ?`,
  ).bind(...binds).all<{
    id: string;
    mode: string;
    status: string;
    startedAt: string;
    completedAt: string | null;
    total: number;
    correctCount: number;
  }>();

  return sessions.results.map((session): PracticeResultSessionSummary => {
    const total = Number(session.total);
    const correct = Number(session.correctCount);
    return {
      id: session.id,
      mode: session.mode,
      status: session.status,
      startedAt: session.startedAt,
      completedAt: session.completedAt,
      total,
      correct,
      incorrect: Math.max(0, total - correct),
    };
  });
}

async function loadPracticeSessionAttempts(db: D1Database, sessionIds: string[]) {
  if (!sessionIds.length) return new Map<string, PracticeEvidenceItem[]>();
  const placeholders = sessionIds.map(() => "?").join(", ");
  const { results: attemptRows } = await db.prepare(
    `SELECT a.id, a.session_id AS sessionId, ${sessionModeSelect}, a.question_prompt AS prompt,
            a.options_json AS optionsJson, a.image_key AS imageKey,
            COALESCE(b.title, mb.title) AS blueprintTitle,
            COALESCE(b.skill, mb.skill) AS skill,
            a.selected_option AS selectedOption,
            a.correct_option AS correctOption, a.is_correct AS isCorrect, a.confidence,
            a.time_ms AS timeMs, a.draft_notes AS draftNotes,
            a.explanation_en AS explanationEn, a.attempt_review_en AS attemptReviewEn,
            a.finalized_at AS finalizedAt
     FROM practice_attempts a
     JOIN practice_sessions s ON s.id = a.session_id
     LEFT JOIN thinking_blueprints b ON b.id = a.blueprint_id AND b.version = a.blueprint_version
     LEFT JOIN mathematics_questions mq
       ON a.subject = 'mathematics' AND mq.id = a.question_id AND mq.version = a.question_version
     LEFT JOIN mathematics_blueprints mb
       ON mb.id = mq.blueprint_id
      AND mb.version = (
        SELECT MAX(other.version) FROM mathematics_blueprints other WHERE other.id = mq.blueprint_id
      )
     WHERE a.session_id IN (${placeholders}) AND a.finalized_at IS NOT NULL
     ORDER BY a.created_at, a.id`,
  ).bind(...sessionIds).all<AttemptRow & {
    selectedOption: string;
    correctOption: string;
    isCorrect: number;
    finalizedAt: string;
  }>();

  const bySession = new Map<string, PracticeEvidenceItem[]>();
  for (const row of attemptRows) {
    const item: PracticeEvidenceItem = {
      id: row.id,
      sessionId: row.sessionId,
      mode: row.mode || "daily",
      prompt: row.prompt,
      options: parseOptions(row.optionsJson),
      imageKey: row.imageKey,
      blueprintTitle: row.blueprintTitle,
      skill: row.skill,
      selectedOption: row.selectedOption,
      correctOption: row.correctOption,
      isCorrect: Boolean(row.isCorrect),
      confidence: row.confidence,
      timeMs: row.timeMs,
      draftNotes: row.draftNotes,
      explanationEn: row.explanationEn,
      attemptReviewEn: row.attemptReviewEn,
      finalizedAt: row.finalizedAt,
    };
    const list = bySession.get(row.sessionId) ?? [];
    list.push(item);
    bySession.set(row.sessionId, list);
  }
  return bySession;
}

/** Session score cards for parent progress / evidence bird’s-eye view. */
export async function listPracticeEvidenceSummaries(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  userId: string,
  options?: {
    sessionLimit?: number;
    sessionOffset?: number;
    mode?: PracticeEvidenceModeFilter;
    subject?: PracticeSubject;
  },
) {
  return listPracticeSessionSummaries(db, profileId, examGoal, parentAccess, userId, options);
}

export async function getPracticeEvidenceSession(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  userId: string,
  sessionId: string,
) {
  const row = await db.prepare(
    `SELECT s.id, ${sessionModeSelect}, s.status, s.started_at AS startedAt, s.completed_at AS completedAt,
            COUNT(a.id) AS total,
            SUM(CASE WHEN a.is_correct = 1 THEN 1 ELSE 0 END) AS correctCount
     FROM practice_sessions s
     JOIN profiles p ON p.id = s.profile_id
     JOIN practice_attempts a ON a.session_id = s.id AND a.finalized_at IS NOT NULL
     WHERE s.id = ? AND s.profile_id = ? AND s.exam_goal = ? AND ${parentAccess}
     GROUP BY s.id`,
  ).bind(sessionId, profileId, examGoal, userId).first<{
    id: string;
    mode: string;
    status: string;
    startedAt: string;
    completedAt: string | null;
    total: number;
    correctCount: number;
  }>();
  if (!row) return null;
  const bySession = await loadPracticeSessionAttempts(db, [row.id]);
  const total = Number(row.total);
  const correct = Number(row.correctCount);
  return {
    id: row.id,
    mode: row.mode,
    status: row.status,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    total,
    correct,
    incorrect: Math.max(0, total - correct),
    attempts: bySession.get(row.id) ?? [],
  } satisfies PracticeEvidenceSession;
}

export async function listPracticeEvidence(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  userId: string,
  options?: {
    sessionLimit?: number;
    sessionOffset?: number;
    mode?: PracticeEvidenceModeFilter;
  },
) {
  const summaries = await listPracticeSessionSummaries(
    db,
    profileId,
    examGoal,
    parentAccess,
    userId,
    options,
  );
  if (!summaries.length) return [] as PracticeEvidenceSession[];
  const bySession = await loadPracticeSessionAttempts(db, summaries.map((item) => item.id));
  return summaries.map((session): PracticeEvidenceSession => ({
    ...session,
    attempts: bySession.get(session.id) ?? [],
  }));
}

const learnerAccess = `EXISTS (
  SELECT 1 FROM learner_links l WHERE l.profile_id = s.profile_id AND l.user_id = ?
)`;

const resultsViewerAccess = `EXISTS (
  SELECT 1 FROM (
    SELECT profile_id, user_id FROM learner_links
    UNION ALL
    SELECT profile_id, user_id FROM coach_links
  ) v WHERE v.profile_id = s.profile_id AND v.user_id = ?
)`;

/** Session summaries for the linked learner or a read-only coach — no attempt bodies until opened. */
export async function listLearnerPracticeResults(
  db: D1Database,
  userId: string,
  options?: {
    sessionLimit?: number;
    sessionOffset?: number;
    mode?: PracticeEvidenceModeFilter;
    subject?: PracticeSubject;
    profileId?: string | null;
  },
) {
  const profile = await resultsViewerProfile(db, userId, options?.profileId);
  if (!profile) return [] as PracticeResultSessionSummary[];
  return listPracticeSessionSummaries(
    db,
    profile.id,
    profile.examGoal,
    resultsViewerAccess,
    userId,
    options,
  );
}

export async function getLearnerPracticeResultSession(
  db: D1Database,
  userId: string,
  sessionId: string,
  preferredProfileId?: string | null,
) {
  const profile = await resultsViewerProfile(db, userId, preferredProfileId);
  if (!profile) return null;
  const row = await db.prepare(
    `SELECT s.id, ${sessionModeSelect}, s.status, s.started_at AS startedAt, s.completed_at AS completedAt,
            COUNT(a.id) AS total,
            SUM(CASE WHEN a.is_correct = 1 THEN 1 ELSE 0 END) AS correctCount
     FROM practice_sessions s
     JOIN practice_attempts a ON a.session_id = s.id AND a.finalized_at IS NOT NULL
     WHERE s.id = ? AND s.profile_id = ? AND s.exam_goal = ? AND ${resultsViewerAccess}
     GROUP BY s.id`,
  ).bind(sessionId, profile.id, profile.examGoal, userId).first<{
    id: string;
    mode: string;
    status: string;
    startedAt: string;
    completedAt: string | null;
    total: number;
    correctCount: number;
  }>();
  if (!row) return null;
  const bySession = await loadPracticeSessionAttempts(db, [row.id]);
  const total = Number(row.total);
  const correct = Number(row.correctCount);
  return {
    id: row.id,
    mode: row.mode,
    status: row.status,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    total,
    correct,
    incorrect: Math.max(0, total - correct),
    attempts: bySession.get(row.id) ?? [],
  } satisfies PracticeEvidenceSession;
}

/** Incorrect attempts still missing a personalised Codex review (this child + archive + subject). */
export async function countIncorrectAttemptsNeedingReview(
  db: D1Database,
  profileId: string,
  examGoal: ExamGoal,
  userId: string,
  subject: PracticeSubject = "thinking",
) {
  if (subject !== "thinking" && subject !== "mathematics") return 0;
  const row = await db.prepare(
    `SELECT COUNT(*) AS total
     FROM practice_attempts a
     JOIN profiles p ON p.id = a.profile_id
     WHERE a.profile_id = ? AND a.exam_goal = ? AND a.subject = ?
       AND a.finalized_at IS NOT NULL
       AND a.is_correct = 0 AND a.attempt_review_en IS NULL AND ${parentAccess}`,
  ).bind(profileId, examGoal, subject, userId).first<{ total: number }>();
  return Number(row?.total ?? 0);
}

export function parsePracticeMode(value: unknown): PracticeMode | null {
  return value === "diagnostic" || value === "daily" || value === "timed" || value === "focus"
    ? value
    : null;
}

export function practiceModeLabel(mode: string) {
  if (mode === "diagnostic") return "Starting-point check";
  if (mode === "timed") return "Timed paper";
  if (mode === "focus") return "Weak-spot practice";
  return "Practice";
}

export function parseAttemptInput(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  if (typeof body.attemptId !== "string" || !body.attemptId.trim()) return null;
  if (typeof body.selectedOption !== "string") return null;
  if (typeof body.confidence !== "number") return null;
  if (typeof body.timeMs !== "number") return null;
  const draftNotes = typeof body.draftNotes === "string" ? body.draftNotes : "";
  return {
    attemptId: body.attemptId.trim(),
    selectedOption: body.selectedOption as PracticeOptionKey | string,
    confidence: body.confidence,
    timeMs: Math.round(body.timeMs),
    draftNotes,
  };
}

export function parseTimedDraftInput(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  if (typeof body.attemptId !== "string" || !body.attemptId.trim()) return null;
  if (typeof body.selectedOption !== "string") return null;
  if (typeof body.timeMs !== "number") return null;
  return {
    attemptId: body.attemptId.trim(),
    selectedOption: body.selectedOption as PracticeOptionKey | string,
    timeMs: Math.round(body.timeMs),
  };
}
