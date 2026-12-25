import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadActivePracticeQuestions, loadUnusedPracticeQuestions, listWeakBlueprintIds, pickQuestions, type PracticeQuestion } from "../lib/practice.ts";

function fixture() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE practice_questions (
    id TEXT, version INTEGER, blueprint_id TEXT, blueprint_version INTEGER DEFAULT 1,
    prompt TEXT DEFAULT 'Prompt', options_json TEXT DEFAULT '{}', correct_option TEXT DEFAULT 'A',
    image_key TEXT, explanation_en TEXT, status TEXT DEFAULT 'active', subject TEXT DEFAULT 'thinking',
    PRIMARY KEY(id,version));
    CREATE TABLE practice_attempts (profile_id TEXT, exam_goal TEXT, subject TEXT,
      question_id TEXT, question_version INTEGER, finalized_at TEXT, is_correct INTEGER,
      selected_option TEXT, blueprint_id TEXT);
    INSERT INTO practice_questions (id,version,blueprint_id) VALUES ('legacy',1,'skill');`);
  sql.exec(readFileSync(new URL("../migrations/0022_thinking_question_pools.sql", import.meta.url), "utf8"));
  const db = { prepare(query: string) {
    return { bind(...values: Array<string | number>) {
      return { async all() { return { results: sql.prepare(query).all(...values) }; } };
    } };
  } } as unknown as D1Database;
  return { sql, db };
}

test("migration preserves legacy versions and enforces valid archive/pool values", () => {
  const { sql } = fixture();
  const row = sql.prepare("SELECT * FROM practice_questions WHERE id='legacy'").get();
  assert.equal(row?.version, 1);
  assert.equal(row?.exam_goal, null);
  assert.equal(row?.practice_pool, "general");
  assert.throws(() => sql.exec("UPDATE practice_questions SET practice_pool='timed'"), /CHECK/);
  assert.throws(() => sql.exec("UPDATE practice_questions SET exam_goal='other'"), /CHECK/);
  sql.close();
});

test("real bank queries isolate focus questions and exam goals while retaining shared legacy items", async () => {
  const { sql, db } = fixture();
  sql.exec(`INSERT INTO practice_questions (id,version,blueprint_id,exam_goal,practice_pool) VALUES
    ('general-sel',1,'skill','selective','general'),
    ('general-sel',2,'skill','selective','general'),
    ('reserved',1,'skill','selective','focus'),
    ('oc-only',1,'skill','oc','general');`);
  for (const mode of ["timed", "daily", "diagnostic"] as const) {
    const rows = await loadActivePracticeQuestions(db, ["skill"], "selective", mode);
    assert.deepEqual(rows.map(q => [q.id,q.version]), [["general-sel",2],["legacy",1]]);
  }
  assert.deepEqual((await loadActivePracticeQuestions(db,["skill"],"oc")).map(q=>q.id), ["legacy","oc-only"]);
  assert.deepEqual((await loadActivePracticeQuestions(db,["skill"],"selective","focus")).map(q=>q.id), ["general-sel","legacy","reserved"]);
  sql.exec(`INSERT INTO practice_attempts VALUES
    ('child','selective','thinking','general-sel',1,'done',1,'A','skill'),
    ('child','selective','thinking','reserved',1,'done',0,'B','skill');`);
  assert.deepEqual((await loadUnusedPracticeQuestions(db,"child","selective",["skill"],"focus")).map(q=>q.id), ["general-sel","legacy"]);
  sql.exec("INSERT INTO practice_attempts VALUES ('child','selective','thinking','general-sel',2,'done',1,'A','skill')");
  assert.deepEqual((await loadUnusedPracticeQuestions(db,"child","selective",["skill"])).map(q=>q.id), ["legacy"]);
  sql.close();
});

test("unanswered and other-subject attempts do not determine weak skills", async () => {
  const { sql, db } = fixture();
  const insert = sql.prepare("INSERT INTO practice_attempts VALUES ('child','selective',?,null,null,?,0,?,?)");
  for(let i=0;i<12;i++) insert.run("thinking","done",null,"unanswered");
  insert.run("thinking","done","B","answered");
  insert.run("reading","done","B","reading-skill");
  insert.run("thinking",null,"B","unfinished");
  assert.deepEqual(await listWeakBlueprintIds(db,"child","selective"), ["answered"]);
  sql.close();
});

function question(id: string, blueprintId: string, practicePool: "general" | "focus" = "general"): PracticeQuestion {
  return {id,version:1,blueprintId,blueprintVersion:1,prompt:"",optionsJson:"{}",correctOption:"A",imageKey:null,explanationEn:null,practicePool};
}

test("timed paper coverage stays balanced despite uneven stock", () => {
  const bank: PracticeQuestion[] = [];
  for(let skill=0;skill<12;skill++) for(let n=0;n<(skill===0?200:8);n++) bank.push(question(`${skill}-${n}`,`${skill}`));
  for(const goal of ["selective","oc"] as const) {
    const paper = pickQuestions(bank,"timed",goal);
    assert.equal(paper.length, goal==="selective"?40:30);
    assert.equal(new Set(paper.map(q=>q.id)).size,paper.length);
    const counts = Array.from({length:12},(_,skill)=>paper.filter(q=>q.blueprintId===`${skill}`).length);
    assert.ok(Math.max(...counts)-Math.min(...counts)<=1);
    assert.ok(counts.every(count=>count>=2));
  }
  assert.equal(bank.length,288);
});

test("focused short rounds prioritise the ten reserved reinforcement items", () => {
  const reserved = Array.from({length:10},(_,i)=>question(`reserved-${i}`,"weak","focus"));
  const general = Array.from({length:100},(_,i)=>question(`general-${i}`,"weak"));
  assert.deepEqual(new Set(pickQuestions([...general,...reserved],"focus","selective").map(q=>q.id)), new Set(reserved.map(q=>q.id)));
});
