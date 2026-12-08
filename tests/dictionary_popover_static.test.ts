import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findDictionaryTerms, type DictionaryEntry } from "@/lib/dictionary";
import { KANJI } from "@/lib/text/furigana";

/**
 * 静的な 練習ページの ポップアップ辞書（public/tools/hourensou/dictionary-popover.js）を 見る。
 *
 * 2026-12-08 tomy さん「まなびの森の全てのコンテンツにポップアップの辞書を入れてください。
 * 今まで勉強した語以外にも、N4合格レベルで難しい言語があれば積極的に入れてください。」
 *「文法で難しいものも」。
 *
 * 静的な ページは React を 通らないので、アプリの 引き方（src/lib/dictionary.ts）を
 * JS に 写して 持って いる。写しが ずれると **同じ 語が アプリと ページで ちがう 下線**に なる
 *（「表情」が「表」だけに なる など）。ここで まなびの島の 全文を 両方に 通して くらべる。
 */

type Rec = Record<string, unknown>;

interface Matched {
  entry: { term: string };
  at: number;
  length: number;
}
interface Parsed {
  text: string;
  noCut: Set<number>;
}
interface NexDict {
  findTerms(text: string, entries: DictionaryEntry[], noCut?: Set<number>): Matched[];
  parse(source: string): Parsed;
  annotate(source: string, entries: DictionaryEntry[], skip?: string[]): string;
  rubyOnly(source: string): string;
  rubyHtml(text: string, furigana: readonly (readonly [string, string])[]): string;
  plain(text: string): string;
}

const DIR = join("public", "tools", "hourensou");
const win: Rec = {};
new Function("window", readFileSync(join(DIR, "dictionary-popover.js"), "utf8"))(win);
new Function("window", readFileSync(join(DIR, "kimatsu_matome.data.js"), "utf8"))(win);
const NEX = win.NexDict as NexDict;
const DATA = win.KIMATSU_MATOME as { carts: Rec[] };
const DICT = JSON.parse(
  readFileSync(join("public", "dictionary", "learner.json"), "utf8"),
) as DictionaryEntry[];
const HTML = readFileSync(join(DIR, "kimatsu_matome.html"), "utf8");

interface Segment {
  where: string;
  source: string;
  skip?: string[];
}

/** ページが T() で 描く 文（メモ・ポイント・問い・図の 説明・解説）を ぜんぶ 集める。 */
function pageSegments(): Segment[] {
  const out: Segment[] = [];
  const add = (where: string, source: unknown, skip?: unknown) => {
    if (typeof source === "string" && source.trim())
      out.push({ where, source, skip: Array.isArray(skip) ? (skip as string[]) : undefined });
  };
  const pointText = (p: unknown) => (p && typeof p === "object" ? (p as Rec).text : p);
  for (const cart of DATA.carts) {
    const id = String(cart.id);
    add(`${id}.point`, cart.point);
    (cart.explanation as Rec[]).forEach((e, i) => {
      add(`${id}.memo${i}`, e.heading);
      ((e.points as unknown[]) ?? []).forEach((p, j) => add(`${id}.memo${i}.${j}`, pointText(p)));
      ((e.subsections as Rec[]) ?? []).forEach((s, k) => {
        add(`${id}.memo${i}.sub${k}`, s.heading);
        ((s.points as unknown[]) ?? []).forEach((p, j) =>
          add(`${id}.memo${i}.sub${k}.${j}`, pointText(p)),
        );
      });
    });
    (cart.questions as Rec[]).forEach((q, i) => {
      add(`${id}.q${i}`, q.q, q.noDict);
      add(`${id}.q${i}.explain`, q.explain);
      add(`${id}.q${i}.fig`, q.figCap);
    });
    ((cart.special as Rec[]) ?? []).forEach((s, i) => {
      add(`${id}.s${i}`, s.prompt, s.noDict);
      add(`${id}.s${i}.explain`, s.explain);
      add(`${id}.s${i}.fig`, s.figCap);
    });
  }
  return out;
}
const SEGMENTS = pageSegments();

/** 当たった 語・位置・長さを 1本の 文字に（くらべる ため）。 */
const key = (list: readonly Matched[]) =>
  list.map((m) => `${m.entry.term}@${m.at}+${m.length}`).join(" ");

/** 吹き出し・下線を 外して、ルビの 外に ある 字だけ（裸の 漢字を 探す ため）。 */
const outsideRuby = (html: string) =>
  html.replace(/<ruby>.*?<\/ruby>/g, "").replace(/<[^>]+>/g, "");

describe("ポップアップ辞書（静的ページ用）：アプリと 同じ 引き方", () => {
  it("まなびの島の 文は ぜんぶ 集まって いる（空回りしない）", () => {
    expect(SEGMENTS.length).toBeGreaterThan(250);
  });

  it("まなびの島の 全文で、アプリの findDictionaryTerms と 同じ 所に 同じ 語が 当たる", () => {
    const diffs: string[] = [];
    for (const { where, source } of SEGMENTS) {
      const { text, noCut } = NEX.parse(source);
      const app = key(findDictionaryTerms(text, DICT, noCut));
      const page = key(NEX.findTerms(text, DICT, noCut));
      if (app !== page) diffs.push(`${where}: app=${app} page=${page}`);
    }
    expect(diffs).toEqual([]);
  });

  it("辞書の 例文 ぜんぶでも 同じ（活用の 語幹・名詞と 動詞の 見分けを 含む）", () => {
    const diffs: string[] = [];
    for (const entry of DICT) {
      const text = `${entry.example} ${entry.explanationJa}`;
      if (key(findDictionaryTerms(text, DICT)) !== key(NEX.findTerms(text, DICT))) {
        diffs.push(entry.term);
      }
    }
    expect(diffs).toEqual([]);
  });

  it("下線を 付けても 文と ルビは 変わらない（下線を 外すと ルビだけの 描き方と 同じ）", () => {
    const broken = SEGMENTS.filter(({ source, skip }) => {
      const html = NEX.annotate(source, DICT, skip);
      const stripped = html.replace(/<span class="vocab-term"[^>]*>/g, "").replace(/<\/span>/g, "");
      return stripped !== NEX.rubyOnly(source);
    }).map((s) => s.where);
    expect(broken).toEqual([]);
  });

  it("ルビだけの 描き方は ページの R() と 同じ（辞書が 届く 前と 後で 字が 変わらない）", () => {
    // kimatsu_matome.html の R() と 同じ 書き方（ここが ずれたら ページの R() を 見直す）
    const esc = (text: string) =>
      text.replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
      );
    const R = (source: string) => {
      const re = /\{([^{}|]+)\|([^{}|]+)\}/g;
      let out = "";
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(source)) !== null) {
        out += `${esc(source.slice(last, m.index))}<ruby>${esc(m[1] ?? "")}<rt>${esc(m[2] ?? "")}</rt></ruby>`;
        last = m.index + m[0].length;
      }
      return out + esc(source.slice(last));
    };
    expect(HTML).toContain(
      "out+=esc(source.slice(last,m.index))+'<ruby>'+esc(m[1])+'<rt>'+esc(m[2])+'</rt></ruby>'",
    );
    const differ = SEGMENTS.filter(({ source }) => NEX.rubyOnly(source) !== R(source)).map(
      (s) => s.where,
    );
    expect(differ).toEqual([]);
  });

  it("ルビの ことばの 途中では 切らない（「お{客|きゃく}さま」は ひとかたまり）", () => {
    const html = NEX.annotate("お{客|きゃく}さまに {報告|ほうこく}します。", DICT);
    expect(html).toContain("<ruby>客<rt>きゃく</rt></ruby>");
    expect(html).toContain('data-term="報告"');
  });
});

describe("ポップアップ辞書：まなびの島の 中身", () => {
  const matchedTerms = new Set<string>();
  for (const { source, skip } of SEGMENTS) {
    for (const m of NEX.annotate(source, DICT, skip).matchAll(/data-term="([^"]+)"/g)) {
      matchedTerms.add(m[1] ?? "");
    }
  }

  /*
   * 吹き出しは その語の 読み辞書（entry.furigana）だけで ルビを 付ける（アプリの WordPopover も 同じ）。
   * lint:content は 束ぜんたいの 読みで 覆いを 見るので、**語ごとに 見ると 抜けて いた**
   *（「考える」の 説明の「頭」など 19語。2026-12-08 に 足した）。辞書の 全語を 見る。
   */
  it("吹き出しの 説明文に 裸の 漢字が 残らない（必ず守るルール2・辞書の 全語）", () => {
    expect(matchedTerms.size).toBeGreaterThan(300);
    const bare = DICT.map((e) => ({
      term: e.term,
      kanji: [...outsideRuby(NEX.rubyHtml(e.explanationJa, e.furigana))].filter((c) =>
        KANJI.test(c),
      ),
    })).filter((x) => x.kanji.length > 0);
    expect(bare).toEqual([]);
  });

  it("N4 より 難しい 語と 文法が 辞書に あり、ページで 下線に なる", () => {
    // 2026-12-08 の 指定で 足した 語の うち、まなびの島に 出る 主な もの
    const required = [
      "志望動機",
      "自己PR",
      "名刺交換",
      "頂戴いたします",
      "名乗る",
      "打ち合わせ",
      "箇条書き",
      "暗黙",
      "気くばり",
      "表情",
      "位置",
      "欠席",
      "早退",
      "緊急",
      "心配",
      "伝わる",
      "締切",
      "間に 合う",
      // 文法・決まった 言い方
      "ある うちに",
      "だからこそ",
      "いただけますか",
      "いただけませんか",
      "いかがでしょうか",
      "ニュースほど 早く",
      "おりまして",
    ];
    expect(required.filter((term) => !matchedTerms.has(term))).toEqual([]);
  });

  it("長い 語が 先に 当たる（「表情」が「表」だけ・「心配」が「心」だけに ならない）", () => {
    const shown = (source: string) =>
      [...NEX.annotate(source, DICT).matchAll(/data-term="([^"]+)"/g)].map((m) => m[1]);
    expect(shown("{相手|あいて}の {表情|ひょうじょう}を {見|み}ます")).toContain("表情");
    expect(shown("{心配|しんぱい}な こと")).toEqual(["心配"]);
    expect(shown("{会議室|かいぎしつ}に {入|はい}ります")).toContain("会議室");
  });

  it("吹き出しが 答えを 見せる 問いは、その 語に 下線を 付けない（noDict）", () => {
    const withSkip = SEGMENTS.filter((s) => s.skip?.length);
    // 受託開発・自社開発（2問）・オフショア開発・大丈夫・前向きに 検討・上座／下座
    expect(withSkip.length).toBe(6);
    const leaks: string[] = [];
    for (const { where, source, skip } of withSkip) {
      const terms = [...NEX.annotate(source, DICT, skip).matchAll(/data-term="([^"]+)"/g)].map(
        (m) => m[1],
      );
      for (const one of skip ?? []) {
        const term = NEX.plain(one);
        // 書いた 語が 辞書に 無ければ 外しても 意味が ない（空回り）
        if (!DICT.some((e) => e.term === term)) leaks.push(`${where}: 辞書に 無い ${term}`);
        if (!NEX.plain(source).includes(term)) leaks.push(`${where}: 問いに 無い ${term}`);
        if (terms.includes(term)) leaks.push(`${where}: ${term} に 下線が 付いた`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("選択肢・カード・ごぐんには 下線を 付けない（押す 所に 重ねない）", () => {
    expect(HTML).toContain('<script src="dictionary-popover.js"></script>');
    expect(HTML).not.toMatch(
      /T\(q\.options|T\(\(q\.responses|T\(o\.t\)|T\(it\.t\)|T\(p\.left\)|T\(pairs\[|T\(bank|T\(w\)/,
    );
    // 問い・解説は 辞書つき
    expect(HTML.match(/T\(q\.q,q\.noDict\)/g)?.length).toBe(5);
    expect(HTML.match(/T\(s\.prompt,s\.noDict\)/g)?.length).toBe(3);
    expect(HTML.match(/T\(q\.explain\)|T\(s\.explain\)/g)?.length).toBe(8);
  });
});
