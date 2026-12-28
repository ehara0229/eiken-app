// 英検トレーニング（準2級プラス・2級）＋ フランス語（日常会話）
// - Googleログイン（Firebase Authentication）
// - 学習記録は Firestore の users/{uid}/progress/{問題ID} に保存
// - ライトナー方式：間違えたら箱0（翌日もう一度）、正解で 1→3→7→14→30日と間隔をあける。箱5で正解したら習得済み
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, getDocs, doc, setDoc, serverTimestamp, increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);

const GRADES = {
  pre2plus: {
    label: "準2級プラス",
    files: ["pre2plus", "pre2plus_words1", "pre2plus_words2", "pre2plus_words3", "pre2plus_words4", "pre2plus_idioms", "pre2plus_quiz2", "pre2plus_quiz3", "pre2plus_reading"],
    exam: true, // 大問1〜3に分けて出題する
  },
  grade2: {
    label: "2級",
    files: ["grade2", "grade2_words1", "grade2_words2", "grade2_words3", "grade2_words4", "grade2_words5", "grade2_words6", "grade2_idioms", "grade2_quiz2", "grade2_quiz3", "grade2_reading"],
    exam: true,
  },
  french: {
    label: "フランス語",
    files: ["french_words", "french_words2", "french_phrases", "french_phrases2", "french_quiz", "french_quiz2"],
    lang: "fr-FR",
    langName: "フランス語",
    idiomLabel: "フレーズ",
    unicodeIds: true, // é や ù を区別して ID を作る（ou と où など）
  },
};
const idiomLabel = (grade) => GRADES[grade].idiomLabel || "熟語";
const quizLabel = (grade) => (GRADES[grade].exam ? "大問1" : "問題");
// 長文問題（大問2：空所補充、大問3：内容一致）。1つの長文に複数の設問があり、まとめて順番に出す
const isPassage = (type) => type === "cloze" || type === "reading";
const INTERVALS = [0, 1, 3, 7, 14, 30]; // 箱ごとの間隔（日）
const MAX_BOX = 5;
const SESSION_SIZE = 20;
const NEW_PER_SESSION = 10;
const NEW_PASSAGES = 2; // 長文は1回に新しいものを2つまで

const state = {
  user: null,
  grade: loadPref("grade", "pre2plus"),
  mode: loadPref("mode", "mix"),
  items: {},      // grade -> [item]
  progress: {},   // id -> {box, nextDue, wrongCount, correctCount, mastered}
  session: null,
  daily: {},      // "YYYY-MM-DD" -> {answered, correct}
};

// ---------- 小さな道具 ----------
const $ = (id) => document.getElementById(id);
function loadPref(k, d) { try { return localStorage.getItem("eiken_" + k) || d; } catch { return d; } }
function savePref(k, v) { try { localStorage.setItem("eiken_" + k, v); } catch { /* 無視 */ } }
function dateStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}
function shuffle(a) {
  const arr = a.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function el(tag, attrs = {}, text) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}
function show(view) {
  for (const s of document.querySelectorAll(".view")) s.hidden = s.id !== "view-" + view;
  window.scrollTo(0, 0);
}
function meaningParts(m) {
  return m.split(/[、；;（）()]/).map((s) => s.trim()).filter(Boolean);
}
function overlaps(a, b) {
  const pa = meaningParts(a);
  return meaningParts(b).some((p) => pa.includes(p));
}

// ---------- データ読み込み ----------
async function loadGrade(grade) {
  if (state.items[grade]) return state.items[grade];
  const files = await Promise.all(GRADES[grade].files.map((f) =>
    fetch(`data/${f}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : {}))));
  const items = [];
  const seen = new Set();
  const add = (it) => { if (!seen.has(it.id)) { seen.add(it.id); items.push(it); } };
  const nonWord = GRADES[grade].unicodeIds ? /[^\p{L}\p{N}]+/gu : /[^A-Za-z0-9]+/g;
  const key = (s) => s.normalize("NFC").replace(nonWord, "_");
  for (const data of files) {
    for (const [word, meaning, note] of data.words || []) {
      add({ id: `${grade}_w_${key(word)}`, type: "word", word, meaning, note });
    }
    for (const [word, meaning, note] of data.idioms || []) {
      add({ id: `${grade}_i_${key(word)}`, type: "idiom", word, meaning, note });
    }
    for (const q of data.quizzes || []) add({ ...q, type: "quiz" });
    (data.quizzesCompact || []).forEach(([question, choices, explanation], i) => {
      add({ id: `${data.quizPrefix}${String(i + 1).padStart(3, "0")}`, type: "quiz", question, choices, answer: 0, explanation });
    });
    for (const passage of data.passages || []) {
      passage.questions.forEach(([question, choices, explanation], i) => {
        add({
          id: `${passage.id}_${i + 1}`, type: passage.part === 2 ? "cloze" : "reading",
          passage, no: i + 1, question, choices, answer: 0, explanation,
        });
      });
    }
  }
  state.items[grade] = items;
  return items;
}

async function loadProgress() {
  state.progress = {};
  const snap = await getDocs(collection(db, "users", state.user.uid, "progress"));
  snap.forEach((d) => { state.progress[d.id] = d.data(); });
}

async function saveProgress(id, p) {
  state.progress[id] = p;
  try {
    await setDoc(doc(db, "users", state.user.uid, "progress", id), {
      ...p, lastAnswered: serverTimestamp(),
    });
  } catch (e) {
    console.error("記録の保存に失敗しました", e);
  }
}

async function loadDaily() {
  state.daily = {};
  const snap = await getDocs(collection(db, "users", state.user.uid, "daily"));
  snap.forEach((d) => { state.daily[d.id] = d.data(); });
}

function logDaily(ok) {
  const key = dateStr();
  const d = state.daily[key] || {};
  state.daily[key] = { answered: (d.answered || 0) + 1, correct: (d.correct || 0) + (ok ? 1 : 0) };
  setDoc(doc(db, "users", state.user.uid, "daily", key), {
    answered: increment(1), correct: increment(ok ? 1 : 0),
  }, { merge: true }).catch((e) => console.error("日ごとの記録の保存に失敗しました", e));
}

// ---------- 集計 ----------
function poolFor(grade, mode) {
  const items = state.items[grade] || [];
  if (mode === "mix") return items.filter((i) => !isPassage(i.type)); // 長文は時間がかかるので、ミックスには入れない
  return items.filter((i) => i.type === mode);
}
function stats(grade, mode) {
  const today = dateStr();
  let mastered = 0, learning = 0, fresh = 0, due = 0;
  for (const it of poolFor(grade, mode)) {
    const p = state.progress[it.id];
    if (!p) { fresh++; continue; }
    if (p.mastered) { mastered++; continue; }
    learning++;
    if (p.nextDue <= today) due++;
  }
  return { mastered, learning, fresh, due };
}

// ---------- ホーム ----------
function renderHome() {
  if (isPassage(state.mode) && !GRADES[state.grade].exam) state.mode = "quiz";
  for (const b of $("gradeTabs").children) b.classList.toggle("active", b.dataset.grade === state.grade);
  for (const b of $("modeSeg").children) b.classList.toggle("active", b.dataset.mode === state.mode);
  $("modeSeg").querySelector('[data-mode="idiom"]').textContent = idiomLabel(state.grade);
  $("modeSeg").querySelector('[data-mode="quiz"]').textContent = quizLabel(state.grade);
  for (const b of $("modeSeg").children) b.hidden = isPassage(b.dataset.mode) && !GRADES[state.grade].exam;
  $("modeSeg").classList.toggle("exam", !!GRADES[state.grade].exam);
  $("modeNote").textContent = {
    quiz: "短文の語句空所補充", cloze: "長文の語句空所補充", reading: "長文の内容一致選択（Eメール・説明文）",
    mix: "単語・熟語・大問1から出題します",
  }[state.mode] || "";
  $("modeNote").hidden = !GRADES[state.grade].exam || !$("modeNote").textContent;

  const s = stats(state.grade, state.mode);
  const box = $("stats");
  box.replaceChildren();
  for (const [n, label, cls] of [
    [s.due, "今日の復習", "due"], [s.learning, "学習中", ""],
    [s.fresh, "未学習", ""], [s.mastered, "習得済み", ""],
  ]) {
    const d = el("div", { class: "stat " + cls });
    d.append(el("b", {}, String(n)), el("span", {}, label));
    box.append(d);
  }

  let dueCount = Math.min(s.due, SESSION_SIZE);
  let newCount = Math.min(s.fresh, NEW_PER_SESSION, SESSION_SIZE - dueCount);
  if (isPassage(state.mode)) {
    const plan = planPassages(poolFor(state.grade, state.mode));
    dueCount = plan.due.length;
    newCount = plan.fresh.length;
  }
  const total = dueCount + newCount;
  if (total > 0) {
    $("todayInfo").textContent = `今回の出題：復習 ${dueCount}問 ＋ 新しい問題 ${newCount}問`;
    $("startBtn").disabled = false;
    $("aheadBtn").hidden = true;
  } else {
    $("todayInfo").textContent = s.learning > 0
      ? "今日の復習はすべて終わりました。次の復習日まで待つと、記憶に残りやすくなります。"
      : "この内容はすべて習得済みです。";
    $("startBtn").disabled = true;
    $("aheadBtn").hidden = s.learning === 0;
  }
  show("home");
}

// ---------- 出題 ----------
// 長文は、同じ長文の設問を途中で切らずに出す（復習を優先し、残りの枠に新しい長文を入れる）
function planPassages(pool) {
  const today = dateStr();
  const groupsOf = (items) => {
    const m = new Map();
    for (const i of items) m.set(i.passage.id, [...(m.get(i.passage.id) || []), i]);
    return [...m.values()];
  };
  const take = (groups, room, max = Infinity) => {
    const out = [];
    for (const g of groups.slice(0, max)) {
      if (out.length + g.length > room) break;
      out.push(...g);
    }
    return out;
  };
  const oldest = (g) => g.map((i) => state.progress[i.id].nextDue).sort()[0];
  const due = take(groupsOf(pool.filter((i) => {
    const p = state.progress[i.id];
    return p && !p.mastered && p.nextDue <= today;
  })).sort((a, b) => oldest(a).localeCompare(oldest(b))), SESSION_SIZE);
  const fresh = take(groupsOf(pool.filter((i) => !state.progress[i.id])), SESSION_SIZE - due.length, NEW_PASSAGES);
  return { due, fresh };
}

function buildSession(ahead = false) {
  const today = dateStr();
  const pool = poolFor(state.grade, state.mode);
  let queue;
  if (ahead) {
    queue = pool
      .filter((i) => state.progress[i.id] && !state.progress[i.id].mastered)
      .sort((a, b) => state.progress[a.id].nextDue.localeCompare(state.progress[b.id].nextDue))
      .slice(0, SESSION_SIZE);
    if (isPassage(state.mode)) queue = pool.filter((i) => queue.includes(i)); // 長文ごと・設問順に並べ直す
  } else if (isPassage(state.mode)) {
    const { due, fresh } = planPassages(pool);
    queue = pool.filter((i) => due.includes(i) || fresh.includes(i));
  } else {
    const due = shuffle(pool.filter((i) => {
      const p = state.progress[i.id];
      return p && !p.mastered && p.nextDue <= today;
    })).slice(0, SESSION_SIZE);
    const fresh = shuffle(pool.filter((i) => !state.progress[i.id]))
      .slice(0, Math.min(NEW_PER_SESSION, SESSION_SIZE - due.length));
    queue = shuffle(due.concat(fresh));
  }
  return { queue, index: 0, firstTotal: queue.length, correct: 0, wrongIds: new Set(), requeued: new Set(), answered: new Set() };
}

function makeQuestion(item) {
  if (item.type === "quiz" || isPassage(item.type)) {
    const order = shuffle(item.choices.map((c, i) => i));
    return {
      kind: { cloze: "大問2（長文の空所に入る語句）", reading: "大問3（長文の内容に合うもの）" }[item.type]
        || (GRADES[state.grade].exam ? "大問1（空所に入る語句）" : "問題（空所に入る語句）"),
      text: item.type === "cloze" ? `( ${item.no} ) に入る語句は？` : item.question,
      isWord: false,
      choices: order.map((i) => item.choices[i]),
      answer: order.indexOf(item.answer),
      explanation: item.explanation,
      speak: null,
    };
  }
  // 単語：外国語→日本語 か 日本語→外国語 をランダムに
  // 不正解の選択肢は、正解とも、選択肢どうしでも意味が重ならないものを選ぶ
  const others = [];
  for (const o of shuffle((state.items[state.grade] || []).filter((x) => x.type === item.type && x.id !== item.id))) {
    if ([item, ...others].some((c) => overlaps(o.meaning, c.meaning))) continue;
    others.push(o);
    if (others.length === 3) break;
  }
  const enToJa = Math.random() < 0.6;
  const opts = shuffle([item, ...others]);
  return {
    kind: (item.type === "idiom" ? idiomLabel(state.grade) : "単語") + (enToJa ? "：意味を選ぶ" : `：${GRADES[state.grade].langName || "英語"}を選ぶ`),
    text: enToJa ? item.word : item.meaning,
    isWord: enToJa,
    isPhrase: item.type === "idiom" && !!GRADES[state.grade].idiomLabel,
    choices: opts.map((o) => (enToJa ? o.meaning : o.word)),
    answer: opts.indexOf(item),
    explanation: `${item.word}：${item.meaning}${item.note ? `【${item.note}】` : ""}`,
    speak: item.word,
  };
}

// ---------- 発音（ブラウザの読み上げ機能） ----------
// 自然に聞こえる声を優先する（端末にあるものだけ使う）
const GOOD_VOICES = {
  "fr-FR": ["Thomas", "Audrey", "Aurélie", "Google français", "Microsoft Denise", "Microsoft Hortense"],
  "en-US": ["Samantha", "Google US English", "Microsoft Aria", "Microsoft Zira"],
};
const voiceLang = (v) => v.lang.replace("_", "-").toLowerCase();
function pickVoice(voices, lang) {
  const exact = voices.filter((v) => voiceLang(v) === lang.toLowerCase());
  for (const name of GOOD_VOICES[lang] || []) {
    const v = exact.find((x) => x.name.startsWith(name));
    if (v) return v;
  }
  const near = voices.filter((v) => voiceLang(v).split("-")[0] === lang.split("-")[0]);
  return exact.find((v) => v.default) || exact[0] || near[0] || null;
}
if ("speechSynthesis" in window) speechSynthesis.getVoices(); // 声の一覧を先に読み込ませる

let utterance = null; // 再生中に破棄されて音が途切れるのを防ぐため、参照を残す
let speakTimer = 0;
function speakMsg(text) {
  $("speakMsg").textContent = text;
  $("speakMsg").hidden = !text;
}
function speak(text, lang) {
  const synth = window.speechSynthesis;
  clearTimeout(speakTimer);
  speakMsg("");
  const voices = synth.getVoices();
  const voice = pickVoice(voices, lang);
  const langName = lang.startsWith("fr") ? "フランス語" : "英語";
  if (voices.length && !voice) {
    speakMsg(`この端末には${langName}の音声が入っていません。端末の設定で${langName}の音声を追加してください。`);
    return;
  }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = voice ? voice.lang.replace("_", "-") : lang;
  if (voice) u.voice = voice;
  const failed = () => {
    if (utterance === u) speakMsg("発音を再生できませんでした。もう一度押すか、別のブラウザでお試しください。");
  };
  u.onstart = () => { clearTimeout(speakTimer); if (utterance === u) speakMsg(""); };
  u.onerror = (e) => {
    if (e.error === "canceled" || e.error === "interrupted") return;
    clearTimeout(speakTimer);
    console.error("発音の再生に失敗しました", e.error);
    failed();
  };
  utterance = u;
  const play = () => {
    synth.resume();
    synth.speak(u);
    speakTimer = setTimeout(failed, 4000);
  };
  // 停止の直後に再生すると音が出ないブラウザがあるので、再生中だったときだけ少し待つ
  if (synth.speaking || synth.pending) {
    synth.cancel();
    speakTimer = setTimeout(play, 120);
  } else {
    play();
  }
}
function stopSpeak() {
  clearTimeout(speakTimer);
  utterance = null;
  speakMsg("");
  if ("speechSynthesis" in window && (speechSynthesis.speaking || speechSynthesis.pending)) speechSynthesis.cancel();
}

const canSpeak = (q) => !!q.speak && "speechSynthesis" in window;

// 長文を表示する。空所は番号で示し、今回もう解いた空所には正解を入れておく
function renderPassage(item) {
  const box = $("passage");
  box.replaceChildren();
  box.hidden = !item.passage;
  if (!item.passage) return;
  const s = state.session;
  const { title, text, questions } = item.passage;
  box.append(el("h3", {}, title));
  for (const para of text.split("\n\n")) {
    const p = el("p");
    for (const part of para.split(/(\{\d\})/)) {
      const m = part.match(/^\{(\d)\}$/);
      if (!m) { p.append(part); continue; }
      const no = Number(m[1]);
      if (no === item.no) p.append(el("mark", { id: "blank" }, `( ${no} )`));
      else if (s.answered.has(`${item.passage.id}_${no}`)) p.append(el("u", {}, questions[no - 1][1][0]));
      else p.append(`( ${no} )`);
    }
    box.append(p);
  }
}

function renderQuestion() {
  stopSpeak();
  const s = state.session;
  const item = s.queue[s.index];
  const q = makeQuestion(item);
  const samePassage = !!item.passage && s.current?.item.passage === item.passage;
  s.current = { item, q };
  renderPassage(item);

  const done = Math.min(s.index, s.queue.length);
  $("progressBar").style.width = `${(done / s.queue.length) * 100}%`;
  $("progressText").textContent = `${s.index + 1} / ${s.queue.length}`;
  $("qKind").textContent = q.kind;
  $("qText").textContent = q.text;
  $("qText").className = "question" + (q.isWord ? " word" : "") + (q.isWord && q.isPhrase ? " phrase" : "");
  // 外国語を選ぶ問題では、発音が答えのヒントになるので、答えたあとに出す
  $("speakBtn").hidden = !(q.isWord && canSpeak(q));
  $("feedback").hidden = true;
  $("nextBtn").hidden = true;

  const box = $("choices");
  box.replaceChildren();
  q.choices.forEach((c, i) => {
    const b = el("button", {}, `${i + 1}. ${c}`);
    b.addEventListener("click", () => answer(i));
    box.append(b);
  });
  show("quiz");
  if (samePassage) $(item.type === "cloze" ? "blank" : "qText").scrollIntoView({ block: item.type === "cloze" ? "center" : "start" });
}

async function answer(i) {
  const s = state.session;
  const { item, q } = s.current;
  const ok = i === q.answer;
  const buttons = [...$("choices").children];
  buttons.forEach((b, idx) => {
    b.disabled = true;
    if (idx === q.answer) b.classList.add("correct");
    else if (idx === i) b.classList.add("wrong");
  });

  const fb = $("feedback");
  fb.replaceChildren(el("strong", {}, ok ? "正解！" : `不正解… 正解は ${q.answer + 1}`), el("span", {}, q.explanation || ""));
  fb.className = "feedback " + (ok ? "ok" : "ng");
  fb.hidden = false;
  if (item.type === "cloze") $("blank").textContent = item.choices[item.answer];
  $("speakBtn").hidden = !canSpeak(q);
  $("nextBtn").hidden = false;

  // ライトナー方式で記録を更新（同じ回の再出題では記録を変えない）
  const isRetry = s.answered.has(item.id);
  if (!isRetry) {
    s.answered.add(item.id);
    const prev = state.progress[item.id] || { box: 0, wrongCount: 0, correctCount: 0, mastered: false };
    const p = { ...prev };
    if (ok) {
      p.correctCount = (p.correctCount || 0) + 1;
      if ((prev.box || 0) >= MAX_BOX) {
        p.mastered = true;
      } else {
        p.box = (prev.box || 0) + 1;
        p.nextDue = dateStr(INTERVALS[p.box]);
      }
      s.correct++;
    } else {
      p.wrongCount = (p.wrongCount || 0) + 1;
      p.box = 0;
      p.mastered = false;
      p.nextDue = dateStr(1);
      s.wrongIds.add(item.id);
    }
    saveProgress(item.id, p);
    logDaily(ok);
  }
  // 間違えた問題は、この回の最後にもう一度だけ出す
  if (!ok && !s.requeued.has(item.id)) {
    s.requeued.add(item.id);
    s.queue.push(item);
  }
}

function next() {
  const s = state.session;
  s.index++;
  if (s.index >= s.queue.length) return finish();
  renderQuestion();
}

function finish() {
  stopSpeak();
  const s = state.session;
  $("resultText").textContent = `${s.firstTotal}問中 ${s.correct}問 正解`;
  const box = $("resultWrong");
  box.replaceChildren();
  if (s.wrongIds.size) {
    box.append(el("p", { class: "muted small" }, "間違えた問題（明日もう一度出題されます）"));
    const ul = el("ul", { class: "wronglist" });
    for (const id of s.wrongIds) {
      const it = (state.items[state.grade] || []).find((x) => x.id === id);
      if (it) ul.append(el("li", {}, describe(it)));
    }
    box.append(ul);
  }
  state.session = null;
  show("result");
}

function describe(it) {
  if (it.type === "word" || it.type === "idiom") return `${it.word}：${it.meaning}`;
  if (it.type === "cloze") return `【${it.passage.title}】( ${it.no} ) ${it.choices[it.answer]}`;
  if (it.type === "reading") return `【${it.passage.title}】${it.question} → ${it.choices[it.answer]}`;
  return `${it.question.replace("(   )", `( ${it.choices[it.answer]} )`)}`;
}

// ---------- 苦手リスト ----------
function renderWeak() {
  $("weakTitle").textContent = `苦手な問題（${GRADES[state.grade].label}）`;
  const list = $("weakList");
  list.replaceChildren();
  const items = (state.items[state.grade] || [])
    .filter((i) => state.progress[i.id]?.wrongCount)
    .sort((a, b) => state.progress[b.id].wrongCount - state.progress[a.id].wrongCount)
    .slice(0, 50);
  if (!items.length) {
    list.append(el("p", { class: "muted" }, "まだ間違えた問題はありません。"));
  }
  for (const it of items) {
    const p = state.progress[it.id];
    const li = el("li");
    li.append(el("div", {}, describe(it)));
    const status = p.mastered ? "習得済み" : `次の復習：${p.nextDue}`;
    li.append(el("div", { class: "meta" }, `間違えた回数 ${p.wrongCount}回 ・ ${status}`));
    list.append(li);
  }
  show("weak");
}

// ---------- 進捗 ----------
function countFor(items) {
  let mastered = 0, learning = 0, fresh = 0, correct = 0, wrong = 0;
  const boxes = [0, 0, 0, 0, 0, 0];
  for (const it of items) {
    const p = state.progress[it.id];
    if (!p) { fresh++; continue; }
    correct += p.correctCount || 0;
    wrong += p.wrongCount || 0;
    if (p.mastered) { mastered++; continue; }
    learning++;
    boxes[Math.min(p.box || 0, MAX_BOX)]++;
  }
  return { total: items.length, mastered, learning, fresh, correct, wrong, boxes };
}
function pct(a, b) { return b ? Math.round((a / b) * 100) : 0; }
function stackBar(segs) {
  const total = segs.reduce((a, s) => a + s.n, 0) || 1;
  const b = el("div", { class: "pbar" });
  for (const s of segs) {
    if (!s.n) continue;
    const d = el("div", { class: "pseg " + s.cls, title: `${s.label} ${s.n}` });
    d.style.width = `${(s.n / total) * 100}%`;
    b.append(d);
  }
  return b;
}

function renderProgress() {
  const root = $("progressBody");
  root.replaceChildren();

  // 日ごとの学習記録
  const today = dateStr();
  const days = [];
  for (let i = 13; i >= 0; i--) days.push(dateStr(-i));
  let streak = 0;
  for (let i = state.daily[today]?.answered ? 0 : 1; state.daily[dateStr(-i)]?.answered; i++) streak++;
  const totalAnswered = Object.values(state.daily).reduce((a, d) => a + (d.answered || 0), 0);

  const card = el("div", { class: "card" });
  card.append(el("h3", {}, "学習の記録"));
  const kpis = el("div", { class: "kpis" });
  for (const [v, l] of [
    [`${streak}日`, "連続学習"],
    [`${state.daily[today]?.answered || 0}問`, "今日"],
    [`${totalAnswered}問`, "累計"],
  ]) {
    const k = el("div", { class: "kpi" });
    k.append(el("b", {}, v), el("span", {}, l));
    kpis.append(k);
  }
  card.append(kpis);
  const max = Math.max(1, ...days.map((d) => state.daily[d]?.answered || 0));
  const chart = el("div", { class: "daychart" });
  for (const d of days) {
    const n = state.daily[d]?.answered || 0;
    const col = el("div", { class: "daycol", title: `${d}：${n}問` });
    const track = el("div", { class: "daytrack" });
    const bar = el("div", { class: "daybar" + (d === today ? " today" : "") });
    bar.style.height = `${(n / max) * 100}%`;
    track.append(bar);
    col.append(el("span", { class: "daynum" }, n ? String(n) : ""), track, el("span", { class: "daylabel" }, String(Number(d.slice(8)))));
    chart.append(col);
  }
  card.append(chart);
  card.append(el("p", { class: "muted small" }, "直近14日に解いた問題数（日付）です。日ごとの記録は、2026年12月6日から残っています。"));
  root.append(card);

  // 級ごとの進み具合
  for (const g of Object.keys(GRADES)) {
    const items = state.items[g] || [];
    const all = countFor(items);
    const c = el("div", { class: "card" });
    c.append(el("h3", {}, GRADES[g].label));
    c.append(el("p", { class: "bigpct" }, `習得率 ${pct(all.mastered, all.total)}%`));
    for (const [label, type] of [["単語", "word"], [idiomLabel(g), "idiom"], [quizLabel(g), "quiz"],
      ...(GRADES[g].exam ? [["大問2", "cloze"], ["大問3", "reading"]] : [])]) {
      const s = countFor(items.filter((i) => i.type === type));
      const row = el("div", { class: "prow" });
      row.append(el("div", { class: "prowhead" }, `${label}（全${s.total}）　習得 ${s.mastered} ／ 学習中 ${s.learning} ／ 未学習 ${s.fresh}`));
      row.append(stackBar([
        { n: s.mastered, cls: "m", label: "習得済み" },
        { n: s.learning, cls: "l", label: "学習中" },
        { n: s.fresh, cls: "f", label: "未学習" },
      ]));
      c.append(row);
    }
    const tries = all.correct + all.wrong;
    c.append(el("p", { class: "small" }, tries
      ? `正答率 ${pct(all.correct, tries)}%（${tries}回中 ${all.correct}回正解）`
      : "正答率：まだ解いた問題がありません"));

    c.append(el("p", { class: "label" }, "覚えぐあい（何問がどの段階にあるか）"));
    const labels = ["0：間違えた", "1：1日後に復習", "2：3日後に復習", "3：1週間後に復習", "4：2週間後に復習", "5：1か月後に復習", "習得済み"];
    const vals = [...all.boxes, all.mastered];
    const bmax = Math.max(1, ...vals);
    const bx = el("div", { class: "boxes" });
    labels.forEach((l, i) => {
      const r = el("div", { class: "boxrow" });
      const t = el("div", { class: "boxtrack" });
      const f = el("div", { class: "boxfill" + (i === 6 ? " m" : i === 0 ? " ng" : "") });
      f.style.width = `${(vals[i] / bmax) * 100}%`;
      t.append(f);
      r.append(el("span", {}, l), t, el("span", { class: "boxnum" }, String(vals[i])));
      bx.append(r);
    });
    c.append(bx);
    root.append(c);
  }
  show("progress");
}

// ---------- イベント ----------
$("signInBtn").addEventListener("click", async () => {
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (e) {
    console.error(e);
    alert("ログインできませんでした。もう一度お試しください。");
  }
});
$("signOutBtn").addEventListener("click", () => signOut(auth));
$("gradeTabs").addEventListener("click", async (e) => {
  const g = e.target.dataset?.grade;
  if (!g) return;
  state.grade = g; savePref("grade", g);
  await loadGrade(g);
  renderHome();
});
$("modeSeg").addEventListener("click", (e) => {
  const m = e.target.dataset?.mode;
  if (!m) return;
  state.mode = m; savePref("mode", m);
  renderHome();
});
$("startBtn").addEventListener("click", () => {
  state.session = buildSession(false);
  if (state.session.queue.length) renderQuestion();
});
$("aheadBtn").addEventListener("click", () => {
  state.session = buildSession(true);
  if (state.session.queue.length) renderQuestion();
});
$("nextBtn").addEventListener("click", next);
$("quitBtn").addEventListener("click", () => { stopSpeak(); state.session = null; renderHome(); });
$("homeBtn").addEventListener("click", renderHome);
$("weakBtn").addEventListener("click", renderWeak);
$("weakBackBtn").addEventListener("click", renderHome);
$("progressBtn").addEventListener("click", renderProgress);
$("progressBackBtn").addEventListener("click", renderHome);
$("speakBtn").addEventListener("click", () => {
  const w = state.session?.current?.q.speak;
  if (!w) return;
  speak(w, GRADES[state.grade].lang || "en-US");
});
document.addEventListener("keydown", (e) => {
  if ($("view-quiz").hidden) return;
  if (!$("nextBtn").hidden && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); next(); return; }
  const n = Number(e.key);
  if (n >= 1 && n <= 4) {
    const b = $("choices").children[n - 1];
    if (b && !b.disabled) b.click();
  }
});

onAuthStateChanged(auth, async (user) => {
  state.user = user;
  if (!user) {
    $("userBox").hidden = true;
    show("login");
    return;
  }
  $("userName").textContent = user.displayName || user.email || "";
  $("userBox").hidden = false;
  show("loading");
  try {
    await Promise.all([...Object.keys(GRADES).map(loadGrade), loadProgress(), loadDaily()]);
    renderHome();
  } catch (e) {
    console.error(e);
    $("view-loading").querySelector("p").textContent = "読み込みに失敗しました。ページを再読み込みしてください。";
  }
});
