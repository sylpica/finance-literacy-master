import { useEffect, useMemo, useState } from 'react';
import { FLASHCARDS, shuffled } from '../content/flashcards';
import { DOMAINS } from '../content/domains';
import { LESSONS, lessonById } from '../content/catalog';
import { useApp } from '../state';
import type { CardSelfEval, Flashcard } from '../types';

export type CardsInit = { kind: 'all' } | { kind: 'lesson'; lessonId: string } | { kind: 'domain'; domainId: string } | { kind: 'saved' } | { kind: 'weak' };

type Direction = 'front' | 'back';
const EVAL_LABELS: Record<CardSelfEval, string> = { known: '覚えた', fuzzy: 'まだ曖昧', unknown: '覚えていない' };

function readDirection(): Direction {
  try { return localStorage.getItem('flm-card-direction') === 'back' ? 'back' : 'front'; } catch { return 'front'; }
}

interface Session {
  cards: Flashcard[];
  seed: number;
}

/** 中断した単語帳セッションの保存形式（端末内 localStorage。自己評価そのものは IndexedDB の
 *  cardStates に保存済みで、ここには再開に必要な進行状況だけを置く）。 */
export interface CardsSessionSnapshot {
  v: 1;
  cardIds: string[];
  idx: number;
  evals: Record<string, CardSelfEval>;
  direction: Direction;
  savedAt: number;
}
const CARDS_SESSION_KEY = 'flm-cards-session';
const cardById = new Map(FLASHCARDS.map(c => [c.cardId, c]));
export function loadCardsSession(): CardsSessionSnapshot | null {
  try {
    const raw = localStorage.getItem(CARDS_SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as CardsSessionSnapshot;
    if (s.v !== 1 || !Array.isArray(s.cardIds) || s.cardIds.length === 0 || typeof s.idx !== 'number' || !s.evals) return null;
    return s;
  } catch { return null; }
}
export function saveCardsSession(snap: CardsSessionSnapshot): void {
  try { localStorage.setItem(CARDS_SESSION_KEY, JSON.stringify(snap)); } catch { /* 保存できない環境では再開はできない */ }
}
export function clearCardsSession(): void {
  try { localStorage.removeItem(CARDS_SESSION_KEY); } catch { /* noop */ }
}

type CardResultFilter = 'all' | CardSelfEval | 'unevaluated' | 'bookmarked';
const CARD_RESULT_FILTERS: { key: CardResultFilter; label: string }[] = [
  { key: 'all', label: 'すべて' }, { key: 'known', label: '覚えた' }, { key: 'fuzzy', label: 'まだ曖昧' },
  { key: 'unknown', label: '覚えていない' }, { key: 'unevaluated', label: '未評価' }, { key: 'bookmarked', label: 'ブックマーク' },
];

/** 単語帳（監査ラウンド3で新設、指令書4章）。
 *  表/裏の開始方向はセッション全体に適用され、開始前に毎回変更できる（設定は端末に保持）。
 *  自己評価は主観評価として cardStates に分離保存し、問題の正答率や復習スケジュールには混算しない。 */
export function FlashcardsPage({ init, go }: { init: CardsInit; go: (p: string) => void }) {
  const { state, setCardState } = useApp();
  const [direction, setDirection] = useState<Direction>(readDirection);
  const [domainId, setDomainId] = useState<string>(init.kind === 'domain' ? init.domainId : 'all');
  const [lessonId, setLessonId] = useState<string>(init.kind === 'lesson' ? init.lessonId : 'all');
  // 開始条件の状態フィルタ（追加要件N8: 自己評価3段階・未評価・保存を複数選択（和集合）、空の選択はすべて）
  type StateKey = CardSelfEval | 'unseen' | 'saved';
  const [stateSel, setStateSel] = useState<StateKey[]>(init.kind === 'weak' ? ['fuzzy', 'unknown'] : init.kind === 'saved' ? ['saved'] : []);
  const [shuffleOn, setShuffleOn] = useState(true);
  const [session, setSession] = useState<Session | null>(null);
  const [idx, setIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [finished, setFinished] = useState(false);
  const [sessionEvals, setSessionEvals] = useState<Record<string, CardSelfEval>>({});
  // 中断したセッション（設定画面で再開・破棄を選べる）と、結果画面の絞り込み。
  const [suspendedCards, setSuspendedCards] = useState<CardsSessionSnapshot | null>(() => loadCardsSession());
  const [resultFilter, setResultFilter] = useState<CardResultFilter>('all');
  // 進行中セッションは自動保存し、再読込や画面遷移をまたいで再開できるようにする。完了したら消す。
  useEffect(() => {
    if (!session) return;
    if (finished) { clearCardsSession(); return; }
    saveCardsSession({ v: 1, cardIds: session.cards.map(c => c.cardId), idx, evals: sessionEvals, direction, savedAt: Date.now() });
  }, [session, idx, sessionEvals, direction, finished]);

  const stateByCard = useMemo(() => new Map((state?.cardStates ?? []).map(c => [c.cardId, c])), [state]);

  const scopedCards = useMemo(() => FLASHCARDS.filter(c => {
    if (domainId !== 'all' && c.domainId !== domainId) return false;
    if (lessonId !== 'all' && c.lessonId !== lessonId) return false;
    return true;
  }), [domainId, lessonId]);

  const stateHit = (c: Flashcard, k: StateKey): boolean => {
    const cs = stateByCard.get(c.cardId);
    if (k === 'saved') return cs?.bookmarked ?? false;
    if (k === 'unseen') return !cs?.selfEval;
    return cs?.selfEval === k;
  };
  const stateCount = (k: StateKey) => scopedCards.filter(c => stateHit(c, k)).length;

  const candidates = useMemo(() => scopedCards.filter(c =>
    stateSel.length === 0 || stateSel.some(k => stateHit(c, k)),
  ), [scopedCards, stateSel, stateByCard]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!state) return <main><h2>単語帳</h2><p>読み込み中…</p></main>;

  const start = () => {
    const seed = Date.now();
    const cards = shuffleOn ? shuffled(candidates, `cards-${seed}`) : [...candidates];
    setSession({ cards, seed });
    setIdx(0); setFlipped(false); setFinished(false); setSessionEvals({}); setResultFilter('all');
  };
  const endSession = () => { setSession(null); setFinished(false); };
  // 中断: 進行状況は自動保存されているため、設定画面に戻れば「再開する」から続けられる。
  const suspendSession = () => {
    if (session) saveCardsSession({ v: 1, cardIds: session.cards.map(c => c.cardId), idx, evals: sessionEvals, direction, savedAt: Date.now() });
    setSuspendedCards(loadCardsSession());
    setSession(null); setFinished(false); setFlipped(false);
  };
  const resumeSession = () => {
    if (!suspendedCards) return;
    const cards = suspendedCards.cardIds.map(id => cardById.get(id)).filter((c): c is Flashcard => !!c);
    if (cards.length === 0) { clearCardsSession(); setSuspendedCards(null); return; }
    setDirection(suspendedCards.direction);
    setSession({ cards, seed: suspendedCards.savedAt });
    setIdx(Math.min(suspendedCards.idx, cards.length - 1));
    setSessionEvals(suspendedCards.evals);
    setFlipped(false); setFinished(false); setResultFilter('all');
    setSuspendedCards(null);
  };

  // ---- セッション画面 ----
  if (session) {
    const card = session.cards[idx];
    if (finished || !card) {
      const counts = { known: 0, fuzzy: 0, unknown: 0 } as Record<CardSelfEval, number>;
      for (const v of Object.values(sessionEvals)) counts[v]++;
      const weakCards = session.cards.filter(c => sessionEvals[c.cardId] === 'fuzzy' || sessionEvals[c.cardId] === 'unknown');
      const resultCounts: Record<CardResultFilter, number> = {
        all: session.cards.length,
        known: counts.known, fuzzy: counts.fuzzy, unknown: counts.unknown,
        unevaluated: session.cards.filter(c => !sessionEvals[c.cardId]).length,
        bookmarked: session.cards.filter(c => stateByCard.get(c.cardId)?.bookmarked).length,
      };
      const filteredCards = session.cards.filter(c => {
        if (resultFilter === 'all') return true;
        if (resultFilter === 'bookmarked') return stateByCard.get(c.cardId)?.bookmarked ?? false;
        if (resultFilter === 'unevaluated') return !sessionEvals[c.cardId];
        return sessionEvals[c.cardId] === resultFilter;
      });
      return (
        <main className="cards">
          <h2>単語帳：完了</h2>
          <p>{session.cards.length}枚を学習しました。自己評価（主観）: 覚えた {counts.known}枚／まだ曖昧 {counts.fuzzy}枚／覚えていない {counts.unknown}枚</p>
          <div className="cta-row">
            <button className="primary" onClick={start}>もう一周する</button>
            {weakCards.length > 0 && <button onClick={() => { setSession({ cards: weakCards, seed: Date.now() }); setIdx(0); setFlipped(false); setFinished(false); setSessionEvals({}); setResultFilter('all'); }}>曖昧・覚えていないだけ再学習（{weakCards.length}枚）</button>}
            <button onClick={endSession}>条件を変える</button>
            <button onClick={() => go('')}>ホームへ</button>
          </div>
          <section aria-label="セッションの単語一覧">
            <div className="chip-row" role="group" aria-label="結果の絞り込み">
              {CARD_RESULT_FILTERS.map(f => (
                <button key={f.key} className="chip" aria-pressed={resultFilter === f.key} onClick={() => setResultFilter(f.key)}>{f.label}（{resultCounts[f.key]}）</button>
              ))}
            </div>
            {filteredCards.length === 0
              ? <p>該当する単語がありません。</p>
              : <ul className="result-list">
                  {filteredCards.map(c => {
                    const ev = sessionEvals[c.cardId];
                    return (
                      <li key={c.cardId} className="result-row">
                        <span className="tag">{ev ? EVAL_LABELS[ev] : '未評価'}</span>
                        {stateByCard.get(c.cardId)?.bookmarked && <span className="tag tag-bookmark">★</span>}
                        <span className="result-prompt"><b>{c.term}</b><br /><span className="meta">{c.definition}</span></span>
                      </li>
                    );
                  })}
                </ul>}
          </section>
        </main>
      );
    }
    const cs = stateByCard.get(card.cardId);
    const bookmarked = cs?.bookmarked ?? false;
    // 表示面: direction='front' なら未反転=表、'back' なら未反転=裏。反転は面のトグル。
    const onBackFace = direction === 'front' ? flipped : !flipped;
    const lesson = lessonById.get(card.lessonId);
    const flip = () => setFlipped(f => !f);
    const move = (d: number) => {
      const n = idx + d;
      if (n < 0) return;
      if (n >= session.cards.length) { setFinished(true); return; }
      setIdx(n); setFlipped(false);
    };
    const reshuffle = () => {
      const seed = Date.now();
      const next = shuffled(session.cards, `cards-re-${seed}`);
      const newIdx = next.findIndex(c => c.cardId === card.cardId);
      setSession({ cards: next, seed });
      setIdx(newIdx >= 0 ? newIdx : 0);
      setFlipped(false);
    };
    const toggleSaved = () => {
      void setCardState({ cardId: card.cardId, bookmarked: !bookmarked, selfEval: cs?.selfEval, updatedAt: Date.now() });
    };
    const evaluate = (ev: CardSelfEval) => {
      void setCardState({ cardId: card.cardId, bookmarked, selfEval: ev, updatedAt: Date.now() });
      setSessionEvals(prev => ({ ...prev, [card.cardId]: ev }));
      move(1);
    };
    return (
      <main className="cards">
        <div className="quiz-head">
          <div className="progress quiz-progress" role="progressbar" aria-label="単語帳の進み具合" aria-valuemin={1} aria-valuemax={session.cards.length} aria-valuenow={idx + 1}>
            <div className="progress-fill" style={{ width: `${((idx + 1) / session.cards.length) * 100}%` }} />
          </div>
          <p className="meta">{idx + 1}/{session.cards.length}枚 ／ {card.lessonId} {lesson?.title ?? ''} ／ {direction === 'front' ? '表から開始' : '裏から開始'}
            {' '}<button className="chip" onClick={() => { const d = direction === 'front' ? 'back' : 'front'; setDirection(d); try { localStorage.setItem('flm-card-direction', d); } catch { /* 保持できない環境では今回のみ */ } setFlipped(false); }} aria-label="開始方向を切り替える（現在のカードのまま、次からではなく今のカードの表示面が変わります）">開始方向: {direction === 'front' ? '表' : '裏'}に切替</button>
          </p>
        </div>
        <div className="flashcard" role="button" tabIndex={0} aria-label={onBackFace ? `裏面を表示中。${card.cue}` : `表面を表示中。用語: ${card.term}。押すと反転します`}
          onClick={flip} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } }}>
          {!onBackFace ? (
            <div className="flashcard-face">
              <p className="flashcard-term">{card.term}</p>
              <p className="meta">{card.lessonId} ／ 難易度{card.level} ／ タップで裏面</p>
            </div>
          ) : (
            <div className="flashcard-face">
              <p className="flashcard-cue">{card.cue}</p>
              <p className="flashcard-def">{card.definition}</p>
              <p className="meta">タップで表面（用語）</p>
            </div>
          )}
        </div>
        <div className="quiz-actions">
          <button onClick={() => move(-1)} disabled={idx === 0}>← 前へ</button>
          <button className="chip" onClick={toggleSaved} aria-pressed={bookmarked} aria-label={bookmarked ? 'カードの保存を外す' : 'カードを保存する'}>{bookmarked ? '★ 保存済み' : '☆ 保存'}</button>
          <button onClick={() => move(1)}>{idx + 1 < session.cards.length ? '次へ →' : '完了する'}</button>
        </div>
        <div className="cta-row" role="group" aria-label="自己評価（主観評価です）">
          {(Object.keys(EVAL_LABELS) as CardSelfEval[]).map(ev => (
            <button key={ev} className={cs?.selfEval === ev ? 'primary' : ''} onClick={() => evaluate(ev)}>{EVAL_LABELS[ev]}</button>
          ))}
        </div>
        <div className="cta-row">
          <button onClick={reshuffle}>再シャッフル</button>
          <button onClick={() => { setIdx(0); setFlipped(false); }}>最初から</button>
          <button onClick={() => go(`lesson/${card.lessonId}`)}>教材を開く</button>
          <button onClick={() => go(`quiz/lesson/${card.lessonId}`)}>この教材の問題</button>
          <button onClick={suspendSession}>中断する</button>
          <button onClick={() => setFinished(true)}>終了する</button>
        </div>
        <p className="meta">出典: {card.sources.map(s => s.title).join('、')} ／ 自己評価は正答率とは別の主観記録で、復習スケジュールには混算しません。</p>
      </main>
    );
  }

  // ---- 設定画面 ----
  const lessonOptions = LESSONS.filter(l => domainId === 'all' || l.domainId === domainId);
  return (
    <main className="cards">
      <h2>単語帳</h2>
      {suspendedCards && (
        <section className="panel" aria-label="中断したセッション">
          <p>中断したセッションがあります（{suspendedCards.cardIds.length}枚中 {Object.keys(suspendedCards.evals).length}枚評価済み）。続きから再開できます。</p>
          <div className="cta-row">
            <button className="primary" onClick={resumeSession}>再開する</button>
            <button onClick={() => { clearCardsSession(); setSuspendedCards(null); }}>破棄する</button>
          </div>
        </section>
      )}
      <section className="panel">
        <h3>開始方向</h3>
        <div className="cta-row" role="group" aria-label="表から開始か裏から開始か">
          <button className={direction === 'front' ? 'primary' : ''} aria-pressed={direction === 'front'} onClick={() => { setDirection('front'); try { localStorage.setItem('flm-card-direction', 'front'); } catch { /* noop */ } }}>表から開始（用語→定義）</button>
          <button className={direction === 'back' ? 'primary' : ''} aria-pressed={direction === 'back'} onClick={() => { setDirection('back'); try { localStorage.setItem('flm-card-direction', 'back'); } catch { /* noop */ } }}>裏から開始（定義→用語）</button>
        </div>
        <h3>対象</h3>
        <div className="chip-row">
          <label>分野
            <select value={domainId} onChange={e => { setDomainId(e.target.value); setLessonId('all'); }}>
              <option value="all">全分野</option>
              {DOMAINS.map(d => <option key={d.id} value={d.id}>{d.id}. {d.name}</option>)}
            </select>
          </label>
          <label>教材
            <select value={lessonId} onChange={e => setLessonId(e.target.value)}>
              <option value="all">全教材</option>
              {lessonOptions.map(l => <option key={l.id} value={l.id}>{l.id} {l.title}</option>)}
            </select>
          </label>
        </div>
        <div className="chip-row" role="group" aria-label="自己評価・保存の絞り込み（複数選択可）">
          <button className="chip" aria-pressed={stateSel.length === 0} onClick={() => setStateSel([])}>すべて</button>
          {(Object.keys(EVAL_LABELS) as CardSelfEval[]).map(ev => (
            <button key={ev} className="chip" aria-pressed={stateSel.includes(ev)} onClick={() => setStateSel(stateSel.includes(ev) ? stateSel.filter(x => x !== ev) : [...stateSel, ev])}>{EVAL_LABELS[ev]}（{stateCount(ev)}）</button>
          ))}
          <button className="chip" aria-pressed={stateSel.includes('unseen')} onClick={() => setStateSel(stateSel.includes('unseen') ? stateSel.filter(x => x !== 'unseen') : [...stateSel, 'unseen'])}>未評価（{stateCount('unseen')}）</button>
          <button className="chip" aria-pressed={stateSel.includes('saved')} onClick={() => setStateSel(stateSel.includes('saved') ? stateSel.filter(x => x !== 'saved') : [...stateSel, 'saved'])}>{stateSel.includes('saved') ? '★' : '☆'} 保存したカードのみ（{stateCount('saved')}）</button>
        </div>
        <div className="chip-row">
          <button className="chip" aria-pressed={shuffleOn} onClick={() => setShuffleOn(v => !v)}>シャッフル: {shuffleOn ? 'ON' : 'OFF'}</button>
        </div>
        {candidates.length === 0
          ? <p className="warn-text">対象カードが0枚です。条件を変えてください（保存したカードや自己評価の絞り込みに一致するカードがありません）。</p>
          : <button className="primary" onClick={start}>{candidates.length}枚で開始する</button>}
      </section>
      <p className="meta">カードは各教材の重要用語から校正済みの定義で作られています。全{FLASHCARDS.length}枚。自己評価は主観の記録で、正答率には混算しません。</p>
    </main>
  );
}
