// 英検トレーニング（準2級プラス・2級）
// - Googleログイン（Firebase Authentication）
// - 学習記録は Firestore の users/{uid}/progress/{問題ID} に保存
// - ライトナー方式：間違えたら箱0（翌日もう一度）、正解で 1→3→7→14→30日と間隔をあける。箱5で正解したら習得済み
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, getDocs, doc, setDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);

const GRADES = {
  pre2plus: { label: "準2級プラス", file: "data/pre2plus.json" },
  grade2: { label: "2級", file: "data/grade2.json" },
};
const INTERVALS = [0, 1, 3, 7, 14, 30]; // 箱ごとの間隔（日）
const MAX_BOX = 5;
const SESSION_SIZE = 20;
const NEW_PER_SESSION = 10;

const state = {
  user: null,
  grade: loadPref("grade", "pre2plus"),
  mode: loadPref("mode", "mix"),
  items: {},      // grade -> [item]
  progress: {},   // id -> {box, nextDue, wrongCount, correctCount, mastered}
  session: null,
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
  const res = await fetch(GRADES[grade].file, { cache: "no-cache" });
  const data = await res.json();
  const items = [];
  for (const [word, meaning] of data.words) {
    items.push({ id: `${grade}_w_${word.replace(/\s+/g, "_")}`, type: "word", word, meaning });
  }
  for (const q of data.quizzes) items.push({ ...q, type: "quiz" });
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

// ---------- 集計 ----------
function poolFor(grade, mode) {
  const items = state.items[grade] || [];
  if (mode === "mix") return items;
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
  for (const b of $("gradeTabs").children) b.classList.toggle("active", b.dataset.grade === state.grade);
  for (const b of $("modeSeg").children) b.classList.toggle("active", b.dataset.mode === state.mode);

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

  const newCount = Math.min(s.fresh, NEW_PER_SESSION, Math.max(0, SESSION_SIZE - s.due));
  const total = Math.min(s.due, SESSION_SIZE) + newCount;
  if (total > 0) {
    $("todayInfo").textContent = `今回の出題：復習 ${Math.min(s.due, SESSION_SIZE)}問 ＋ 新しい問題 ${newCount}問`;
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
function buildSession(ahead = false) {
  const today = dateStr();
  const pool = poolFor(state.grade, state.mode);
  let queue;
  if (ahead) {
    queue = pool
      .filter((i) => state.progress[i.id] && !state.progress[i.id].mastered)
      .sort((a, b) => state.progress[a.id].nextDue.localeCompare(state.progress[b.id].nextDue))
      .slice(0, SESSION_SIZE);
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
  if (item.type === "quiz") {
    const order = shuffle(item.choices.map((c, i) => i));
    return {
      kind: "問題（空所に入る語句）",
      text: item.question,
      isWord: false,
      choices: order.map((i) => item.choices[i]),
      answer: order.indexOf(item.answer),
      explanation: item.explanation,
      speak: null,
    };
  }
  // 単語：英→日 か 日→英 をランダムに
  const others = shuffle((state.items[state.grade] || []).filter(
    (o) => o.type === "word" && o.id !== item.id && !overlaps(o.meaning, item.meaning)
  )).slice(0, 3);
  const enToJa = Math.random() < 0.6;
  const opts = shuffle([item, ...others]);
  return {
    kind: enToJa ? "単語：意味を選ぶ" : "単語：英語を選ぶ",
    text: enToJa ? item.word : item.meaning,
    isWord: enToJa,
    choices: opts.map((o) => (enToJa ? o.meaning : o.word)),
    answer: opts.indexOf(item),
    explanation: `${item.word}：${item.meaning}`,
    speak: item.word,
  };
}

function renderQuestion() {
  const s = state.session;
  const item = s.queue[s.index];
  const q = makeQuestion(item);
  s.current = { item, q };

  const done = Math.min(s.index, s.queue.length);
  $("progressBar").style.width = `${(done / s.queue.length) * 100}%`;
  $("progressText").textContent = `${s.index + 1} / ${s.queue.length}`;
  $("qKind").textContent = q.kind;
  $("qText").textContent = q.text;
  $("qText").className = "question" + (q.isWord ? " word" : "");
  $("speakBtn").hidden = !(q.speak && "speechSynthesis" in window);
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
  if (it.type === "word") return `${it.word}：${it.meaning}`;
  return `${it.question.replace("(   )", `( ${it.choices[it.answer]} )`)}`;
}

// ---------- 苦手リスト ----------
function renderWeak() {
  $("weakTitle").textContent = `苦手な問題（${GRADES[state.grade].label}）`;
  const list = $("weakList");
  list.replaceChildren();
  const items = poolFor(state.grade, "mix")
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
$("quitBtn").addEventListener("click", () => { state.session = null; renderHome(); });
$("homeBtn").addEventListener("click", renderHome);
$("weakBtn").addEventListener("click", renderWeak);
$("weakBackBtn").addEventListener("click", renderHome);
$("speakBtn").addEventListener("click", () => {
  const w = state.session?.current?.q.speak;
  if (!w) return;
  const u = new SpeechSynthesisUtterance(w);
  u.lang = "en-US";
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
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
    await Promise.all([loadGrade("pre2plus"), loadGrade("grade2"), loadProgress()]);
    renderHome();
  } catch (e) {
    console.error(e);
    $("view-loading").querySelector("p").textContent = "読み込みに失敗しました。ページを再読み込みしてください。";
  }
});
