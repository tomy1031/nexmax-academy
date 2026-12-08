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
  popoverHtml(entry: DictionaryEntry): string;
}

const DIR = join("public", "tools", "hourensou");
const win: Rec = {};
new Function("window", readFileSync(join(DIR, "dictionary-popover.js"), "utf8"))(win);
new Function("window", readFileSync(join(DIR, "kimatsu_matome.data.js"), "utf8"))(win);
const NEX = win.NexDict as NexDict;
const DATA = win.KIMATSU_MATOME as { carts: Rec[]; hello?: unknown };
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
  // ホームの ふきだし（T(D.hello)）。辞書が 届く 前に 必ず 描かれる
  add("hello", DATA.hello);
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
      // 語群の 問いの 文（ページと 同じく（1）の 所で 切って、切れ端ごとに T(p,q.noDict)）
      String(q.sentence ?? "")
        .split(/[（(]\s*\d+\s*[）)]/)
        .forEach((p, j) => add(`${id}.q${i}.sentence${j}`, p, q.noDict));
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

/** 下線の 付いた 所を、ルビ記法を 外した 文の 位置 [始め, 終わり, 字] で 返す。 */
function underlined(html: string): [number, number, string][] {
  const unesc = (t: string) =>
    t
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  const out: [number, number, string][] = [];
  let text = "";
  let open = -1;
  for (const m of html.replace(/<rt>.*?<\/rt>/g, "").matchAll(/<[^>]+>|[^<]+/g)) {
    const piece = m[0];
    if (piece.startsWith('<span class="vocab-term"')) open = text.length;
    else if (piece === "</span>" && open !== -1) {
      out.push([open, text.length, text.slice(open)]);
      open = -1;
    } else if (!piece.startsWith("<")) text += unesc(piece);
  }
  return out;
}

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

  it("吹き出し 全体（見出しの 語も）に 裸の 漢字が 残らない（e2e の ルビの 外の 漢字の 見方と 同じ）", () => {
    // 2026-12-08 CI の e2e で、開いた 吹き出しの 見出し「進捗」が ルビの 外に 出て 落ちた
    const bare = DICT.map((e) => ({
      term: e.term,
      kanji: [...outsideRuby(NEX.popoverHtml(e))].filter((c) => KANJI.test(c)),
    })).filter((x) => x.kanji.length > 0);
    expect(bare).toEqual([]);
    // 漢字の ない 見出しは 横に 読みを 添える（同じ なら 添えない）
    expect(NEX.popoverHtml({ ...DICT[0]!, term: "ID", reading: "あいでぃー" })).toContain(
      '<span class="wp-reading">あいでぃー</span>',
    );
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
      const text = NEX.plain(source);
      const lines = underlined(NEX.annotate(source, DICT, skip));
      for (const one of skip ?? []) {
        const term = NEX.plain(one);
        // 書いた 語が 辞書に 無ければ 外しても 意味が ない（空回り）
        if (!DICT.some((e) => e.term === term)) leaks.push(`${where}: 辞書に 無い ${term}`);
        const at = text.indexOf(term);
        if (at === -1) leaks.push(`${where}: 問いに 無い ${term}`);
        // 見出しが ちがっても（長い 語・語幹の 語）、その 字に 重なる 下線が あれば 漏れ
        for (const [from, to, shown] of lines) {
          for (let i = at; i !== -1; i = text.indexOf(term, i + 1)) {
            if (from < i + term.length && i < to)
              leaks.push(`${where}: ${term} が「${shown}」で 見える`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it("外した 語を 含む 長い 語にも 下線を 付けない（「検討」を 外せば「再検討」も 外れる）", () => {
    const source = "この {案|あん}は {再検討|さいけんとう}します。";
    expect(DICT.some((e) => e.term === "再検討")).toBe(true);
    // 外さなければ「再検討」に 下線が 付く（空回り でない ことの 確かめ）
    expect(underlined(NEX.annotate(source, DICT)).map((l) => l[2])).toContain("再検討");
    const shown = underlined(NEX.annotate(source, DICT, ["{検討|けんとう}"])).map((l) => l[2]);
    expect(shown.some((s) => s.includes("検討"))).toBe(false);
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

/*
 * ページに つないだ ときの 動き（mount）。jsdom が 無いので、ブラウザの 代わりに
 * 要る 所だけの 小さな 部品を 渡す。
 */
interface Live extends NexDict {
  text(source: string, skip?: string[]): string;
  mount(options: { url: string }): Promise<unknown>;
}
type Handler = (event: Rec) => void;
interface WaitSpan {
  dataset: { src: string; skip: string };
  innerHTML: string;
  waiting: boolean;
  classList: { remove(name: string): void };
}

function fakePage(hover: boolean) {
  const w: Rec = {};
  new Function("window", readFileSync(join(DIR, "dictionary-popover.js"), "utf8"))(w);
  const handlers = new Map<string, Handler>();
  // ページの 最初は 隠れて いる（className = "hidden"）
  const classes = new Set<string>(["hidden"]);
  const box = {
    id: "",
    className: "",
    innerHTML: "",
    offsetHeight: 80,
    offsetWidth: 240,
    style: {} as Rec,
    setAttribute() {},
    classList: {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
    },
  };
  const spans: WaitSpan[] = [];
  w.document = {
    getElementById: () => null,
    createElement: () => box,
    body: { appendChild() {}, contains: () => true },
    addEventListener: (type: string, fn: Handler) => handlers.set(type, fn),
    querySelectorAll: (sel: string) => (sel === ".nd-wait" ? spans.filter((s) => s.waiting) : []),
  };
  w.addEventListener = (type: string, fn: Handler) => handlers.set(`window:${type}`, fn);
  w.innerWidth = 390;
  w.matchMedia = () => ({ matches: hover });
  w.fetch = async () => ({ ok: true, json: async () => DICT });
  const unesc = (t: string) =>
    t
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  /** 描いた HTML を、ブラウザが 読んだ ように 部品に する（属性の 字は 元に 戻る）。 */
  const put = (html: string) => {
    for (const m of html.matchAll(
      /<span class="nd-wait" data-src="([^"]*)" data-skip="([^"]*)">/g,
    )) {
      const span: WaitSpan = {
        dataset: { src: unesc(m[1] ?? ""), skip: unesc(m[2] ?? "") },
        innerHTML: "",
        waiting: true,
        classList: { remove: () => (span.waiting = false) },
      };
      spans.push(span);
    }
  };
  /** 下線の 語の 代わり。 */
  let rect = { top: 300, bottom: 320, left: 100, width: 60, height: 20 };
  const word = {
    dataset: { term: "名刺交換" },
    closest: () => word,
    matches: () => false,
    getBoundingClientRect: () => rect,
  };
  const fire = (type: string, event: Rec = {}) => handlers.get(type)?.({ target: word, ...event });
  return {
    live: w.NexDict as Live,
    spans,
    put,
    fire,
    word,
    box,
    hidden: () => classes.has("hidden"),
    hide: () => (rect = { top: 0, bottom: 0, left: 0, width: 0, height: 0 }),
  };
}

describe("ポップアップ辞書（静的ページ用）：ページに つないだ ときの 動き", () => {
  it("辞書が 届く 前に 描いた 文も、届いた あとで 同じ 下線に なる（ホームの ふきだし・noDict の 問い）", async () => {
    const page = fakePage(false);
    const targets = SEGMENTS.filter((s) => s.where === "hello" || s.skip?.length);
    expect(targets.length).toBe(7);
    for (const { source, skip } of targets) {
      const html = page.live.text(source, skip);
      expect(html.startsWith('<span class="nd-wait"')).toBe(true);
      // 届く 前は ルビだけ（字は 届いた 後と 同じ）
      expect(html).toContain(NEX.rubyOnly(source));
      page.put(html);
    }
    await page.live.mount({ url: "/dictionary/learner.json" });
    expect(page.spans.map((s) => s.innerHTML)).toEqual(
      targets.map(({ source, skip }) => NEX.annotate(source, DICT, skip)),
    );
    expect(page.spans.every((s) => !s.waiting)).toBe(true);
    // 届いた あとに 描く 文は はじめから 下線つき
    const first = targets[0]!;
    expect(page.live.text(first.source, first.skip)).toBe(
      NEX.annotate(first.source, DICT, first.skip),
    );
  });

  it("マウスの きかい：枠の 外へ 出たら 閉じる・画面ごと 隠れたら 閉じる", async () => {
    const page = fakePage(true);
    await page.live.mount({ url: "/dictionary/learner.json" });
    page.fire("mouseover");
    expect(page.hidden()).toBe(false);
    expect(page.box.innerHTML).toContain("名刺交換");
    // 枠の 中の 別の 所へ 移った だけ（相手が いる）なら ここでは 閉じない
    page.fire("mouseout", { relatedTarget: {} });
    expect(page.hidden()).toBe(false);
    // 枠（iframe）の 外へ 出た
    page.fire("mouseout", { relatedTarget: null });
    expect(page.hidden()).toBe(true);
    // 閉じた 吹き出しの 字は ページに 残さない
    expect(page.box.innerHTML).toBe("");
    // 開き直して、「戻る」で 画面ごと 隠れた あとに スクロールが 来る
    page.fire("mouseover");
    expect(page.hidden()).toBe(false);
    page.hide();
    page.fire("window:scroll");
    expect(page.hidden()).toBe(true);
  });

  it("指の きかい：1回目の タップで 開き、2回目で 閉じる（フォーカスでは 開かない）", async () => {
    const page = fakePage(false);
    await page.live.mount({ url: "/dictionary/learner.json" });
    // タップでは :focus-visible に ならない
    page.fire("focusin");
    expect(page.hidden()).toBe(true);
    page.fire("click");
    expect(page.hidden()).toBe(false);
    // 指の きかいの まねの mouseout では 閉じない
    page.fire("mouseout", { relatedTarget: null });
    expect(page.hidden()).toBe(false);
    page.fire("click");
    expect(page.hidden()).toBe(true);
  });
});
