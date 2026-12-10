import { useEffect, useMemo, useState } from 'react';
import { QUESTIONS, lessonById, questionById, shuffledOptions } from '../content';
import { useApp } from '../state';
import type { Question } from '../types';

/** 問題の技能区分の表示名（内部識別子をそのまま利用者へ見せない）。 */
const SKILL_LABELS: Record<string, string> = { understand: '理解', calculate: '計算', compare: '比較', 'find-error': '誤り発見', apply: '応用' };
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

export type QuizMode = { kind: 'lesson'; lessonId: string } | { kind: 'domain'; domainId: string } | { kind: 'review' } | { kind: 'random' } | { kind: 'weak' } | { kind: 'saved' } | { kind: 'single'; questionId: string };

export function selectQuestions(mode: QuizMode, state: { schedule: { questionId: string; dueAt: number }[]; attempts: { questionId: string; correct: boolean; answeredAt: number }[]; questionBookmarks?: { questionId: string; createdAt: number }[] } | null): Question[] {
  const now = Date.now();
  switch (mode.kind) {
    case 'lesson': return QUESTIONS.filter(q => q.lessonId === mode.lessonId);
    case 'domain': return QUESTIONS.filter(q => q.lessonId.startsWith(`${mode.domainId}-`));
    case 'saved': {
      const saved = [...(state?.questionBookmarks ?? [])].sort((a, b) => a.createdAt - b.createdAt);
      return saved.map(b => questionById.get(b.questionId)).filter((q): q is Question => !!q);
    }
    case 'single': { const q = questionById.get(mode.questionId); return q ? [q] : []; }
    case 'review': {
      // 対象は「期限到来の問題」と「直近の回答が誤答でまだ立て直せていない問題」。
      // 一度でも間違えた問題を永久に対象にすると、立て直し済みの問題が期限管理と矛盾して残り続ける（監査指摘）。
      // 並びは期限の古い順（スケジュールがない誤答問題は末尾）。
      const dueAt = new Map((state?.schedule ?? []).map(s => [s.questionId, s.dueAt]));
      const latest = new Map<string, boolean>();
      for (const a of [...(state?.attempts ?? [])].sort((x, y) => x.answeredAt - y.answeredAt)) latest.set(a.questionId, a.correct);
      const picked = QUESTIONS.filter(q => (dueAt.get(q.id) ?? Infinity) <= now || latest.get(q.id) === false);
      picked.sort((a, b) => (dueAt.get(a.id) ?? Infinity) - (dueAt.get(b.id) ?? Infinity));
      return picked;
    }
    case 'weak': {
      const wrong = new Map<string, number>();
      for (const a of state?.attempts ?? []) if (!a.correct) wrong.set(a.questionId, (wrong.get(a.questionId) ?? 0) + 1);
      return [...wrong.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => questionById.get(id)).filter((q): q is Question => !!q);
    }
    case 'random': return shuffledOptions(QUESTIONS, `random-${now}`).slice(0, 10);
  }
}

export type SavedStatus = 'unanswered' | 'wrong' | 'due';
export type SavedFilter = { domainIds: string[]; statuses: SavedStatus[] };

/** 保存した問題への絞り込み（指令書5.2: 分野・回答状態・復習期限と合理的に組み合わせる）。
 *  状態の定義は review モードと揃える: 誤答 = 直近の回答が誤答、期限 = スケジュールの dueAt が到来。
 *  分野・状態とも複数選択（和集合）で、空の選択は「すべて」を意味する（追加要件N8）。 */
export function filterSavedQuestions(base: Question[], state: { schedule: { questionId: string; dueAt: number }[]; attempts: { questionId: string; correct: boolean; answeredAt: number }[] } | null, f: SavedFilter): Question[] {
  const now = Date.now();
  const latest = new Map<string, boolean>();
  for (const a of [...(state?.attempts ?? [])].sort((x, y) => x.answeredAt - y.answeredAt)) latest.set(a.questionId, a.correct);
  const dueAt = new Map((state?.schedule ?? []).map(s => [s.questionId, s.dueAt]));
  const statusHit = (q: Question, s: SavedStatus): boolean =>
    s === 'unanswered' ? !latest.has(q.id) : s === 'wrong' ? latest.get(q.id) === false : (dueAt.get(q.id) ?? Infinity) <= now;
  return base.filter(q => {
    if (f.domainIds.length > 0 && !f.domainIds.includes(lessonById.get(q.lessonId)?.domainId ?? '')) return false;
    if (f.statuses.length > 0 && !f.statuses.some(s => statusHit(q, s))) return false;
    return true;
  });
}

export type QuizOrder = 'shuffle' | 'easy' | 'hard' | 'asis';

/** 出題順の適用（追加要件N3）。易しい順・難しい順では同レベル内をシャッフルする。
 *  集合は変えず順序だけを変える。'asis' はモード本来の順序（教材順・復習の期限順など）。 */
export function applyQuizOrder(list: Question[], order: QuizOrder, seed: string): Question[] {
  if (order === 'asis' || list.length < 2) return [...list];
  if (order === 'shuffle') return shuffledOptions(list, seed);
  const groups = new Map<number, Question[]>();
  for (const q of list) { const g = groups.get(q.difficulty) ?? []; g.push(q); groups.set(q.difficulty, g); }
  const levels = [...groups.keys()].sort((a, b) => (order === 'easy' ? a - b : b - a));
  return levels.flatMap(lv => shuffledOptions(groups.get(lv)!, `${seed}-lv${lv}`));
}

/** 選択肢の表示順のシード。再挑戦のたびに順序が変わるよう、その問題の過去の回答数を含める（監査 P3-5: 位置の記憶で正答できた）。 */
export function optionSeed(questionId: string, priorAttempts: number): string { return priorAttempts === 0 ? questionId : `${questionId}#${priorAttempts}`; }

/** セッション内1問の結果（結果画面の絞り込み・見直しと、中断したセッションの復元に使う）。 */
export interface SessionResult { correct: boolean; selectedIds: string[]; }

/** 中断した演習セッションの保存形式（端末内 localStorage。学習記録そのものは IndexedDB 側で、
 *  ここに保存するのは再開に必要な進行状況のみ。単一問題モードは対象外）。 */
export interface QuizSessionSnapshot {
  v: 1;
  questionIds: string[];
  idx: number;
  results: Record<string, SessionResult>;
  savedAt: number;
}

const QUIZ_SESSION_PREFIX = 'flm-quiz-session:';
export function quizModeKey(mode: QuizMode): string { return JSON.stringify(mode); }

export function loadQuizSession(mode: QuizMode): QuizSessionSnapshot | null {
  try {
    const raw = localStorage.getItem(QUIZ_SESSION_PREFIX + quizModeKey(mode));
    if (!raw) return null;
    const s = JSON.parse(raw) as QuizSessionSnapshot;
    if (s.v !== 1 || !Array.isArray(s.questionIds) || s.questionIds.length === 0 || typeof s.idx !== 'number' || !s.results) return null;
    return s;
  } catch { return null; }
}
export function saveQuizSession(mode: QuizMode, snap: QuizSessionSnapshot): void {
  try { localStorage.setItem(QUIZ_SESSION_PREFIX + quizModeKey(mode), JSON.stringify(snap)); } catch { /* 保存できない環境では再開はできない */ }
}
export function clearQuizSession(mode: QuizMode): void {
  try { localStorage.removeItem(QUIZ_SESSION_PREFIX + quizModeKey(mode)); } catch { /* noop */ }
}

type ResultFilter = 'all' | 'correct' | 'wrong' | 'unanswered' | 'bookmarked';
const RESULT_FILTERS: { key: ResultFilter; label: string }[] = [
  { key: 'all', label: 'すべて' }, { key: 'correct', label: '正解' }, { key: 'wrong', label: '不正解' },
  { key: 'unanswered', label: '未回答' }, { key: 'bookmarked', label: 'ブックマーク' },
];

export function QuizPage({ mode, go }: { mode: QuizMode; go: (path: string) => void }) {
  const { state, recordAttempt, toggleQuestionBookmark } = useApp();
  // 出題セットは学習データの読込完了後に一度だけ確定させる。
  // 回答のたびに state が更新されても、進行中のセッションの出題は変えない。
  const [questions, setQuestions] = useState<Question[] | null>(null);
  const [prior, setPrior] = useState<Map<string, number>>(new Map());
  // 開始前画面（監査ラウンド3）: 並び順と難易度を選んでから開始する。単一問題モードは直接開始。
  // 並び順の既定はシャッフル（開始時にシードを引き直す）。復習モードだけは期限の古い順が
  // 間隔反復の設計そのものなので既定を「そのまま」にする（並び順チップで変更できる）。
  const [started, setStarted] = useState(mode.kind === 'single');
  const [orderMode, setOrderMode] = useState<QuizOrder>(mode.kind === 'review' ? 'asis' : 'shuffle');
  // 難易度の絞り込み（追加要件N3/N8: 複数選択・和集合、空の選択は全レベル）。
  const [diffSel, setDiffSel] = useState<number[]>([]);
  // 保存した問題モードの絞り込み（開始前に選ぶ。開始＝セッション確定で、途中では変えない）
  const [savedDomainSel, setSavedDomainSel] = useState<string[]>([]);
  const [savedStatusSel, setSavedStatusSel] = useState<SavedStatus[]>([]);
  // 中断したセッション（このモード分）。開始前画面で再開・破棄を選べる。
  const [suspended, setSuspended] = useState<QuizSessionSnapshot | null>(() => (mode.kind === 'single' ? null : loadQuizSession(mode)));
  const [results, setResults] = useState<Record<string, SessionResult>>({});
  const [finished, setFinished] = useState(false);
  const [resultFilter, setResultFilter] = useState<ResultFilter>('all');
  const [reviewId, setReviewId] = useState<string | null>(null);
  useEffect(() => {
    if (state && questions === null && started) {
      const picked = selectQuestions(mode, state).filter(q => diffSel.length === 0 || diffSel.includes(q.difficulty));
      setQuestions(applyQuizOrder(picked, orderMode, `order-${mode.kind}-${Date.now()}`));
      const m = new Map<string, number>(); for (const a of state.attempts) m.set(a.questionId, (m.get(a.questionId) ?? 0) + 1); setPrior(m);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, questions, started]);
  const [idx, setIdx] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [answered, setAnswered] = useState<null | boolean>(null);
  const q = questions?.[idx];
  const options = useMemo(() => (q ? shuffledOptions(q.options, optionSeed(q.id, prior.get(q.id) ?? 0)) : []), [q?.id, prior]); // eslint-disable-line
  const showResult = started && questions !== null && questions.length > 0 && (finished || idx >= questions.length);
  // 進行中セッションは自動で保存し、画面遷移や再読込をまたいで再開できるようにする。
  // 結果画面に到達したらセッションは完了として保存を消す。
  useEffect(() => {
    if (mode.kind === 'single' || !started || questions === null) return;
    if (showResult) { clearQuizSession(mode); return; }
    saveQuizSession(mode, { v: 1, questionIds: questions.map(x => x.id), idx, results, savedAt: Date.now() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, questions, idx, results, showResult]);
  if (!state) return <main><h2>問題演習</h2><p>読み込み中…</p></main>;
  if (!started) {
    const savedBase = mode.kind === 'saved' ? selectQuestions(mode, state) : null;
    const savedFiltered = savedBase ? filterSavedQuestions(savedBase, state, { domainIds: savedDomainSel, statuses: savedStatusSel }) : null;
    const baseList = savedFiltered ?? selectQuestions(mode, state);
    const effDiff = diffSel.length > 0 ? diffSel : [1, 2, 3];
    const visibleList = baseList.filter(q => effDiff.includes(q.difficulty));
    const count = visibleList.length;
    const title = mode.kind === 'lesson' ? '教材の演習' : mode.kind === 'domain' ? `分野 ${mode.domainId} の演習` : mode.kind === 'review' ? '復習' : mode.kind === 'weak' ? '弱点復習' : mode.kind === 'saved' ? '保存した問題' : 'ランダム演習';
    const begin = () => {
      if (savedFiltered) {
        setQuestions(applyQuizOrder(visibleList, orderMode, `order-saved-${Date.now()}`));
        const m = new Map<string, number>(); for (const a of state.attempts) m.set(a.questionId, (m.get(a.questionId) ?? 0) + 1); setPrior(m);
      }
      setResults({}); setFinished(false); setResultFilter('all'); setReviewId(null);
      setStarted(true);
    };
    const resume = () => {
      if (!suspended) return;
      const qs = suspended.questionIds.map(id => questionById.get(id)).filter((x): x is Question => !!x);
      if (qs.length === 0) { clearQuizSession(mode); setSuspended(null); return; }
      const m = new Map<string, number>(); for (const a of state.attempts) m.set(a.questionId, (m.get(a.questionId) ?? 0) + 1); setPrior(m);
      const at = Math.min(suspended.idx, qs.length - 1);
      const cur = qs[at]; const curRes = cur ? suspended.results[cur.id] : undefined;
      setQuestions(qs); setResults(suspended.results); setIdx(at);
      setSelected(curRes ? curRes.selectedIds : []); setAnswered(curRes ? curRes.correct : null);
      setFinished(false); setResultFilter('all'); setReviewId(null);
      setSuspended(null); setStarted(true);
    };
    const savedDomains = savedBase ? [...new Set(savedBase.map(q => lessonById.get(q.lessonId)?.domainId).filter((d): d is NonNullable<typeof d> => !!d))] : [];
    const toggleIn = <T,>(arr: T[], v: T, set: (a: T[]) => void) => set(arr.includes(v) ? arr.filter(x => x !== v) : [...arr, v]);
    const savedDomainFiltered = savedBase ? filterSavedQuestions(savedBase, state, { domainIds: savedDomainSel, statuses: [] }) : [];
    const statusCount = (s: SavedStatus) => filterSavedQuestions(savedDomainFiltered, state, { domainIds: [], statuses: [s] }).length;
    const emptyMessage = mode.kind === 'saved'
      ? '保存した問題がまだありません。演習中に問題の ☆ を押すと保存でき、ここでまとめて解けます。'
      : mode.kind === 'review' || mode.kind === 'weak'
        ? '対象の問題がありません。教材の問題を解くと、間違えた問題と復習期限の問題がここに出ます。'
        : '対象の問題がありません。';
    return (
      <main className="quiz">
        <h2>{title}</h2>
        {suspended && (
          <section className="panel" aria-label="中断したセッション">
            <p>中断したセッションがあります（{suspended.questionIds.length}問中 {Object.keys(suspended.results).length}問回答済み）。続きから再開できます。</p>
            <div className="cta-row">
              <button className="primary" onClick={resume}>再開する</button>
              <button onClick={() => { clearQuizSession(mode); setSuspended(null); }}>破棄する</button>
            </div>
          </section>
        )}
        {baseList.length === 0 && savedBase !== null && savedBase.length === 0
          ? <p>{emptyMessage}</p>
          : baseList.length === 0 && savedBase === null
            ? <p>{emptyMessage}</p>
            : <>
              {mode.kind === 'saved' && savedBase && savedBase.length > 0 && (
                <>
                  <div className="chip-row" role="group" aria-label="分野の絞り込み（複数選択可）">
                    <span className="meta">分野</span>
                    <button className="chip" aria-pressed={savedDomainSel.length === 0} onClick={() => setSavedDomainSel([])}>全分野</button>
                    {savedDomains.map(d => (
                      <button key={d} className="chip" aria-pressed={savedDomainSel.includes(d)} onClick={() => toggleIn(savedDomainSel, d, setSavedDomainSel)}>{d}分野（{savedBase.filter(q => lessonById.get(q.lessonId)?.domainId === d).length}）</button>
                    ))}
                  </div>
                  <div className="chip-row" role="group" aria-label="状態の絞り込み（複数選択可）">
                    <span className="meta">状態</span>
                    <button className="chip" aria-pressed={savedStatusSel.length === 0} onClick={() => setSavedStatusSel([])}>すべて</button>
                    {([['unanswered', '未回答'], ['wrong', '直近が誤答'], ['due', '復習期限が到来']] as [SavedStatus, string][]).map(([s, label]) => (
                      <button key={s} className="chip" aria-pressed={savedStatusSel.includes(s)} onClick={() => toggleIn(savedStatusSel, s, setSavedStatusSel)}>{label}（{statusCount(s)}）</button>
                    ))}
                  </div>
                </>
              )}
              <div className="chip-row" role="group" aria-label="難易度の絞り込み（複数選択可）">
                <span className="meta">難易度</span>
                {[1, 2, 3].map(lv => (
                  <button key={lv} className="chip" aria-pressed={effDiff.includes(lv)} onClick={() => setDiffSel(effDiff.includes(lv) ? effDiff.filter(x => x !== lv) : [...effDiff, lv])}>Lv{lv}（{baseList.filter(q => q.difficulty === lv).length}）</button>
                ))}
              </div>
              <div className="chip-row" role="group" aria-label="並び順">
                <span className="meta">並び順</span>
                {([['shuffle', 'シャッフル'], ['easy', '易しい順'], ['hard', '難しい順'], ['asis', 'そのまま']] as [QuizOrder, string][]).map(([o, label]) => (
                  <button key={o} className="chip" aria-pressed={orderMode === o} onClick={() => setOrderMode(o)}>{label}</button>
                ))}
              </div>
              {mode.kind === 'review' && orderMode === 'shuffle' && <p className="meta">シャッフルを選んだため、復習の基本である期限の古い順ではなくランダムな順序で出題します。</p>}
              {mode.kind === 'review' && orderMode === 'asis' && <p className="meta">復習は期限の古い順が基本です。並び順を変えると期限順を崩して出題します。</p>}
              {mode.kind === 'review' && (orderMode === 'easy' || orderMode === 'hard') && <p className="meta">難易度順のため、復習の基本である期限の古い順ではありません。</p>}
              <p>対象 {count}問</p>
              {count === 0
                ? <p>絞り込みに一致する問題がありません。条件を変えてください。</p>
                : <button className="primary" onClick={begin}>開始する</button>}
            </>}
        <p><button onClick={() => go('')}>教材一覧へ</button></p>
      </main>
    );
  }
  if (questions === null) return <main><h2>問題演習</h2><p>読み込み中…</p></main>;
  if (questions.length === 0) return <main><h2>問題演習</h2><p>対象の問題がありません。</p><button onClick={() => go('')}>教材一覧へ</button></main>;
  if (showResult) {
    const score = questions.filter(x => results[x.id]?.correct).length;
    const bookmarkedIds = new Set(state.questionBookmarks.map(b => b.questionId));
    const statusOf = (x: Question): 'correct' | 'wrong' | 'unanswered' => { const r = results[x.id]; return !r ? 'unanswered' : r.correct ? 'correct' : 'wrong'; };
    const counts: Record<ResultFilter, number> = {
      all: questions.length,
      correct: questions.filter(x => statusOf(x) === 'correct').length,
      wrong: questions.filter(x => statusOf(x) === 'wrong').length,
      unanswered: questions.filter(x => statusOf(x) === 'unanswered').length,
      bookmarked: questions.filter(x => bookmarkedIds.has(x.id)).length,
    };
    const filtered = questions.filter(x => resultFilter === 'all' ? true : resultFilter === 'bookmarked' ? bookmarkedIds.has(x.id) : statusOf(x) === resultFilter);
    const STATUS_LABEL = { correct: '正解', wrong: '不正解', unanswered: '未回答' } as const;
    const reviewQ = reviewId ? questions.find(x => x.id === reviewId) ?? null : null;
    if (reviewQ) {
      const r = results[reviewQ.id];
      const rOptions = shuffledOptions(reviewQ.options, optionSeed(reviewQ.id, prior.get(reviewQ.id) ?? 0));
      const rLetter = new Map(rOptions.map((o, i) => [o.id, LETTERS[i] ?? '?']));
      const pos = filtered.findIndex(x => x.id === reviewQ.id);
      const step = (d: number) => { const n = filtered[pos + d]; if (n) setReviewId(n.id); };
      return (
        <main className="quiz">
          <h2>見直し: {reviewQ.id}</h2>
          <p className="meta"><span className={`tag tag-${statusOf(reviewQ)}`}>{STATUS_LABEL[statusOf(reviewQ)]}</span>{bookmarkedIds.has(reviewQ.id) ? ' ★ ブックマーク' : ''} ／ {reviewQ.lessonId} {lessonById.get(reviewQ.lessonId)?.title ?? ''}</p>
          <h3 className="question-prompt">{reviewQ.prompt}</h3>
          <div className="options">
            {rOptions.map(o => {
              const isCorrect = reviewQ.correctIds.includes(o.id);
              const isMine = r?.selectedIds.includes(o.id) ?? false;
              return (
                <div key={o.id} className={`option static${isCorrect ? ' correct' : ''}${isMine && !isCorrect ? ' wrong' : ''}`}>
                  <span>{o.text}{isCorrect ? '（正解）' : ''}{isMine ? '（あなたの回答）' : ''}</span>
                </div>
              );
            })}
          </div>
          <section className="explanation" aria-live="polite">
            <p><strong className={r?.correct ? 'result-ok' : 'result-ng'}>{r ? (r.correct ? '正解' : '不正解') : '未回答'}</strong>（正答 {reviewQ.correctIds.map(id => rLetter.get(id)).sort().join('・')}） {reviewQ.explanation}</p>
            <ul className="wrong-list">
              {rOptions.filter(o => !reviewQ.correctIds.includes(o.id)).map(o => (
                <li key={o.id}><b>{rLetter.get(o.id)}</b> {reviewQ.wrongExplanations[o.id] ?? '解説を参照してください'}</li>
              ))}
            </ul>
            {reviewQ.assumptions && <p className="meta">前提条件: {reviewQ.assumptions}</p>}
            <p className="meta">出典: {reviewQ.sources.map(s => s.title).join('、')}</p>
          </section>
          <div className="quiz-actions">
            <button className="primary" onClick={() => setReviewId(null)}>結果に戻る</button>
            <button onClick={() => step(-1)} disabled={pos <= 0}>前の問題</button>
            <button onClick={() => step(1)} disabled={pos < 0 || pos >= filtered.length - 1}>次の問題</button>
            <button onClick={() => go(`lesson/${reviewQ.lessonId}`)}>教材で確認</button>
          </div>
        </main>
      );
    }
    return (
      <main>
        <section className="hero score-hero" aria-label="演習結果">
          <h2>演習完了</h2>
          <p><span className="score-big">{score}</span> <span className="meta">/ {questions.length}問正解（正答率 {Math.round((score / questions.length) * 100)}%）・未回答 {counts.unanswered}問</span></p>
          <div className="cta-row">
            {counts.wrong + counts.unanswered > 0 && <button className="primary" onClick={() => go('quiz/review')}>間違えた問題を復習する</button>}
            <button className={counts.wrong + counts.unanswered > 0 ? '' : 'primary'} onClick={() => go('analytics')}>学習分析を見る</button>
            <button onClick={() => go('')}>教材一覧へ</button>
          </div>
          <p className="meta">{counts.unanswered === 0 && counts.wrong === 0 ? '全問正解です。' : '間違えた問題は復習リストに入りました。'}</p>
        </section>
        <section aria-label="セッションの問題一覧">
          <div className="chip-row" role="group" aria-label="結果の絞り込み">
            {RESULT_FILTERS.map(f => (
              <button key={f.key} className="chip" aria-pressed={resultFilter === f.key} onClick={() => setResultFilter(f.key)}>{f.label}（{counts[f.key]}）</button>
            ))}
          </div>
          {filtered.length === 0
            ? <p>該当する問題がありません。</p>
            : <ul className="result-list">
                {filtered.map(x => (
                  <li key={x.id} className="result-row">
                    <span className={`tag tag-${statusOf(x)}`}>{STATUS_LABEL[statusOf(x)]}</span>
                    {bookmarkedIds.has(x.id) && <span className="tag tag-bookmark">★</span>}
                    <span className="result-prompt">{x.id}: {x.prompt}</span>
                    <button onClick={() => setReviewId(x.id)}>見直す</button>
                  </li>
                ))}
              </ul>}
        </section>
      </main>
    );
  }
  if (!q) return (
    <main>
      <section className="hero score-hero" aria-label="演習結果">
        <h2>演習完了</h2>
        <p>結果を表示できませんでした。</p>
        <div className="cta-row"><button className="primary" onClick={() => go('')}>教材一覧へ</button></div>
      </section>
    </main>
  );
  const lesson = lessonById.get(q.lessonId);
  const modeTitle = mode.kind === 'lesson' ? '教材の演習' : mode.kind === 'domain' ? `分野 ${mode.domainId}` : mode.kind === 'review' ? '復習' : mode.kind === 'weak' ? '弱点復習' : mode.kind === 'saved' ? '保存した問題' : mode.kind === 'single' ? '検索した問題' : 'ランダム';
  const qBookmarked = state.questionBookmarks.some(b => b.questionId === q.id);
  // 再シャッフルは「未出題の残り」だけを並べ替える。現在の問題と回答済みの履歴は動かさない（集合も不変）。
  const reshuffleRemaining = () => {
    setQuestions(prev => {
      if (!prev || idx + 1 >= prev.length) return prev;
      return [...prev.slice(0, idx + 1), ...shuffledOptions(prev.slice(idx + 1), `reshuffle-${Date.now()}`)];
    });
  };
  // 即時判定（Google Cloud版の要件に合わせ、演習では「回答する」ボタンを廃止）。
  // 単一選択は選んだ瞬間、複数選択は正解と同じ数だけ選んだ瞬間に判定する。
  const judge = async (sel: string[]) => {
    const correct = sel.length === q.correctIds.length && sel.every(id => q.correctIds.includes(id));
    setAnswered(correct);
    setResults(prev => ({ ...prev, [q.id]: { correct, selectedIds: sel } }));
    await recordAttempt({ questionId: q.id, selectedIds: sel, correct, answeredAt: Date.now() });
  };
  const toggle = (id: string) => {
    if (answered !== null) return;
    const nextSel = q.type === 'single' ? [id] : selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id];
    setSelected(nextSel);
    if (q.type === 'single' || nextSel.length === q.correctIds.length) void judge(nextSel);
  };
  const next = () => { setIdx(i => i + 1); setSelected([]); setAnswered(null); };
  // 中断: 進行状況は自動保存されているため、開始前画面に戻れば「再開する」から続けられる。
  const suspend = () => {
    saveQuizSession(mode, { v: 1, questionIds: questions.map(x => x.id), idx, results, savedAt: Date.now() });
    setSuspended(loadQuizSession(mode));
    setQuestions(null); setIdx(0); setSelected([]); setAnswered(null); setResults({}); setStarted(false);
  };
  const letterOf = new Map(options.map((o, i) => [o.id, LETTERS[i] ?? '?']));
  return (
    <main className="quiz">
      <div className="quiz-head">
        <div className="progress quiz-progress" role="progressbar" aria-label="演習の進み具合" aria-valuemin={1} aria-valuemax={questions.length} aria-valuenow={idx + 1}>
          <div className="progress-fill" style={{ width: `${((idx + 1) / questions.length) * 100}%` }} />
        </div>
        <p className="meta">{modeTitle} {idx + 1}/{questions.length}・正解 {questions.filter(x => results[x.id]?.correct).length} ／ <button className="linklike" onClick={() => go(`lesson/${q.lessonId}`)}>{q.lessonId} {lesson?.title ?? ''}</button> ／ <span className="tag">Lv{q.difficulty}</span> {SKILL_LABELS[q.skill] ?? q.skill}
          {' '}<button className="chip" onClick={() => void toggleQuestionBookmark(q.id)} aria-pressed={qBookmarked} aria-label={qBookmarked ? 'この問題の保存を外す' : 'この問題を保存する'}>{qBookmarked ? '★ 保存済み' : '☆ 保存'}</button>
          {mode.kind !== 'single' && idx + 1 < questions.length && <button className="chip" onClick={reshuffleRemaining}>残りを再シャッフル</button>}
        </p>
      </div>
      <h2 className="question-prompt">{q.prompt}</h2>
      {q.type === 'multi' && <p className="multi-note">当てはまるものをすべて選ぶ（{q.correctIds.length}個選ぶとその場で判定します）</p>}
      {q.type === 'single' && answered === null && <p className="multi-note">選択肢を選ぶとその場で判定します</p>}
      <div className="options">
        {options.map(o => {
          const isSel = selected.includes(o.id);
          const isCorrect = answered !== null && q.correctIds.includes(o.id);
          const isWrongSel = answered !== null && isSel && !isCorrect;
          return (
            <button key={o.id} className={`option${isSel ? ' selected' : ''}${isCorrect ? ' correct' : ''}${isWrongSel ? ' wrong' : ''}`}
              aria-pressed={isSel} onClick={() => toggle(o.id)}><span>{o.text}{isCorrect ? ' ✓' : ''}{isWrongSel ? ' ✗' : ''}</span></button>
          );
        })}
      </div>
      {answered !== null && (
        <section className="explanation" aria-live="polite">
          <p><strong className={answered ? 'result-ok' : 'result-ng'}>{answered ? '正解' : '不正解'}</strong>（正答 {q.correctIds.map(id => letterOf.get(id)).sort().join('・')}） {q.explanation}</p>
          <ul className="wrong-list">
            {options.filter(o => !q.correctIds.includes(o.id)).map(o => (
              <li key={o.id}><b>{letterOf.get(o.id)}</b> {q.wrongExplanations[o.id] ?? '解説を参照してください'}</li>
            ))}
          </ul>
          {q.assumptions && <p className="meta">前提条件: {q.assumptions}</p>}
          <p className="meta">出典: {q.sources.map(s => s.title).join('、')}</p>
        </section>
      )}
      <div className="quiz-actions">
        {answered !== null && (
          <>
            <button className="primary" onClick={next}>{idx + 1 < questions.length ? '次の問題へ' : '結果を見る'}</button>
            <button onClick={() => go(`lesson/${q.lessonId}`)}>教材で確認</button>
            <button onClick={() => go(`cards/lesson/${q.lessonId}`)}>単語帳で用語を確認</button>
          </>
        )}
        {mode.kind !== 'single' && <button onClick={suspend}>中断する</button>}
        <button onClick={() => setFinished(true)}>終了する</button>
      </div>
    </main>
  );
}
