import type { ExamGoal } from "./family.ts";
import { createId } from "./ids.ts";
import {
  assignRemediationSourcePapers,
  type RemediationSourcePaper,
} from "./reading-remediation.ts";
import type { PracticeSubject } from "./subjects.ts";
import { nowIso } from "./time.ts";
import { listLearnerWritingMarks } from "./writing-mark.ts";

const parentAccess = `EXISTS (
  SELECT 1 FROM guardian_grants g WHERE g.family_id = p.family_id AND g.user_id = ?
    AND g.revoked_at IS NULL
    AND (g.profile_id = p.id OR (g.profile_id IS NULL AND g.role IN ('owner', 'admin')))
)`;

export const CODEX_D1_NAME = "gritroom-db";
export const CODEX_D1_ID = "bd30feba-b7bc-456a-9a71-600c1941d608";
export const CODEX_R2_BUCKET = "gritroom";

export type MaterialAnalysis = {
  id: string;
  materialId: string;
  status: "running" | "succeeded" | "failed";
  summaryEn: string | null;
  parentZh: string | null;
  trainingDirections: string[];
  evidenceLimits: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type MaterialAnalysisEvidence = MaterialAnalysis & {
  materialTitle: string;
  materialKind: string;
};

export type CodexAnalysisInput = {
  summaryEn: string;
  parentZh: string;
  trainingDirections: string[];
  evidenceLimits: string;
  sourceExcerpt?: string;
};

type MaterialRow = {
  id: string;
  kind: string;
  title: string;
  url: string | null;
  notes: string | null;
  fileKey: string | null;
  fileName: string | null;
  fileType: string | null;
  examGoal: ExamGoal;
  subject: PracticeSubject;
  nickname: string;
  createdByUserId: string;
};

export async function listMaterialAnalyses(
  db: D1Database,
  profileId: string,
  goal: ExamGoal,
  userId: string,
  subject: PracticeSubject = "thinking",
) {
  const rows = await db.prepare(
    `SELECT a.id, a.material_id AS materialId, a.status, a.summary_en AS summaryEn, a.parent_zh AS parentZh,
            a.training_directions_json AS trainingJson, a.evidence_limits AS evidenceLimits,
            a.error, a.created_at AS createdAt, a.completed_at AS completedAt
     FROM material_analyses a
     JOIN profiles p ON p.id = a.profile_id
     WHERE a.profile_id = ? AND a.exam_goal = ? AND a.subject = ? AND ${parentAccess}
       AND a.id = (
         SELECT a2.id FROM material_analyses a2
         WHERE a2.material_id = a.material_id
         ORDER BY a2.created_at DESC, a2.id DESC LIMIT 1
       )
     ORDER BY a.created_at DESC`,
  ).bind(profileId, goal, subject, userId).all<{
    id: string;
    materialId: string;
    status: MaterialAnalysis["status"];
    summaryEn: string | null;
    parentZh: string | null;
    trainingJson: string | null;
    evidenceLimits: string | null;
    error: string | null;
    createdAt: string;
    completedAt: string | null;
  }>();

  return rows.results.map((row) => ({
    id: row.id,
    materialId: row.materialId,
    status: row.status,
    summaryEn: row.summaryEn,
    parentZh: row.parentZh,
    trainingDirections: parseDirections(row.trainingJson),
    evidenceLimits: row.evidenceLimits,
    error: row.error,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  })) satisfies MaterialAnalysis[];
}

/** Latest succeeded Codex findings with shelf titles — used by Reading evidence before practice attempts exist. */
export async function listSucceededMaterialEvidence(
  db: D1Database,
  profileId: string,
  goal: ExamGoal,
  userId: string,
  subject: PracticeSubject = "thinking",
) {
  const rows = await db.prepare(
    `SELECT a.id, a.material_id AS materialId, a.status, a.summary_en AS summaryEn, a.parent_zh AS parentZh,
            a.training_directions_json AS trainingJson, a.evidence_limits AS evidenceLimits,
            a.error, a.created_at AS createdAt, a.completed_at AS completedAt,
            m.title AS materialTitle, m.kind AS materialKind
     FROM material_analyses a
     JOIN shelf_materials m ON m.id = a.material_id
     JOIN profiles p ON p.id = a.profile_id
     WHERE a.profile_id = ? AND a.exam_goal = ? AND a.subject = ? AND a.status = 'succeeded'
       AND ${parentAccess}
       AND a.id = (
         SELECT a2.id FROM material_analyses a2
         WHERE a2.material_id = a.material_id AND a2.status = 'succeeded'
         ORDER BY a2.created_at DESC, a2.id DESC LIMIT 1
       )
     ORDER BY a.created_at DESC, a.id DESC`,
  ).bind(profileId, goal, subject, userId).all<{
    id: string;
    materialId: string;
    status: MaterialAnalysis["status"];
    summaryEn: string | null;
    parentZh: string | null;
    trainingJson: string | null;
    evidenceLimits: string | null;
    error: string | null;
    createdAt: string;
    completedAt: string | null;
    materialTitle: string;
    materialKind: string;
  }>();

  return rows.results.map((row) => ({
    id: row.id,
    materialId: row.materialId,
    status: row.status,
    summaryEn: row.summaryEn,
    parentZh: row.parentZh,
    trainingDirections: parseDirections(row.trainingJson),
    evidenceLimits: row.evidenceLimits,
    error: row.error,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
    materialTitle: row.materialTitle,
    materialKind: row.materialKind,
  })) satisfies MaterialAnalysisEvidence[];
}

/** Reading remediation / copywork plans (vocab, phrases, slang) for parent + learner surfaces. */
export type ReadingRemediationPlan = {
  id: string;
  summary: string;
  createdAt: string;
  refId: string;
  sourcePapers: RemediationSourcePaper[];
};

async function listReadingMissSessions(
  db: D1Database,
  profileId: string,
  goal: ExamGoal,
) {
  const { results } = await db.prepare(
    `SELECT s.id AS sessionId,
            CASE WHEN s.is_focus = 1 THEN 'focus' ELSE s.mode END AS mode,
            COALESCE(s.completed_at, s.started_at) AS completedAt,
            COUNT(a.id) AS total,
            SUM(CASE WHEN a.is_correct = 1 THEN 1 ELSE 0 END) AS correctCount
     FROM practice_sessions s
     JOIN practice_attempts a ON a.session_id = s.id AND a.finalized_at IS NOT NULL
     WHERE s.profile_id = ? AND s.exam_goal = ? AND s.subject = 'reading'
       AND s.status = 'completed'
     GROUP BY s.id
     HAVING SUM(CASE WHEN a.is_correct = 0 THEN 1 ELSE 0 END) > 0
     ORDER BY COALESCE(s.completed_at, s.started_at) ASC, s.id ASC`,
  ).bind(profileId, goal).all<{
    sessionId: string;
    mode: string;
    completedAt: string;
    total: number;
    correctCount: number;
  }>();

  return results.map((row) => {
    const total = Number(row.total);
    const correct = Number(row.correctCount);
    return {
      sessionId: row.sessionId,
      mode: row.mode,
      completedAt: row.completedAt,
      correct,
      total,
      incorrect: Math.max(0, total - correct),
    };
  });
}

export async function listReadingRemediationPlans(
  db: D1Database,
  profileId: string,
  goal: ExamGoal,
  userId: string,
  limit = 20,
) {
  // Parents, the linked learner, and read-only coaches may read these plans.
  const canView = `(
    ${parentAccess}
    OR EXISTS (
      SELECT 1 FROM (
        SELECT profile_id, user_id FROM learner_links
        UNION ALL
        SELECT profile_id, user_id FROM coach_links
      ) v WHERE v.profile_id = e.profile_id AND v.user_id = ?
    )
  )`;
  const { results } = await db.prepare(
    `SELECT e.id, e.summary, e.created_at AS createdAt, e.ref_id AS refId
     FROM learning_evidence e
     JOIN profiles p ON p.id = e.profile_id
     WHERE e.profile_id = ? AND e.exam_goal = ? AND e.subject = 'reading'
       AND e.kind = 'reading_remediation'
       AND e.summary IS NOT NULL AND length(trim(e.summary)) > 0
       AND ${canView}
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT ?`,
  ).bind(profileId, goal, userId, userId, limit).all<{
    id: string;
    summary: string;
    createdAt: string;
    refId: string;
  }>();

  if (!results.length) return [];
  const missSessions = await listReadingMissSessions(db, profileId, goal);
  return assignRemediationSourcePapers(results, missSessions);
}

/** Kid-facing coach tips for the learner room (English summary + practice directions only). */
export type LearnerCoachTip = {
  id: string;
  materialKind: string;
  summaryEn: string;
  trainingDirections: string[];
  createdAt: string;
  completedAt: string | null;
  /** Present on reading_remediation tips — ties handwriting uploads to the plan. */
  refId?: string | null;
  sourcePapers?: RemediationSourcePaper[];
};

const tipViewerLink = `EXISTS (
  SELECT 1 FROM (
    SELECT profile_id, user_id FROM learner_links
    UNION ALL
    SELECT profile_id, user_id FROM coach_links
  ) v WHERE v.profile_id = a.profile_id AND v.user_id = ?
)`;

export async function listLearnerCoachTips(
  db: D1Database,
  userId: string,
  subject: PracticeSubject = "thinking",
  preferredProfileId?: string | null,
) {
  const rows = await db.prepare(
    `SELECT a.id, a.summary_en AS summaryEn, a.training_directions_json AS trainingJson,
            a.created_at AS createdAt, a.completed_at AS completedAt, m.kind AS materialKind
     FROM material_analyses a
     JOIN shelf_materials m ON m.id = a.material_id
     JOIN profiles p ON p.id = a.profile_id
     WHERE a.exam_goal = p.exam_goal AND a.subject = ? AND a.status = 'succeeded'
       AND a.summary_en IS NOT NULL AND length(trim(a.summary_en)) > 0
       AND ${tipViewerLink}
       AND (? IS NULL OR a.profile_id = ?)
       AND a.id = (
         SELECT a2.id FROM material_analyses a2
         WHERE a2.material_id = a.material_id AND a2.status = 'succeeded'
         ORDER BY a2.created_at DESC, a2.id DESC LIMIT 1
       )
     ORDER BY a.created_at DESC, a.id DESC`,
  ).bind(subject, userId, preferredProfileId ?? null, preferredProfileId ?? null).all<{
    id: string;
    summaryEn: string;
    trainingJson: string | null;
    createdAt: string;
    completedAt: string | null;
    materialKind: string;
  }>();

  const tips: LearnerCoachTip[] = rows.results.map((row) => ({
    id: row.id,
    materialKind: row.materialKind,
    summaryEn: row.summaryEn,
    trainingDirections: parseDirections(row.trainingJson),
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  }));

  const link = await db.prepare(
    `SELECT profile_id AS profileId, p.exam_goal AS examGoal
     FROM (
       SELECT profile_id, user_id FROM learner_links
       UNION ALL
       SELECT profile_id, user_id FROM coach_links
     ) v
     JOIN profiles p ON p.id = v.profile_id
     WHERE v.user_id = ? AND (? IS NULL OR v.profile_id = ?)
     ORDER BY v.profile_id LIMIT 1`,
  ).bind(userId, preferredProfileId ?? null, preferredProfileId ?? null)
    .first<{ profileId: string; examGoal: ExamGoal }>();

  // Reading remediation plans hold the vocab / phrases / slang list for memorising.
  if (subject === "reading" && link) {
    const remediation = await listReadingRemediationPlans(
      db,
      link.profileId,
      link.examGoal,
      userId,
      20,
    );
    for (const row of remediation) {
      tips.push({
        id: row.id,
        materialKind: "reading_remediation",
        summaryEn: row.summary,
        trainingDirections: [],
        createdAt: row.createdAt,
        completedAt: row.createdAt,
        refId: row.refId,
        sourcePapers: row.sourcePapers,
      });
    }
  }

  // Writing marks hold kid-facing notes + rubric scores for open-response practice.
  if (subject === "writing" && link) {
    const marks = await listLearnerWritingMarks(db, link.profileId, link.examGoal, userId, 20);
    for (const mark of marks) {
      const directions = [
        mark.promptTitle ? `Prompt: ${mark.promptTitle}` : null,
        `Scores · Task ${mark.scores.taskResponse}/5 · Organisation ${mark.scores.organisation}/5 · Language ${mark.scores.languageControl}/5 · Total ${mark.total}/15`,
        mark.nextFocus ? `Next focus: ${mark.nextFocus}` : null,
      ].filter((item): item is string => Boolean(item));
      tips.push({
        id: mark.id,
        materialKind: "writing_mark",
        summaryEn: mark.kidNotes || mark.summary,
        trainingDirections: directions,
        createdAt: mark.createdAt,
        completedAt: mark.createdAt,
        refId: mark.refId,
      });
    }
  }

  if (subject === "reading" || subject === "writing") {
    tips.sort((a, b) => String(b.completedAt || b.createdAt).localeCompare(String(a.completedAt || a.createdAt)));
  }

  return tips;
}

export async function getMaterialForCodex(
  db: D1Database,
  profileId: string,
  materialId: string,
  userId: string,
) {
  return db.prepare(
    `SELECT m.id, m.kind, m.title, m.source_url AS url, m.notes, m.file_key AS fileKey,
            m.file_name AS fileName, m.file_type AS fileType, m.exam_goal AS examGoal,
            m.subject, m.created_by_user_id AS createdByUserId, p.nickname
     FROM shelf_materials m JOIN profiles p ON p.id = m.profile_id
     WHERE m.id = ? AND m.profile_id = ? AND ${parentAccess}`,
  ).bind(materialId, profileId, userId).first<MaterialRow>();
}

export async function listMaterialsForCodexBank(
  db: D1Database,
  profileId: string,
  goal: ExamGoal,
  userId: string,
  subject: PracticeSubject = "thinking",
) {
  const profile = await db.prepare(
    `SELECT p.nickname FROM profiles p WHERE p.id = ? AND ${parentAccess}`,
  ).bind(profileId, userId).first<{ nickname: string }>();
  if (!profile) return null;

  const { results } = await db.prepare(
    `SELECT m.id, m.kind, m.title, m.source_url AS url, m.notes, m.file_key AS fileKey,
            m.file_name AS fileName, m.file_type AS fileType, m.exam_goal AS examGoal,
            m.subject, m.created_by_user_id AS createdByUserId
     FROM shelf_materials m JOIN profiles p ON p.id = m.profile_id
     WHERE m.profile_id = ? AND m.exam_goal = ? AND m.subject = ? AND ${parentAccess}
     ORDER BY m.kind, m.created_at DESC, m.id DESC`,
  ).bind(profileId, goal, subject, userId).all<Omit<MaterialRow, "nickname">>();

  return { nickname: profile.nickname, materials: results };
}

type BankMaterial = Omit<MaterialRow, "nickname" | "examGoal" | "createdByUserId" | "subject"> & {
  subject?: PracticeSubject;
};

function materialLines(materials: BankMaterial[]) {
  return materials.map((item) => [
    `- [${item.kind}] ${item.title} (material_id=${item.id})`,
    item.fileKey ? `  r2_key=${item.fileKey} file=${item.fileName || item.id}` : null,
    item.url ? `  url=${item.url}` : null,
    item.notes?.trim() ? `  notes=${item.notes.trim().slice(0, 240)}` : null,
  ].filter(Boolean).join("\n")).join("\n");
}

export type ReadingCodexTask = "bank" | "remediation";

/**
 * One Codex task for the whole archive module: coaching + misc sources → refresh bank / reading prep.
 */
export function buildCodexBankBrief(input: {
  profileId: string;
  goal: ExamGoal;
  nickname: string;
  actorUserId: string;
  materials: BankMaterial[];
  subject?: PracticeSubject;
  readingTask?: ReadingCodexTask;
}) {
  const subject = input.subject ?? "thinking";
  if (subject === "reading") {
    return input.readingTask === "remediation"
      ? buildCodexReadingRemediationBrief(input)
      : buildCodexReadingBankBrief(input);
  }
  if (subject === "mathematics") {
    return buildCodexMathematicsBankBrief(input);
  }
  if (subject === "writing") {
    return buildCodexWritingMarkBrief(input);
  }

  const { profileId, goal, nickname, actorUserId, materials } = input;
  const stamp = nowIso();
  const coaching = materials.filter((item) => item.kind !== "study_material");
  const practiceSources = materials.filter((item) => item.kind === "study_material");

  return [
    "GritRoom Codex practice-bank generation",
    "",
    "You are working in the local gritroom repo with wrangler access to remote D1/R2.",
    "Use ALL shelf inputs below (coaching reports/videos + miscellaneous practice-question sources)",
    "plus official thinking blueprints to refresh the active Thinking Skills practice question bank.",
    "Write original Selective/OC Thinking Skills items. Do NOT copy commercial or NSW sample stems.",
    "Follow each blueprint authoring_rule and verification_rule. Respect evidence limits from coaching notes.",
    "Imitate the uploaded miscellaneous practice sources for difficulty, method and option craft — real papers are",
    "exam-like, not one-line riddles. Prefer stems and options that are slightly concise / tighter than long coaching",
    "explanations: enough context to solve, without padded prose. Prefer visual stems: aim for at least half of new",
    "items to use a figure, table, chart, diagram or spatial layout (upload to R2) when the blueprint can support it.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${nickname}`,
    `- exam_goal: ${goal}`,
    `- subject: thinking`,
    `- actor_user_id: ${actorUserId}`,
    `- prepared_at: ${stamp}`,
    "",
    "## Where to read",
    `- D1: ${CODEX_D1_NAME} (${CODEX_D1_ID}) via wrangler.d1.jsonc`,
    `- R2 bucket: ${CODEX_R2_BUCKET}`,
    "",
    "Official foundations:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, skill, title, method, authoring_rule, verification_rule FROM thinking_blueprints;"`,
    "```",
    "",
    "Current active Thinking Skills bank (do not delete old versions; insert new versions instead):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT blueprint_id, practice_pool, COUNT(*) AS n FROM practice_questions WHERE status = 'active' AND subject = 'thinking' AND (exam_goal IS NULL OR exam_goal = '${goal}') GROUP BY blueprint_id, practice_pool ORDER BY blueprint_id, practice_pool;"`,
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, blueprint_id, substr(prompt,1,180) AS prompt, correct_option, image_key, status FROM practice_questions WHERE status = 'active' AND subject = 'thinking' AND (exam_goal IS NULL OR exam_goal = '${goal}') ORDER BY blueprint_id, id, version;"`,
    "```",
    "Repeated stem openings already in the bank (avoid these chassis):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT substr(lower(prompt),1,48) AS opening, COUNT(*) AS n FROM practice_questions WHERE status = 'active' AND subject = 'thinking' AND (exam_goal IS NULL OR exam_goal = '${goal}') GROUP BY substr(lower(prompt),1,48) HAVING n > 1 ORDER BY n DESC LIMIT 20;"`,
    "```",
    "",
    "Succeeded material analyses already on file:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT material_id, summary_en, training_directions_json, evidence_limits FROM material_analyses WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'thinking' AND status = 'succeeded' ORDER BY created_at DESC;"`,
    "```",
    "",
    "Evolved learning evidence (analyses, attempts, parent feedback):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT kind, summary, created_at FROM learning_evidence WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'thinking' ORDER BY created_at DESC LIMIT 200;"`,
    "```",
    "",
    "Recent practice attempts (what the learner got right/wrong):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT question_id, question_version, blueprint_id, is_correct, confidence, substr(question_prompt,1,80) AS prompt, substr(draft_notes,1,120) AS notes FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'thinking' AND finalized_at IS NOT NULL ORDER BY finalized_at DESC LIMIT 200;"`,
    "```",
    "",
    "Weak-spot blueprints for this learner (incorrect finalized attempts, highest miss count first):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT blueprint_id, COUNT(*) AS misses FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'thinking' AND finalized_at IS NOT NULL AND is_correct = 0 AND selected_option IS NOT NULL AND blueprint_id IS NOT NULL GROUP BY blueprint_id ORDER BY misses DESC, blueprint_id LIMIT 8;"`,
    "```",
    "",
    "Active parent feedback:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT body, created_at FROM shelf_feedback WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'thinking' AND withdrawn_at IS NULL ORDER BY created_at DESC;"`,
    "```",
    "",
    `## Coaching reports & videos (${coaching.length})`,
    coaching.length ? materialLines(coaching) : "(none in this archive)",
    "",
    `## Practice questions from miscellaneous sources (${practiceSources.length})`,
    "CRITICAL style models — download and study these pages before authoring.",
    "Match their difficulty, multi-step reasoning, option craft, and visual density — but keep wording slightly",
    "more concise where the sample is wordy: clear stem + options, not essay-length setup.",
    "In real Selective/OC Thinking Skills, graph / table / diagram / spatial items are a large share (target ≥ 50%).",
    "Use these sources for difficulty, method and layout cues only. Invent new scenarios; never reproduce protected text or figures.",
    practiceSources.length ? materialLines(practiceSources) : "(none in this archive — still prefer visual stems where blueprints allow)",
    "",
    "Download each R2 file you need, e.g.:",
    "```sh",
    `npx wrangler r2 object get ${CODEX_R2_BUCKET}/R2_KEY --file /tmp/source.bin --remote`,
    "```",
    "",
    "## What to write",
    goal === "selective"
      ? "This refresh should ADD about 90 new active Thinking Skills questions (subject = 'thinking'):"
        + " enough for 2 full 40-question timed papers (80) plus 10 weak-spot items (90 total)."
      : "This refresh should ADD about 70 new active Thinking Skills questions (subject = 'thinking'):"
        + " enough for 2 full 30-question timed papers (60) plus 10 weak-spot items (70 total).",
    goal === "selective"
      ? "Selective mix for the ~90 new items: about 10 on the learner’s weak-spot blueprints"
        + " (from the miss counts above — these feed Practice weak spots only),"
        + " and the remaining ~80 as a balanced timed-paper pool across blueprints."
      : "OC mix for the ~70 new items: about 10 on the learner’s weak-spot blueprints"
        + " (from the miss counts above — these feed Practice weak spots only),"
        + " and the remaining ~60 as a balanced timed-paper pool across blueprints.",
    "Do NOT skew the timed-paper pool toward weak spots — a full timed paper should feel like a real exam mix,",
    "with only a light touch of weaker skills (not remediation-heavy). Keep weak-spot reinforcement mainly in the separate ~10 items.",
    goal === "selective"
      ? "If there are no weak-spot misses yet, spread all ~90 evenly across blueprints (still keep coverage for two timed papers)."
      : "If there are no weak-spot misses yet, spread all ~70 evenly across blueprints (still keep coverage for two timed papers).",
    "Also honour training directions from material analyses and parent feedback when choosing which weak blueprints to reinforce — lightly, not as the main timed-paper theme.",
    "Several original items per blueprint is expected; one-per-blueprint is not enough.",
    "Prefer fresh stems over near-copies of active bank items. Keep official blueprint coverage so the bank is not only remediation.",
    "CRITICAL variety — the current bank already overuses a few chassis. A new item is repetitive if it keeps the same",
    "setup pattern with new names. Before writing, read the repeated openings query above.",
    "Do NOT reuse those openings or their close cousins, including:",
    "- lettered rows such as 'Place items A, B, C… in the numbered row'",
    "- shaded-plate / black-dot rotation diagrams",
    "- mosaic / grey-cell tiling diagrams",
    "- two rigid pieces filling one white region",
    "- 'Every X receives Y. Any Y that is Z…' rule chains with only the nouns swapped.",
    "Change the setting, objects, constraint type, what is asked, AND the visual layout.",
    "Within this batch, use each chassis at most once. Rotate worlds: travel, sport, science, maps, machines,",
    "schedules, workshops, weather, farms, museums, recipes, language puzzles — not the same museum/depot/nursery loop.",
    "Vary the question form too (which must be true / which cannot be true / which fact is needed / which arrangement fits).",
    "Insert new active practice_questions rows with subject = 'thinking'",
    `Set exam_goal = '${goal}' on every new Thinking Skills row. Set practice_pool = 'general' for the balanced ~${goal === "selective" ? 80 : 60} items and 'focus' for the separate ~10 weak-spot items. The application excludes focus-pool items from timed, daily and diagnostic sessions.`,
    "(same id with version = previous max + 1, or new ids for added coverage).",
    "Write exam-like stems (context + data + question) that are slightly concise — not short toy prompts, and not padded.",
    "Options A–D should also stay tight: clear, parallel wording without long explanations inside the choices.",
    "Across the refresh batch, at least half of new active items should include a figure or table image in R2",
    "(graphs, tables, diagrams, maps, nets, rotations, count grids, etc.) when the skill can use one.",
    "Text-only is OK only when a visual would not help that blueprint.",
    "Every new question MUST include explanation_en: a short kid-facing review (why the correct option works,",
    "and why common traps fail). Codex writes these reviews — there is no in-app learner chat.",
    "For visual items, upload an immutable object under",
    "`question-bank/{questionId}/v{version}/figure.webp` in R2 and set image_key / image_name / image_type.",
    "Retire superseded versions with status = 'retired' only after the new active version is inserted.",
    "",
    "Example insert shape:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO practice_questions (id, version, blueprint_id, blueprint_version, prompt, options_json, correct_option, explanation_en, status, subject, exam_goal, practice_pool, created_at) VALUES ('q-example', 2, 'necessary-vs-sufficient', 1, 'PROMPT', '{\\"A\\":\\"\\",\\"B\\":\\"\\",\\"C\\":\\"\\",\\"D\\":\\"\\"}', 'B', 'WHY_B_IS_RIGHT', 'active', 'thinking', '${goal}', 'general', '${stamp}');"`,
    "```",
    "",
    "Confirm coverage:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT blueprint_id, id, version, substr(prompt,1,120) AS prompt, substr(explanation_en,1,80) AS explanation FROM practice_questions WHERE status = 'active' AND subject = 'thinking' AND (exam_goal IS NULL OR exam_goal = '${goal}') ORDER BY blueprint_id, id;"`,
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT substr(lower(prompt),1,48) AS opening, COUNT(*) AS n FROM practice_questions WHERE status = 'active' AND subject = 'thinking' AND (exam_goal IS NULL OR exam_goal = '${goal}') GROUP BY substr(lower(prompt),1,48) HAVING n > 1 ORDER BY n DESC LIMIT 20;"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Thinking Skills → Practice bank / start a new practice session.",
  ].join("\n");
}

/**
 * Writing is open-response: assign learner-visible prompts (using past writing as reference)
 * and/or mark shelf drafts against the three blueprints. Not an MCQ bank.
 */
function buildCodexWritingMarkBrief(input: {
  profileId: string;
  goal: ExamGoal;
  nickname: string;
  actorUserId: string;
  materials: BankMaterial[];
}) {
  const { profileId, goal, nickname, actorUserId, materials } = input;
  const stamp = nowIso();
  const promptEvidenceId = createId("evd");
  const promptRef = createId("wpr");
  const markEvidenceId = createId("evd");
  const markId = createId("wmk");
  const coaching = materials.filter((item) => item.kind === "coaching_report" || item.kind === "coaching_video");
  const drafts = materials.filter((item) => item.kind === "study_material" || item.kind === "marked_paper");

  return [
    "GritRoom Codex Writing coaching (prompts + marks)",
    "",
    "You are working in the local gritroom repo with wrangler access to remote D1/R2.",
    `Support ${nickname}’s Selective-style Writing (one typed task, ~30 minutes) using writing_blueprints.`,
    "Do NOT insert practice_questions, reading_questions, or mathematics_questions rows for Writing.",
    "Never copy commercial or NSW sample text — invent original prompts.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${nickname}`,
    `- exam_goal: ${goal}`,
    `- subject: writing`,
    `- actor_user_id: ${actorUserId}`,
    `- prepared_at: ${stamp}`,
    "",
    "## Where to read",
    `- D1: ${CODEX_D1_NAME} (${CODEX_D1_ID}) via wrangler.d1.jsonc`,
    `- R2 bucket: ${CODEX_R2_BUCKET}`,
    "",
    "Official Writing format + blueprints:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, exam_goal, kind, label, url, question_count, minutes, substr(notes,1,200) AS notes FROM writing_sources WHERE exam_goal = '${goal}';"`,
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, skill, title, method, authoring_rule, verification_rule FROM writing_blueprints;"`,
    "```",
    "",
    "CRITICAL — existing writing as reference (read these before inventing a new topic):",
    "Past marks (weak skills, titles, kid notes):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, ref_id, substr(summary,1,400) AS summary, created_at FROM learning_evidence WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'writing' AND kind = 'writing_mark' ORDER BY created_at DESC LIMIT 40;"`,
    "```",
    "Assigned prompts already on file:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, ref_id, substr(summary,1,400) AS summary, created_at FROM learning_evidence WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'writing' AND kind = 'writing_prompt' ORDER BY created_at DESC LIMIT 20;"`,
    "```",
    "",
    "Active parent feedback:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT body, created_at FROM shelf_feedback WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'writing' AND withdrawn_at IS NULL ORDER BY created_at DESC;"`,
    "```",
    "",
    `## Coaching reports & videos (${coaching.length})`,
    coaching.length ? materialLines(coaching) : "(none in this archive)",
    "",
    `## Learner drafts / marked samples / prompt sheets on the shelf (${drafts.length})`,
    "Download R2 files — these are the learner’s existing writing and any prompt PDFs. Use them as reference for difficulty, form, and voice.",
    drafts.length ? materialLines(drafts) : "(none on the shelf yet)",
    "",
    "Download each R2 file you need, e.g.:",
    "```sh",
    `npx wrangler r2 object get ${CODEX_R2_BUCKET}/R2_KEY --file /tmp/source.bin --remote`,
    "```",
    "",
    "## What to write",
    goal === "oc"
      ? "OC has no official Writing paper. You may still assign composition prompts and mark drafts for coaching."
      : "Selective Writing: one open-response task, 30 minutes, marked for content and style.",
    "",
    "### A) Assign a learner-visible Writing prompt (usually do this)",
    "INSERT learning_evidence kind = 'writing_prompt', subject = 'writing'.",
    "The learner sees Title + Brief in Learner room → Writing. Base the topic on:",
    "- weakest skills from past writing_mark rows (Focus skill = that blueprint id when possible)",
    "- forms / themes from their earlier drafts on the shelf (do not repeat the same prompt)",
    "- coaching directions and parent feedback",
    "Only one Status: active prompt should be current — if an older active prompt exists, UPDATE its Status line to archived",
    "(or insert the new one as active and note the parent should treat the newest active as current).",
    "",
    "Use EXACTLY this labelled layout in summary (≤4000 chars):",
    "",
    "Writing prompt",
    "Status: active",
    "Title: SHORT TITLE",
    "Form: letter|article|story|speech|…",
    "Audience: who they write for",
    "Minutes: 30",
    "Focus skill: task-response|organisation|language-control",
    "Brief:",
    "Full exam-style prompt the child should write from (audience, purpose, form, constraints).",
    "Why this prompt:",
    "One short parent/Codex note: which past piece or weak skill this builds on.",
    "",
    "Example prompt insert:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${promptEvidenceId}', '${profileId}', '${goal}', 'writing', 'writing_prompt', '${promptRef}', 'Writing prompt\\nStatus: active\\nTitle: New sports club\\nForm: letter\\nAudience: the principal\\nMinutes: 30\\nFocus skill: language-control\\nBrief:\\nWrite a letter to your principal persuading them to start an after-school sports club. Give three clear reasons and end with a polite request.\\nWhy this prompt:\\nBuilds on last mark’s weak language-control; similar persuasive letter form to their garden draft.', '${stamp}');"`,
    "```",
    "",
    "### B) Mark a real learner draft (when a new response is on the shelf)",
    "Score integers 0–5 on Task response, Organisation, Language control (blueprint ids task-response, organisation, language-control).",
    "Total = sum (max 15). Name Weakest blueprint id.",
    "INSERT learning_evidence kind = 'writing_mark'. Do not invent a fake draft to mark.",
    "",
    "Writing mark",
    "Date: YYYY-MM-DD",
    "Prompt title: SHORT TITLE",
    "Task response: N/5",
    "Organisation: N/5",
    "Language control: N/5",
    "Total: N/15",
    "Weakest: task-response|organisation|language-control",
    "Kid notes:",
    "2–5 short sentences for the child.",
    "Next focus:",
    "One drill for the next sitting.",
    "",
    "Example mark insert:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${markEvidenceId}', '${profileId}', '${goal}', 'writing', 'writing_mark', '${markId}', 'Writing mark\\nDate: 2026-11-22\\nPrompt title: New sports club\\nTask response: 3/5\\nOrganisation: 4/5\\nLanguage control: 3/5\\nTotal: 10/15\\nWeakest: language-control\\nKid notes:\\nYou answered the letter task clearly. Tighten word choice in paragraph 2.\\nNext focus:\\nRewrite one paragraph with more precise verbs.', '${stamp}');"`,
    "```",
    "",
    "Confirm prompts + marks:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT kind, id, substr(summary,1,200) AS summary, created_at FROM learning_evidence WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'writing' AND kind IN ('writing_prompt','writing_mark') ORDER BY created_at DESC LIMIT 30;"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Writing. The learner should open Learner room → Writing to see the active prompt, and Coach tips for marks.",
  ].join("\n");
}

/** Mathematical Reasoning bank: five-option A–E items into mathematics_questions. */
function buildCodexMathematicsBankBrief(input: {
  profileId: string;
  goal: ExamGoal;
  nickname: string;
  actorUserId: string;
  materials: BankMaterial[];
}) {
  const { profileId, goal, nickname, actorUserId, materials } = input;
  const stamp = nowIso();
  const coaching = materials.filter((item) => item.kind !== "study_material");
  const practiceSources = materials.filter((item) => item.kind === "study_material");
  const evidenceId = createId("evd");
  const packId = createId("mqp");

  return [
    "GritRoom Codex Mathematics practice-bank generation",
    "",
    "You are working in the local gritroom repo with wrangler access to remote D1/R2.",
    "Write original NSW Mathematical Reasoning items (35-question timed paper, 40 minutes, five options A–E).",
    "No calculator. Prefer reasoning over heavy arithmetic. Do NOT copy commercial or NSW sample stems.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${nickname}`,
    `- exam_goal: ${goal}`,
    `- subject: mathematics`,
    `- actor_user_id: ${actorUserId}`,
    `- prepared_at: ${stamp}`,
    "",
    "Official foundations:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, skill, title, method, authoring_rule, verification_rule FROM mathematics_blueprints;"`,
    "```",
    "",
    "Current active Mathematics bank:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, blueprint_id, substr(prompt,1,80) AS prompt, correct_option, status FROM mathematics_questions WHERE status = 'active' AND exam_goal = '${goal}' ORDER BY blueprint_id, id, version;"`,
    "```",
    "Repeated stem openings already in the bank (avoid these chassis):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT substr(lower(prompt),1,48) AS opening, COUNT(*) AS n FROM mathematics_questions WHERE status = 'active' AND exam_goal = '${goal}' GROUP BY substr(lower(prompt),1,48) HAVING n > 1 ORDER BY n DESC LIMIT 20;"`,
    "```",
    "",
    "Recent Mathematics attempts:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT question_id, is_correct, substr(question_prompt,1,80) AS prompt FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'mathematics' AND finalized_at IS NOT NULL ORDER BY finalized_at DESC LIMIT 100;"`,
    "```",
    "",
    "Weak-spot Mathematics blueprints for this learner (incorrect finalized attempts, highest miss count first).",
    "Join via mathematics_questions.blueprint_id — practice_attempts.blueprint_id stays null for Mathematics (FK is Thinking-only):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT q.blueprint_id, b.skill, b.title, COUNT(*) AS misses FROM practice_attempts a JOIN mathematics_questions q ON q.id = a.question_id AND q.version = a.question_version LEFT JOIN mathematics_blueprints b ON b.id = q.blueprint_id WHERE a.profile_id = '${profileId}' AND a.exam_goal = '${goal}' AND a.subject = 'mathematics' AND a.finalized_at IS NOT NULL AND a.is_correct = 0 AND q.blueprint_id IS NOT NULL GROUP BY q.blueprint_id, b.skill, b.title ORDER BY misses DESC, q.blueprint_id LIMIT 8;"`,
    "```",
    "",
    "Active parent feedback:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT body, created_at FROM shelf_feedback WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'mathematics' AND withdrawn_at IS NULL ORDER BY created_at DESC;"`,
    "```",
    "",
    `## Coaching reports & videos (${coaching.length})`,
    coaching.length ? materialLines(coaching) : "(none in this archive)",
    "",
    `## Practice sources (${practiceSources.length})`,
    practiceSources.length ? materialLines(practiceSources) : "(none in this archive)",
    "",
    "## What to write",
    "ADD about 80 new active mathematics_questions for this exam_goal:",
    "enough for 2 full 35-question timed papers (70) plus 10 weak-spot items (80 total).",
    "Mix for the ~80 new items: exactly about 10 on the learner’s weak-spot mathematics blueprints",
    "(from the miss counts above — these feed Practice weak spots),",
    "and the remaining ~70 spread across other mathematics_blueprints so two full timed papers stay balanced.",
    "If there are no weak-spot misses yet, spread all ~80 evenly across blueprints (still keep coverage for two timed papers).",
    "Do NOT skew the two timed-paper pools toward weak spots — a full 35-question paper should feel like a real exam mix.",
    "Keep the separate ~10 items as the main weak-spot reinforcement pack.",
    "Also honour training directions from material analyses and parent feedback when choosing which weak blueprints to reinforce — lightly, not as the main timed-paper theme.",
    "Several original items per blueprint is expected; one-per-blueprint is not enough.",
    "Prefer fresh stems over near-copies of active bank items.",
    "CRITICAL variety — a new item is repetitive if it keeps the same setup with new numbers.",
    "Before writing, read the repeated openings query above. Do NOT reuse those openings or close cousins,",
    "including graph stems such as 'The graph joins neighbouring points with straight…'",
    "and 'A 5 by 5 grid has columns numbered left to right…',",
    "plus the same table/chart chassis, 'which of the following is closest to', fraction-pizza or number-line templates,",
    "and shopping/recipe stories with only the quantities swapped.",
    "Change the setting, quantities, representation (words / table / diagram / graph), constraint type, AND what is asked.",
    "Within this batch, use each chassis at most once. Rotate worlds: travel, sport, science, maps, machines,",
    "schedules, workshops, weather, farms, museums, recipes — not the same shop/classroom loop.",
    "Vary the question form too (which value / which statement must be true / which method fits / which diagram).",
    "Keep stems slightly concise and exam-like: enough data to solve, without padded prose. No calculator.",
    "Every item needs five options in options_json keys A–E and explanation_en.",
    "Leave practice_attempts.blueprint_id null (Thinking FK); set mathematics_questions.blueprint_id to a mathematics blueprint id",
    "(required so weak-spot practice and refreshes can count misses by skill).",
    "Insert example:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO mathematics_questions (id, version, exam_goal, blueprint_id, prompt, options_json, correct_option, explanation_en, status, created_at) VALUES ('mq-example', 1, '${goal}', 'number-sense', 'PROMPT', '{\\"A\\":\\"\\",\\"B\\":\\"\\",\\"C\\":\\"\\",\\"D\\":\\"\\",\\"E\\":\\"\\"}', 'C', 'WHY', 'active', '${stamp}');"`,
    "```",
    "",
    "Save a pack summary:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${evidenceId}', '${profileId}', '${goal}', 'mathematics', 'mathematics_practice_pack', '${packId}', 'SUMMARY', '${stamp}');"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Mathematics → Practice bank / start a learner Mathematics session.",
  ].join("\n");
}

/** Reading practice generation: mimic uploaded + official samples; save style packs + original drafts. */
function buildCodexReadingBankBrief(input: {
  profileId: string;
  goal: ExamGoal;
  nickname: string;
  actorUserId: string;
  materials: BankMaterial[];
}) {
  const { profileId, goal, nickname, actorUserId, materials } = input;
  const stamp = nowIso();
  const coaching = materials.filter((item) => item.kind !== "study_material");
  const practiceSources = materials.filter((item) => item.kind === "study_material");
  const evidenceId = createId("evd");
  const packId = createId("rdp");

  return [
    "GritRoom Codex Reading practice generation",
    "",
    "You are working in the local gritroom repo with wrangler access to remote D1/R2.",
    `Build original ${goal === "oc" ? "OC" : "Selective"} Reading practice for ${nickname}.`,
    "Mimic the family’s uploaded practice papers AND the official NSW Reading sample papers as closely as possible",
    "in length, genre mix, question craft, distractor style and difficulty — but invent NEW passages and NEW stems.",
    "Never copy or lightly paraphrase protected commercial/NSW text or figures.",
    "Passage authenticity: prefer genuine-feeling writing, not toy or cartoonish made-up worlds.",
    "- Non-fiction (reports, magazine-style, nature/science/history): ground claims in ordinary public knowledge;",
    "  write fresh wording; do not invent impossible facts or gimmick topics.",
    "- Fiction / poetry when the style models need them: keep them exam-like",
    "  (plausible settings, natural voice) — avoid slapstick, meme humour, or fantasy fluff that real papers rarely use.",
    "",
    "Language register (learner request — lean richer, not dumbed-down):",
    "Write Selective/OC Reading English that stretches vocabulary and phrasing — more complex than everyday chat.",
    "Prefer precise, exam-like wording over simple synonyms. Examples of the shift we want:",
    "  smart → shrewd · happy → elated / content · big → substantial / considerable ·",
    "  look carefully → scrutinise · show → demonstrate / convey · hard → arduous / demanding.",
    "Use this richer register in passage prose, cloze targets, stems, and options (still clear and fair, not archaic jargon).",
    "Do not flatten official-sample difficulty into Grade-2 wording; keep density close to real NSW papers.",
    "Do NOT insert Thinking Skills practice_questions rows.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${nickname}`,
    `- exam_goal: ${goal}`,
    `- subject: reading`,
    `- actor_user_id: ${actorUserId}`,
    `- prepared_at: ${stamp}`,
    "",
    "## Where to read",
    `- D1: ${CODEX_D1_NAME} (${CODEX_D1_ID}) via wrangler.d1.jsonc`,
    `- R2 bucket: ${CODEX_R2_BUCKET}`,
    "",
    "Official Reading format + blueprints (structure target):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, exam_goal, kind, label, url, question_count, answer_count, minutes, option_count, substr(notes,1,200) AS notes FROM reading_sources WHERE exam_goal = '${goal}';"`,
    "```",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, skill, title, method, authoring_rule, verification_rule FROM reading_blueprints;"`,
    "```",
    "",
    "Download and study the official worked-example PDFs listed in reading_sources (kind = worked_examples).",
    "Also open the official format guide URL. Capture: passage length, genre mix, multi-part question patterns,",
    "option wording, and how inference vs literal detail is tested — then invent originals that feel the same.",
    "",
    "Existing Reading analyses / evidence / bank:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT material_id, substr(summary_en,1,160) AS summary, training_directions_json, substr(evidence_limits,1,160) AS limits FROM material_analyses WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND status = 'succeeded' ORDER BY created_at DESC LIMIT 50;"`,
    "```",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT kind, substr(summary,1,200) AS summary, created_at FROM learning_evidence WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' ORDER BY created_at DESC LIMIT 100;"`,
    "```",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, version, blueprint_id, passage_group, passage_title, substr(prompt,1,100) AS prompt, correct_option FROM reading_questions WHERE exam_goal = '${goal}' AND status = 'active' ORDER BY passage_group, id;"`,
    "```",
    "",
    "Recent Reading practice attempts (what the learner got right/wrong):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT a.question_id, a.question_version, q.blueprint_id, a.is_correct, a.confidence, substr(a.question_prompt,1,100) AS prompt, substr(a.draft_notes,1,120) AS notes FROM practice_attempts a LEFT JOIN reading_questions q ON q.id = a.question_id AND q.version = a.question_version WHERE a.profile_id = '${profileId}' AND a.exam_goal = '${goal}' AND a.subject = 'reading' AND a.finalized_at IS NOT NULL ORDER BY a.finalized_at DESC LIMIT 200;"`,
    "```",
    "",
    "Weak-spot Reading skills for this learner (incorrect finalized attempts, highest miss count first).",
    "Join via reading_questions.blueprint_id — practice_attempts.blueprint_id stays null for Reading (FK is Thinking-only):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT q.blueprint_id, b.skill, b.title, COUNT(*) AS misses FROM practice_attempts a JOIN reading_questions q ON q.id = a.question_id AND q.version = a.question_version LEFT JOIN reading_blueprints b ON b.id = q.blueprint_id WHERE a.profile_id = '${profileId}' AND a.exam_goal = '${goal}' AND a.subject = 'reading' AND a.finalized_at IS NOT NULL AND a.is_correct = 0 AND q.blueprint_id IS NOT NULL GROUP BY q.blueprint_id, b.skill, b.title ORDER BY misses DESC, q.blueprint_id LIMIT 8;"`,
    "```",
    "",
    "Active Reading parent feedback:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT body, created_at FROM shelf_feedback WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND withdrawn_at IS NULL ORDER BY created_at DESC;"`,
    "```",
    "",
    `## Coaching reports & videos (${coaching.length})`,
    coaching.length ? materialLines(coaching) : "(none)",
    "",
    `## Uploaded Reading practice sources (${practiceSources.length}) — PRIMARY STYLE MODELS`,
    "Group rows with the same `Passage set: …` notes line. Download every page in each set, read in order,",
    "and treat each set as one article (+ its sample questions). Match their:",
    "- passage density and richer exam-level vocabulary (not simplified chat English)",
    "- question types (detail, inference, vocab-in-context, purpose, compare, structure)",
    "- distractor craft (near-misses that feel plausible, including close synonyms at a similar register)",
    "- how many questions sit with one article",
    "Use them only as models. Invent new scenarios; never reproduce protected text.",
    practiceSources.length ? materialLines(practiceSources) : "(none — lean harder on official samples + blueprints)",
    "",
    "Download R2 files, e.g.:",
    "```sh",
    `npx wrangler r2 object get ${CODEX_R2_BUCKET}/R2_KEY --file /tmp/source.bin --remote`,
    "```",
    "",
    "Current Reading bank size (answers + articles). Timed papers consume answer_count rows — one reading_questions row = one scorable answer:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT COUNT(*) AS answers, COUNT(DISTINCT passage_group) AS articles FROM reading_questions WHERE exam_goal = '${goal}' AND status = 'active';"`,
    "```",
    "",
    "## What to produce",
    "1) Style capture: for each Passage set / useful coaching source, upsert a succeeded material_analyses row",
    "   (subject = 'reading') describing structure, skills tested, and evidence limits.",
    "2) Original Reading practice bank sized for a FULL official timed Reading paper.",
    goal === "selective"
      ? "   Selective target: at least 38 active answers after this run (official answer_count), preferably ~50–60"
        + " so one 38-answer timed paper plus Practice · 10 sets both stay possible."
      : "   OC target: at least 33 active answers after this run (official answer_count), preferably ~45–55"
        + " so one 33-answer timed paper plus Practice · 10 sets both stay possible.",
    "   Count existing active answers first; ADD only the deficit (plus a small buffer). Do not stop at a short 8–12 set.",
    "   Build original articles / passage blocks that cover the official mix from reading_sources + worked examples:",
    "   fiction/prose, vocabulary cloze, poetry, gapped-text cohesion, and multiple matching — match how many",
    "   answers sit with each block type in the official samples (multi-part on-screen items become multiple",
    "   reading_questions rows that share one passage_group when they belong to the same article/block).",
    "   Prefer genuine-feeling passages with richer vocabulary (see Language register above);",
    "   only omit a block type if the official paper for this exam goal truly lacks it.",
    "   For vocabulary cloze / gapped text: choose gap words and options at that richer register",
    "   (e.g. shrewd / elated / scrutinise), not the simplest everyday synonym.",
    "   Weak-spot mix (same idea as Thinking Skills): about half of the new stems should target the learner’s",
    "   weak-spot Reading blueprints / skills from the miss counts above; the rest should spread across other",
    "   reading_blueprints so a full timed paper and mixed Practice · 10 sets stay balanced.",
    "   If there are no Reading misses yet (or blueprint_id was missing on past bank items), spread evenly",
    "   across reading_blueprints and still honour coaching / parent-feedback training directions.",
    "   Kid-facing English explanations for every key.",
    "   Reuse the same passage_group + passage_title + passage_text for every question that belongs to one article.",
    "   CRITICAL for timed papers: GritRoom serves whole articles only — one passage_group appears as one",
    "   contiguous block of answers (e.g. Q1–Q7 for a 7-answer article), never interleaved with another article,",
    "   and that article is not reused elsewhere in the same paper.",
    "   Aim for 6–7 answers per article (prefer exactly 6 or 7). Avoid tiny 2–4 answer scraps and oversized",
    "   10+ blocks unless an official sample for this exam goal clearly uses that shape.",
    `   Article answer-counts must be able to sum exactly to the official timed total (${goal === "oc" ? "33" : "38"})`,
    `   — e.g. ${goal === "oc" ? "6+6+7+7+7 = 33" : "6+6+6+6+7+7 = 38"} using several 6–7 answer articles.`,
    "   Passage layout for clear learner display:",
    "   - passage_title = article / set title only (once)",
    "   - passage_text = optional short instruction paragraph, then a blank line, then the article body",
    "     (do NOT repeat the title inside passage_text)",
    "   - For multiple-matching / multi-extract sets, format each extract on its own block as:",
    "     Extract A\\n<body>\\n\\nExtract B\\n<body>\\n\\nExtract C\\n… (learner UI shows these as tabs)",
    "   - prompt = the single stem for that answer (e.g. which option fills gap [3] / which extract supports …)",
    "   ALWAYS set blueprint_id to a reading_blueprints.id that matches the skill tested — required so later",
    "   weak-spot refreshes can count misses by skill. Leave NULL only when no blueprint truly fits.",
    "   Insert each item into reading_questions (NOT practice_questions):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO reading_questions (id, version, exam_goal, blueprint_id, passage_group, passage_title, passage_text, prompt, options_json, correct_option, explanation_en, status, created_at) VALUES ('rq-example', 1, '${goal}', 'fiction-comprehension', 'pg-example', 'TITLE', 'PASSAGE_TEXT', 'STEM', '{\\"A\\":\\"\\",\\"B\\":\\"\\",\\"C\\":\\"\\",\\"D\\":\\"\\"}', 'B', 'WHY_B_IS_RIGHT', 'active', '${stamp}');"`,
    "```",
    "Prefer new ids for new stems. If you revise an existing id, insert version = previous + 1 and leave older versions retired only after the new active row exists.",
    "3) Also save a pack summary into learning_evidence so Parent room → Reading → Evidence can show it:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${evidenceId}', '${profileId}', '${goal}', 'reading', 'reading_practice_pack', '${packId}', 'PACK_SUMMARY_JSON_OR_TEXT', '${stamp}');"`,
    "```",
    "Put in summary (≤4000 chars) a compact plain-text pack: article titles, answer counts per article,",
    "question stems, keys, short explanations, which weak-spot skills were reinforced (if any),",
    "and which uploaded Passage set / official sample each item was modelled on (by style, not by copying).",
    "If the summary would exceed 4000 chars, split across 2–3 learning_evidence rows with the same ref_id.",
    "",
    "Confirm bank meets the full timed-paper target (answers ≥ official answer_count for this exam_goal):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT COUNT(*) AS answers, COUNT(DISTINCT passage_group) AS articles FROM reading_questions WHERE exam_goal = '${goal}' AND status = 'active';"`,
    "```",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT passage_group, COUNT(*) AS answers, substr(MAX(passage_title),1,60) AS title FROM reading_questions WHERE exam_goal = '${goal}' AND status = 'active' GROUP BY passage_group ORDER BY passage_group;"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Reading → Evidence / Practice bank,",
    "and that the learner can open Learner room → Reading for Practice · 10 or a full timed Reading paper once unused answers cover the official count.",
  ].join("\n");
}

/**
 * Reading remediation: diagnose likely misunderstandings, vocab/phrase meanings, copywork + photo check plan.
 */
function buildCodexReadingRemediationBrief(input: {
  profileId: string;
  goal: ExamGoal;
  nickname: string;
  actorUserId: string;
  materials: BankMaterial[];
}) {
  const { profileId, goal, nickname, actorUserId, materials } = input;
  const stamp = nowIso();
  const coaching = materials.filter((item) => item.kind !== "study_material");
  const practiceSources = materials.filter((item) => item.kind === "study_material");
  const evidenceId = createId("evd");
  const planId = createId("rrd");

  return [
    "GritRoom Codex Reading remediation & language drill",
    "",
    "You are working in the local gritroom repo with wrangler access to remote D1/R2.",
    `Help ${nickname} grasp Reading mistakes — not only with new MCQs.`,
    "From coaching notes, uploaded articles/questions, parent feedback and any Reading evidence,",
    "infer WHY answers go wrong (vocabulary, phrases, sentence structure, inference leaps),",
    "list the language likely misunderstood with correct kid-facing meanings,",
    "and prescribe repeated handwriting copywork. The learner photographs and uploads the writing;",
    "the parent asks Codex again so those handwriting photos are reviewed and commented on like other Reading evidence.",
    "Do NOT insert Thinking Skills practice_questions.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${nickname}`,
    `- exam_goal: ${goal}`,
    `- subject: reading`,
    `- remediation_plan_id: ${planId}`,
    `- actor_user_id: ${actorUserId}`,
    `- prepared_at: ${stamp}`,
    "",
    "## Where to read",
    `- D1: ${CODEX_D1_NAME} (${CODEX_D1_ID}) via wrangler.d1.jsonc`,
    `- R2 bucket: ${CODEX_R2_BUCKET}`,
    "",
    "Reading blueprints (skill labels only):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, skill, title, method FROM reading_blueprints;"`,
    "```",
    "",
    "Reading analyses, evidence, feedback:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT material_id, substr(summary_en,1,200) AS summary, training_directions_json FROM material_analyses WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND status = 'succeeded' ORDER BY created_at DESC LIMIT 50;"`,
    "```",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT kind, substr(summary,1,240) AS summary, created_at FROM learning_evidence WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' ORDER BY created_at DESC LIMIT 100;"`,
    "```",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT body, created_at FROM shelf_feedback WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND withdrawn_at IS NULL ORDER BY created_at DESC;"`,
    "```",
    "",
    "Incorrect Reading attempts (misses) — use these as the primary diagnosis input when present:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, selected_option, correct_option, confidence, substr(question_prompt,1,140) AS prompt, substr(draft_notes,1,120) AS notes, substr(explanation_en,1,140) AS bank_explanation, attempt_review_en IS NULL AS needs_review FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND finalized_at IS NOT NULL AND is_correct = 0 ORDER BY finalized_at DESC LIMIT 80;"`,
    "```",
    "",
    "Misses that still need a per-question kid review (attempt_review_en IS NULL):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, selected_option, correct_option, substr(question_prompt,1,140) AS prompt, substr(explanation_en,1,140) AS bank_explanation FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND finalized_at IS NOT NULL AND is_correct = 0 AND attempt_review_en IS NULL ORDER BY finalized_at DESC LIMIT 80;"`,
    "```",
    "",
    `## Coaching (${coaching.length})`,
    coaching.length ? materialLines(coaching) : "(none)",
    "",
    `## Practice sources / Passage sets (${practiceSources.length})`,
    "Join Passage sets before diagnosing language gaps in the article + its questions.",
    "Treat Handwriting · … Passage sets as learner copywork photos to review and comment on — same evidence class as other Reading uploads.",
    practiceSources.length ? materialLines(practiceSources) : "(none)",
    "",
    "Download R2 files as needed (including handwriting photos):",
    "```sh",
    `npx wrangler r2 object get ${CODEX_R2_BUCKET}/R2_KEY --file /tmp/source.bin --remote`,
    "```",
    "",
    "## What to produce (remediation plan + per-miss reviews)",
    "This Reading button replaces a separate “review incorrect attempts” action — do BOTH:",
    "A) personalised attempt_review_en notes for each Reading miss that still needs one, and",
    "B) the language remediation / copywork plan below.",
    "When handwriting photos are already on the shelf for a prior plan, also review those pages and fold comments into B.",
    "Write assumptions clearly labelled as assumptions when evidence is thin.",
    "",
    "### A) Per-miss kid reviews (same role as Thinking Skills attempt reviews)",
    "For every Reading attempt in the needs_review list, UPDATE practice_attempts.attempt_review_en",
    "with 2–4 short kid-facing sentences:",
    "- name the option they chose and why it fails in the passage",
    "- name the correct option and the key passage cue that supports it",
    "- one next-time tip (vocab, inference, structure, etc.)",
    "Max 4000 characters. Do not overwrite explanation_en. Only update subject = 'reading' rows.",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "UPDATE practice_attempts SET attempt_review_en = 'You chose B because … The correct answer is C because … Next time …' WHERE id = 'pat_EXAMPLE' AND profile_id = '${profileId}' AND subject = 'reading' AND is_correct = 0 AND attempt_review_en IS NULL;"`,
    "```",
    "",
    "### B) Remediation / copywork plan — SAVE AS TWO evidence rows (same ref_id)",
    "Row 1 · LEARNER (kid-facing — includes their own photo upload).",
    "Use this exact shape so the learner UI can highlight what to handwrite:",
    "Reading repair follow-up — N targets",
    "One short intro line naming the finished Reading paper(s) that fed this plan",
    "(date + Timed/Practice + score), e.g. From: Timed paper · 2026-11-14 · 30 of 38.",
    "The app also links those papers automatically; still write the From line for clarity.",
    "1. form / contrast — short source cue",
    "Meaning: kid-facing meaning.",
    "Model: one short new example sentence (not the exam stem).",
    "Write that Model sentence 5 times.",
    "2. …",
    "COPYWORK: write each Model sentence 5 times.",
    "Then add:",
    "- After writing: photograph each page yourself and upload in Learner room → Words & phrases",
    "  (Passage set is filled automatically as",
    `  Handwriting · ${planId}`,
    "  with Page N of M).",
    "- If handwriting photos for this (or the prior) plan are already uploaded: short kid-facing comments",
    "  on that writing (what looks solid, what to fix next sitting).",
    "Row 2 · PARENT follow-up only (learner uploads the photos; parent asks Codex to review them):",
    "1) Confirm whether handwriting photos exist under Passage set:",
    `   Handwriting · ${planId}`,
    "   (or the prior plan’s Handwriting · set listed in Practice sources)",
    "2) Ask Codex again (this remediation task) so the handwriting is reviewed and commented on with the rest of the plan",
    "3) Optional parent-facing notes on progress / next focus after that review",
    "Do not put parent-room upload steps in either row — the learner uploads their own photos.",
    "",
    "Save both rows (new ids; same ref_id). Example LEARNER row:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${evidenceId}', '${profileId}', '${goal}', 'reading', 'reading_remediation', '${planId}', 'LEARNER_PLAN_TEXT', '${stamp}');"`,
    "```",
    "Then INSERT a second learning_evidence row with a new id, same ref_id, summary starting with",
    "'Parent photo check · …' for the ask-Codex-to-review-handwriting steps.",
    `In the PARENT row, write the Passage set name clearly as: Handwriting · ${planId}`,
    "(that rrd_… code ties learner uploads to this repair — do NOT put 'Plan ID:' lines in the LEARNER row).",
    "Keep each summary ≤4000 chars. Kid-facing English in the LEARNER row;",
    "optional short parent_zh tips may be woven into the PARENT row only.",
    "",
    "Confirm Reading miss reviews are filled:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT COUNT(*) AS still_open FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'reading' AND is_correct = 0 AND finalized_at IS NOT NULL AND attempt_review_en IS NULL;"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Reading → Evidence (Words & phrases),",
    "and that the same list appears for the learner under Last results and Coach tips.",
    "Learner: copywork + upload photos. Parent: Ask Codex so handwriting is reviewed and commented on with the remediation plan.",
  ].join("\n");
}

/**
 * Codex task: write personalised kid-facing reviews for incorrect attempts that still lack attempt_review_en.
 * Thinking Skills and Mathematics only — Reading uses the remediation brief instead.
 */
export function buildCodexAttemptReviewBrief(input: {
  profileId: string;
  goal: ExamGoal;
  nickname: string;
  actorUserId: string;
  pendingCount: number;
  subject?: "thinking" | "mathematics";
}) {
  const { profileId, goal, nickname, actorUserId, pendingCount } = input;
  const subject = input.subject ?? "thinking";
  const stamp = nowIso();
  const moduleName = subject === "mathematics" ? "Mathematical Reasoning" : "Thinking Skills";
  const parentModule = subject === "mathematics" ? "Mathematics" : "Thinking Skills";

  const attemptSelect = subject === "mathematics"
    ? `SELECT a.id, a.question_id, a.question_version, q.blueprint_id, a.selected_option, a.correct_option, a.confidence, substr(a.question_prompt,1,120) AS prompt, substr(a.draft_notes,1,160) AS notes, substr(a.explanation_en,1,160) AS bank_explanation FROM practice_attempts a LEFT JOIN mathematics_questions q ON q.id = a.question_id AND q.version = a.question_version WHERE a.profile_id = '${profileId}' AND a.exam_goal = '${goal}' AND a.subject = 'mathematics' AND a.finalized_at IS NOT NULL AND a.is_correct = 0 AND a.attempt_review_en IS NULL ORDER BY a.finalized_at DESC LIMIT 200;`
    : `SELECT id, question_id, question_version, blueprint_id, selected_option, correct_option, confidence, substr(question_prompt,1,120) AS prompt, substr(draft_notes,1,160) AS notes, substr(explanation_en,1,160) AS bank_explanation FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = 'thinking' AND finalized_at IS NOT NULL AND is_correct = 0 AND attempt_review_en IS NULL ORDER BY finalized_at DESC LIMIT 200;`;

  const blueprintSelect = subject === "mathematics"
    ? "SELECT id, version, title, method, verification_rule FROM mathematics_blueprints;"
    : "SELECT id, version, title, method, verification_rule FROM thinking_blueprints;";

  return [
    `GritRoom Codex incorrect-attempt reviews (${moduleName})`,
    "",
    "You are working in the local gritroom repo with wrangler access to remote D1.",
    `Write short kid-facing reviews for incorrect ${moduleName} practice attempts that still have attempt_review_en IS NULL.`,
    `Scope is subject = '${subject}' only — do not review Reading attempts here (Reading uses remediation / copywork briefs).`,
    "These offline reviews are Codex’s job — learners practise without an in-app chat bot.",
    subject === "mathematics"
      ? "Do not invent exam rules. Use the attempt snapshot + matching mathematics_blueprints verification_rule (join via mathematics_questions; practice_attempts.blueprint_id stays null for Mathematics)."
      : "Do not invent exam rules. Use the attempt snapshot + matching thinking_blueprints verification_rule.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${nickname}`,
    `- exam_goal: ${goal}`,
    `- subject: ${subject}`,
    `- actor_user_id: ${actorUserId}`,
    `- pending_incorrect_without_review: ${pendingCount}`,
    `- prepared_at: ${stamp}`,
    "",
    "## Where to read",
    `- D1: ${CODEX_D1_NAME} (${CODEX_D1_ID}) via wrangler.d1.jsonc`,
    "",
    `Incorrect ${moduleName} attempts still needing a review (up to 200):`,
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "${attemptSelect}"`,
    "```",
    "",
    "Blueprint checks for those items:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "${blueprintSelect}"`,
    "```",
    "",
    "## What to write",
    `For each listed ${moduleName} attempt, UPDATE practice_attempts.attempt_review_en with 2–4 short sentences for the child:`,
    "- name the option they chose and why it fails",
    "- name the correct option and the key reason it works",
    "- one next-time tip tied to the blueprint method",
    "Keep English, kind, concrete. Max 4000 characters. Do not overwrite explanation_en.",
    `Optionally INSERT learning_evidence kind='review' with ref_id=attempt id and a one-line summary (subject = '${subject}').`,
    "",
    "Example update:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "UPDATE practice_attempts SET attempt_review_en = 'You chose D because … The correct answer is A because … Next time …' WHERE id = 'pat_EXAMPLE' AND profile_id = '${profileId}' AND subject = '${subject}' AND is_correct = 0 AND attempt_review_en IS NULL;"`,
    "```",
    "",
    "Confirm remaining gaps:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT COUNT(*) AS still_open FROM practice_attempts WHERE profile_id = '${profileId}' AND exam_goal = '${goal}' AND subject = '${subject}' AND is_correct = 0 AND finalized_at IS NOT NULL AND attempt_review_en IS NULL;"`,
    "```",
    "",
    `Then tell the parent to refresh Parent room → ${parentModule} → Evidence / have the learner reopen Last results.`,
  ].join("\n");
}

/**
 * Agent task for Codex: read this material from remote D1/R2 and write findings back to D1.
 * Parents click one shelf button to copy this into a Codex chat in the gritroom repo.
 */
export function buildCodexMaterialBrief(
  material: MaterialRow,
  profileId: string,
  actorUserId: string,
) {
  if (material.kind === "marked_paper") {
    return buildCodexMarkedPaperBrief(material, profileId, actorUserId);
  }

  const analysisId = createId("anl");
  const evidenceId = createId("evd");
  const stamp = nowIso();

  const readingJoin = material.subject === "reading"
    ? [
        "",
        "## Multi-page Reading passages (join images)",
        "A Reading article may need several screenshots (e.g. 4 pages for a passage + 3 sample questions).",
        "If this item belongs to a Passage set:",
        "1. List sibling Reading shelf rows for the same child/archive:",
        "```sh",
        `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, title, notes, file_key, file_name FROM shelf_materials WHERE profile_id = '${profileId}' AND exam_goal = '${material.examGoal}' AND subject = 'reading' ORDER BY created_at DESC, id DESC;"`,
        "```",
        "2. Match partners by the same `Passage set: …` notes line (preferred), or Part/Page N of M / shared stem title.",
        "3. Download every matched image/PDF from R2, read them in page order, and treat them as ONE continuous source unit.",
        "4. Write a single analysis for THIS material_id that summarises the joined passage and the style of any source questions.",
        "   Put a short joined excerpt in source_excerpt and list all partner material ids in evidence_limits.",
        "5. Do not invent missing lines between photos; if a join is uncertain, say so in evidence_limits.",
        "Prefer using the bulk Reading shelf review for practice-question sets; use this per-item path mainly for coaching reports.",
      ]
    : [];

  return [
    "GritRoom Codex material analysis",
    "",
    "You are working in the local gritroom repo. Analyse this shelf material yourself.",
    "Read from remote D1 / R2 with wrangler. Write findings straight back to remote D1.",
    "Do not invent exam questions unsupported by the source. Separate facts from assumptions.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${material.nickname}`,
    `- exam_goal: ${material.examGoal}`,
    `- subject: ${material.subject}`,
    `- material_id: ${material.id}`,
    `- kind: ${material.kind}`,
    `- title: ${material.title}`,
    material.url ? `- source_url: ${material.url}` : "- source_url: (none)",
    material.notes?.trim() ? `- notes: ${material.notes.trim()}` : "- notes: (none)",
    material.fileName ? `- file_name: ${material.fileName}` : "- file_name: (none)",
    material.fileType ? `- file_type: ${material.fileType}` : "- file_type: (none)",
    material.fileKey ? `- r2_key: ${material.fileKey}` : "- r2_key: (none — text/link only)",
    `- created_by_user_id: ${material.createdByUserId}`,
    `- actor_user_id (save as created_by): ${actorUserId}`,
    "",
    "## Where to read",
    `- D1 database name: ${CODEX_D1_NAME}`,
    `- D1 database id: ${CODEX_D1_ID}`,
    `- wrangler D1 config: wrangler.d1.jsonc`,
    `- R2 bucket: ${CODEX_R2_BUCKET}`,
    "",
    "Read the material row:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, profile_id, exam_goal, subject, kind, title, source_url, notes, file_key, file_name, file_type, created_by_user_id FROM shelf_materials WHERE id = '${material.id}' AND profile_id = '${profileId}';"`,
    "```",
    material.fileKey
      ? [
          "",
          "Download the private file from R2 (save under /tmp for reading):",
          "```sh",
          `npx wrangler r2 object get ${CODEX_R2_BUCKET}/${material.fileKey} --file /tmp/${material.fileName || material.id} --remote`,
          "```",
        ].join("\n")
      : "",
    ...readingJoin,
    "",
    "## What to produce",
    "- summary_en: English practice signals from the source",
    "- parent_zh: optional Chinese parent reading, or empty",
    "- training_directions: up to 5 concrete next practice directions (JSON array string)",
    "- evidence_limits: what this source does NOT prove",
    material.subject === "reading"
      ? "- source_excerpt: short excerpt from the joined continuous passage when pages were merged (max 8000 chars)"
      : "- source_excerpt: short excerpt/notes used (max 8000 chars)",
    "",
    "## Where to save (remote D1)",
    "Insert one succeeded analysis and one learning_evidence row. Use these ids/timestamps unless collisions force new ones:",
    `- analysis id: ${analysisId}`,
    `- evidence id: ${evidenceId}`,
    `- completed_at / created_at: ${stamp}`,
    `- model: codex`,
    "",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO material_analyses (id, material_id, profile_id, exam_goal, subject, status, summary_en, parent_zh, training_directions_json, evidence_limits, source_excerpt, model, created_by_user_id, created_at, completed_at) VALUES ('${analysisId}', '${material.id}', '${profileId}', '${material.examGoal}', '${material.subject}', 'succeeded', 'SUMMARY_EN', NULL, '[\\"DIRECTION\\"]', 'LIMITS', 'EXCERPT', 'codex', '${actorUserId}', '${stamp}', '${stamp}'); INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${evidenceId}', '${profileId}', '${material.examGoal}', '${material.subject}', 'material_analysis', '${analysisId}', 'SUMMARY_EN', '${stamp}');"`,
    "```",
    "",
    "Replace SUMMARY_EN / DIRECTION / LIMITS / EXCERPT (and parent_zh NULL if unused) with real values.",
    "Escape SQL quotes. Keep summary_en and evidence_limits non-empty.",
    "After writing, confirm with:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, status, model, substr(summary_en,1,120) AS summary FROM material_analyses WHERE material_id = '${material.id}' ORDER BY created_at DESC LIMIT 1;"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Resource shelf.",
  ].filter((line) => line !== "").join("\n");
}

/** Marked NSW / sample papers done on paper — performance evidence for the next bank iteration. */
function buildCodexMarkedPaperBrief(
  material: MaterialRow,
  profileId: string,
  actorUserId: string,
) {
  const analysisId = createId("anl");
  const evidenceId = createId("evd");
  const stamp = nowIso();

  return [
    "GritRoom Codex marked-paper review",
    "",
    "You are working in the local gritroom repo.",
    "This shelf item is a PAPER-BASED sample/government test the learner sat outside GritRoom,",
    "then the family marked and uploaded (often many page photos in one Paper set).",
    "Treat it as PERFORMANCE EVIDENCE for the next practice-bank / support iteration — not as a style model only.",
    "Do NOT copy commercial or NSW sample stems into the live bank. Extract skill gaps and next training directions.",
    "",
    "## Scope",
    `- profile_id: ${profileId}`,
    `- learner: ${material.nickname}`,
    `- exam_goal: ${material.examGoal}`,
    `- subject: ${material.subject}`,
    `- material_id: ${material.id}`,
    `- kind: marked_paper`,
    `- title: ${material.title}`,
    material.notes?.trim() ? `- notes: ${material.notes.trim()}` : "- notes: (none)",
    material.fileKey ? `- r2_key: ${material.fileKey}` : "- r2_key: (none — text/link only)",
    `- actor_user_id: ${actorUserId}`,
    `- prepared_at: ${stamp}`,
    "",
    "## Join the Paper set",
    "1. List sibling marked_paper rows for this child/archive/module:",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, title, notes, file_key, file_name FROM shelf_materials WHERE profile_id = '${profileId}' AND exam_goal = '${material.examGoal}' AND subject = '${material.subject}' AND kind = 'marked_paper' ORDER BY created_at, id;"`,
    "```",
    "2. Match partners by the same `Paper set: …` notes line (preferred) or Page N of M / shared title stem.",
    "3. Download every matched page from R2, read in page order, and treat as ONE marked paper.",
    material.fileKey
      ? [
          "Download example:",
          "```sh",
          `npx wrangler r2 object get ${CODEX_R2_BUCKET}/${material.fileKey} --file /tmp/${material.fileName || material.id} --remote`,
          "```",
        ].join("\n")
      : "",
    "",
    "## What to extract",
    "- Overall score if visible (e.g. 30/38) and paper name if known.",
    "- Which question numbers look incorrect / blank / unsure from the marked pages or parent notes.",
    `- Map misses to ${material.subject} blueprints/skills already in D1 (do not invent blueprints).`,
    "- Up to 5 concrete training_directions for the NEXT bank refresh or remediation plan.",
    "- evidence_limits: what the photos/notes do NOT prove (e.g. guessing, unmarked items).",
    "- source_excerpt: short factual mark summary (score + miss list), max 8000 chars.",
    "- summary_en: parent-facing English summary of how the learner went and what to practise next.",
    "- parent_zh: optional Chinese parent reading, or empty.",
    "",
    "Official foundations for mapping (pick the subject tables that match):",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, skill, title FROM thinking_blueprints LIMIT 50;"`,
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, skill, title FROM reading_blueprints LIMIT 50;"`,
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "SELECT id, skill, title FROM mathematics_blueprints LIMIT 50;"`,
    "```",
    "",
    "## Where to save (remote D1)",
    "Write one succeeded analysis on THIS material_id (anchor page of the set) plus learning_evidence.",
    "List partner material ids from the Paper set inside evidence_limits.",
    `- analysis id: ${analysisId}`,
    `- evidence id: ${evidenceId}`,
    `- completed_at / created_at: ${stamp}`,
    "",
    "```sh",
    `npx wrangler d1 execute ${CODEX_D1_NAME} --remote --config wrangler.d1.jsonc --command "INSERT INTO material_analyses (id, material_id, profile_id, exam_goal, subject, status, summary_en, parent_zh, training_directions_json, evidence_limits, source_excerpt, model, created_by_user_id, created_at, completed_at) VALUES ('${analysisId}', '${material.id}', '${profileId}', '${material.examGoal}', '${material.subject}', 'succeeded', 'SUMMARY_EN', NULL, '[\\"DIRECTION\\"]', 'LIMITS', 'EXCERPT', 'codex', '${actorUserId}', '${stamp}', '${stamp}'); INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at) VALUES ('${evidenceId}', '${profileId}', '${material.examGoal}', '${material.subject}', 'material_analysis', '${analysisId}', 'SUMMARY_EN', '${stamp}');"`,
    "```",
    "",
    "Then tell the parent to refresh Parent room → Marked paper tests, then use Practice bank → Ask Codex to generate the next iteration.",
  ].filter((line) => line !== "").join("\n");
}

export function parseCodexAnalysisInput(value: unknown): CodexAnalysisInput | { error: string } {
  if (!value || typeof value !== "object") return { error: "Send Codex findings as JSON." };
  const body = value as Record<string, unknown>;

  let source: Record<string, unknown> = body;
  if (typeof body.json === "string" && body.json.trim()) {
    try {
      const parsed = JSON.parse(body.json) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { error: "Codex output must be one JSON object." };
      }
      source = parsed as Record<string, unknown>;
    } catch {
      return { error: "Codex output is not valid JSON." };
    }
  }

  const summaryEn = cleanText(source.summary_en ?? source.summaryEn, 4000);
  const parentZh = cleanText(source.parent_zh ?? source.parentZh, 2000);
  const evidenceLimits = cleanText(source.evidence_limits ?? source.evidenceLimits, 2000);
  const rawDirections = source.training_directions ?? source.trainingDirections;
  const trainingDirections = Array.isArray(rawDirections)
    ? rawDirections.map((item) => cleanText(item, 240)).filter(Boolean).slice(0, 5)
    : [];
  const sourceExcerpt = cleanText(source.source_excerpt ?? source.sourceExcerpt, 8000);

  if (!summaryEn) return { error: "summary_en is required." };
  if (!evidenceLimits) return { error: "evidence_limits is required." };

  return {
    summaryEn,
    parentZh,
    trainingDirections,
    evidenceLimits,
    sourceExcerpt: sourceExcerpt || undefined,
  };
}

/** Optional HTTP write-back if an agent prefers the API over wrangler SQL. */
export async function saveCodexMaterialAnalysis(
  db: D1Database,
  profileId: string,
  materialId: string,
  userId: string,
  input: CodexAnalysisInput,
) {
  const material = await getMaterialForCodex(db, profileId, materialId, userId);
  if (!material) return { ok: false as const, status: 404 as const, error: "This resource is unavailable." };

  const analysisId = createId("anl");
  const evidenceId = createId("evd");
  const stamp = nowIso();
  const excerpt = (input.sourceExcerpt
    || material.notes?.trim()
    || `Codex review of ${material.title}`).slice(0, 8000);

  try {
    await db.batch([
      db.prepare(
        `INSERT INTO material_analyses
           (id, material_id, profile_id, exam_goal, subject, status, summary_en, parent_zh,
            training_directions_json, evidence_limits, source_excerpt, model,
            created_by_user_id, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, 'codex', ?, ?, ?)`,
      ).bind(
        analysisId,
        materialId,
        profileId,
        material.examGoal,
        material.subject,
        input.summaryEn,
        input.parentZh || null,
        JSON.stringify(input.trainingDirections),
        input.evidenceLimits,
        excerpt,
        userId,
        stamp,
        stamp,
      ),
      db.prepare(
        `INSERT INTO learning_evidence (id, profile_id, exam_goal, subject, kind, ref_id, summary, created_at)
         VALUES (?, ?, ?, ?, 'material_analysis', ?, ?, ?)`,
      ).bind(evidenceId, profileId, material.examGoal, material.subject, analysisId, input.summaryEn, stamp),
    ]);
  } catch {
    return { ok: false as const, status: 503 as const, error: "Could not save Codex findings. Try again." };
  }

  return {
    ok: true as const,
    analysis: {
      id: analysisId,
      materialId,
      status: "succeeded" as const,
      summaryEn: input.summaryEn,
      parentZh: input.parentZh || null,
      trainingDirections: input.trainingDirections,
      evidenceLimits: input.evidenceLimits,
      error: null,
      createdAt: stamp,
      completedAt: stamp,
    } satisfies MaterialAnalysis,
  };
}

function cleanText(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function parseDirections(raw: string | null) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
