import { describe, it, expect } from 'vitest';
import { QUESTIONS_1 } from '../src/content/questions-1';
import { QUESTIONS_2 } from '../src/content/questions-2';
import { QUESTIONS_3 } from '../src/content/questions-3';
import { QUESTIONS_4 } from '../src/content/questions-4';
import { QUESTIONS_5 } from '../src/content/questions-5';
import type { Question } from '../src/types';

/**
 * 出題バイアスのゲート（追加要件N6/N11、2026-12-10 展開で常備化）。
 * 「知識がなくても受験テクニックだけで解ける手がかり」が再発したら失敗する。
 * 是正が必要になった場合は、正解文・問題文・解説・キーを変えず、誤答選択肢の文面だけを調整すること。
 *
 * 数値の中央値については、当初は「誤答理由（wrongExplanations）が特定の計算ミスと1対1に
 * 対応する値」を崩すとして見送ったが、2026-12-10 のユーザー指示で、誤答値の変更と
 * 誤答理由の書き換えをセットで行う是正を実施した（15問の誤答値を端寄りに移し、
 * 新しい値が導かれる計算ミスとして筋の通る理由へ書き換え）。
 * 是正前 81.3%（39/48）→ 是正後 50.0%（24/48、正解順位 [最小12, 2番目15, 3番目9, 最大12]）。
 * 4択の偶然水準は50%であり、ゲートは偶然水準＋5ポイントの55%を上限として本項目も失敗判定に含める。
 */
const FILES: Record<string, Question[]> = { questions1: QUESTIONS_1, questions2: QUESTIONS_2, questions3: QUESTIONS_3, questions4: QUESTIONS_4, questions5: QUESTIONS_5 };
const ASSERT_WORDS = ['必ず', '全て', 'すべて', '絶対', '決して', 'のみ', '常に', '一切', '完全', '全員', 'どんな', 'いかなる'];
const HEDGE_WORDS = ['場合がある', 'ことがある', '含む', 'など', '一般に', '通常', '可能性', '傾向', 'しやすい', '多い', '一部'];

const hasAny = (s: string, ws: string[]) => ws.some(w => s.includes(w));
function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s、。・「」（）()？?！!：:]/g, '');
  const set = new Set<string>();
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
  return set;
}
function numVal(s: string): number | null {
  const m = s.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  if (/[a-zA-Zぁ-んァ-ヶ一-龥]/.test(s.replace(m[0], '').replace(/[%％万円億年月日倍率ポイント]/g, ''))) return null;
  return parseFloat(m[0]);
}
const singlesOf = (qs: Question[]) => qs.filter(q => q.type === 'single');
const correctOf = (q: Question) => q.options.find(o => q.correctIds.includes(o.id))!;
const wrongOf = (q: Question) => q.options.filter(o => !q.correctIds.includes(o.id));

describe('出題バイアスゲート（N6 長さ）', () => {
  for (const [name, qs] of Object.entries(FILES)) {
    it(`${name}: 正解が単独最長の割合が40%以下`, () => {
      const singles = singlesOf(qs);
      const hit = singles.filter(q => wrongOf(q).every(o => correctOf(q).text.length > o.text.length)).length;
      expect(hit / Math.max(singles.length, 1)).toBeLessThanOrEqual(0.4);
    });
  }
  it('全体: 正解が単独最長の割合が40%以下', () => {
    const singles = singlesOf(Object.values(FILES).flat());
    const hit = singles.filter(q => wrongOf(q).every(o => correctOf(q).text.length > o.text.length)).length;
    expect(hit / singles.length).toBeLessThanOrEqual(0.4);
  });
});

describe('出題バイアスゲート（N11 推論容易性）', () => {
  const singles = singlesOf(Object.values(FILES).flat());
  it('断定表現の出現率が正解と誤答で5ポイント以上乖離しない', () => {
    let cHit = 0, wHit = 0, wN = 0;
    for (const q of singles) {
      if (hasAny(correctOf(q).text, ASSERT_WORDS)) cHit++;
      for (const o of wrongOf(q)) { wN++; if (hasAny(o.text, ASSERT_WORDS)) wHit++; }
    }
    expect(Math.abs(cHit / singles.length - wHit / wN)).toBeLessThanOrEqual(0.05);
  });
  it('ヘッジ表現の出現率が正解と誤答で5ポイント以上乖離しない', () => {
    let cHit = 0, wHit = 0, wN = 0;
    for (const q of singles) {
      if (hasAny(correctOf(q).text, HEDGE_WORDS)) cHit++;
      for (const o of wrongOf(q)) { wN++; if (hasAny(o.text, HEDGE_WORDS)) wHit++; }
    }
    expect(Math.abs(cHit / singles.length - wHit / wN)).toBeLessThanOrEqual(0.05);
  });
  it('問題文とのキーワード重複が正解側に偏らない', () => {
    let cSum = 0, wSum = 0;
    const ov = (pb: Set<string>, t: string) => { const b = bigrams(t); if (!b.size) return 0; let h = 0; for (const g of b) if (pb.has(g)) h++; return h / b.size; };
    for (const q of singles) {
      const pb = bigrams(q.prompt);
      cSum += ov(pb, correctOf(q).text);
      const ws = wrongOf(q);
      wSum += ws.reduce((s, o) => s + ov(pb, o.text), 0) / ws.length;
    }
    expect(cSum / singles.length - wSum / singles.length).toBeLessThanOrEqual(0.03);
  });
  it('数値選択肢: 正解の中央値率が55%以下（偶然水準50%＋余裕5ポイント、2026-12-10是正済み）', () => {
    let n = 0, mid = 0;
    for (const q of singles) {
      const vals = q.options.map(o => numVal(o.text));
      if (vals.every(v => v !== null) && new Set(vals).size === vals.length) {
        n++;
        const sorted = [...(vals as number[])].sort((a, b) => a - b);
        const rank = sorted.indexOf(numVal(correctOf(q).text)!);
        if (rank === 1 || rank === 2) mid++;
      }
    }
    expect(n).toBeGreaterThan(0);
    expect(mid / n).toBeLessThanOrEqual(0.55);
  });
});
