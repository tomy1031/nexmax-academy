/*
 * ポップアップ辞書（静的な 練習ページ用）
 *
 * 本文・問い・解説の ことばに 空色の 点線を 付け、のせる（指の きかいは 押す）と
 * 白い 吹き出しで「ことば・読み／やさしい 説明／英語」を 出す。
 * 2026-12-08 tomy さん「まなびの森の全てのコンテンツにポップアップの辞書を入れてください」。
 *
 * - 引き先は アプリと 同じ `/dictionary/learner.json`（ことばの 正 content/vocab から
 *   `npm run gen:content` が 作る 1枚）。**新しい 保存先は 作らない**。
 * - 引き方は `src/lib/dictionary.ts` の findDictionaryTerms を そのまま 写した もの。
 *   写しが ずれて いないかは tests/dictionary_popover_static.test.ts が 全文で くらべる。
 * - 見た目と 出し方は アプリの word-popover.tsx・dictionary-text.tsx と そろえる
 *（色・大きさは ページの CSS。renraku_slack.html と 同じ）。
 *
 * 文は ページの データと 同じ {表記|よみ} の ルビ記法で 受け取る。
 * ルビの ことばの 途中では 切らない（切ると 片側が 裸の 漢字に なる。アプリと 同じ 決まり）。
 */
(function (root) {
  "use strict";

  /* ---------- src/lib/dictionary.ts の 写し ---------- */

  const NOUN_PARTICLE = /[はがをにへとでものやかだ]/u;
  const HIRAGANA = /[ぁ-ゖー]/u;
  const KANJI = /[㐀-鿿々]/;
  const RUBY_RE = /\{([^{}|]+)\|([^{}|]+)\}/g;

  function esc(text) {
    return String(text == null ? "" : text).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }

  /** 送りがなの ついた 形も 当てる ための 動詞の 語幹（1文字に なる ものは 当てない）。 */
  function stemOf(term) {
    if (!/[うくすつぬぶむぐる]$/.test(term)) return null;
    const stem = term.slice(0, -1);
    return stem.length >= 2 ? stem : null;
  }

  /** 文の 中から 辞書の ことばを ぜんぶ 見つける（左から、その 位置で いちばん 長い 語）。 */
  function findTerms(text, entries, noCut) {
    const candidates = [];
    for (const entry of entries) {
      if (text.includes(entry.term)) {
        candidates.push({ entry, surface: entry.term, stem: false });
        continue;
      }
      const stem = stemOf(entry.term);
      if (stem && text.includes(stem)) candidates.push({ entry, surface: stem, stem: true });
    }
    if (candidates.length === 0) return [];
    candidates.sort((a, b) => b.surface.length - a.surface.length);

    const VERB = 2;
    const EXACT = 1;
    const STEM_ONLY = 0;
    const rankAt = (c, at) => {
      if (!c.stem) return EXACT;
      const next = text[at + c.surface.length] ?? "";
      return next !== "" && !NOUN_PARTICLE.test(next) && HIRAGANA.test(next) ? VERB : STEM_ONLY;
    };

    const matches = [];
    let i = 0;
    while (i < text.length) {
      let hit = null;
      let hitRank = -1;
      for (const c of candidates) {
        if (hit && c.surface.length < hit.surface.length) break;
        if (!text.startsWith(c.surface, i)) continue;
        if (noCut && (noCut.has(i) || noCut.has(i + c.surface.length))) continue;
        const rank = rankAt(c, i);
        if (!hit || rank > hitRank) {
          hit = c;
          hitRank = rank;
        }
      }
      if (!hit) {
        i += 1;
        continue;
      }
      matches.push({ entry: hit.entry, at: i, length: hit.surface.length });
      i += hit.surface.length;
    }
    return matches;
  }

  /* ---------- ルビ記法 → 字と 切れない 位置 ---------- */

  /**
   * {表記|よみ} を ほどいて、ただの 字（引く ため）と、ルビの ことばの 内側の 位置
   *（ここでは 切らない）と、描く ための 切れはしを 返す。
   */
  function parse(source) {
    const src = String(source == null ? "" : source);
    const segments = [];
    const noCut = new Set();
    let text = "";
    let last = 0;
    let m;
    RUBY_RE.lastIndex = 0;
    while ((m = RUBY_RE.exec(src)) !== null) {
      if (m.index > last) {
        segments.push({ start: text.length, text: src.slice(last, m.index) });
        text += src.slice(last, m.index);
      }
      const at = text.length;
      segments.push({ start: at, text: m[1], reading: m[2] });
      for (let k = at + 1; k < at + m[1].length; k += 1) noCut.add(k);
      text += m[1];
      last = m.index + m[0].length;
    }
    if (last < src.length) {
      segments.push({ start: text.length, text: src.slice(last) });
      text += src.slice(last);
    }
    return { text, noCut, segments };
  }

  /** 字の 範囲 [from, to) を HTML に（ルビの ことばは 切られない ので まるごと 描く）。 */
  function renderRange(parsed, from, to) {
    let out = "";
    for (const seg of parsed.segments) {
      const end = seg.start + seg.text.length;
      if (end <= from || seg.start >= to) continue;
      if (seg.reading) {
        out += "<ruby>" + esc(seg.text) + "<rt>" + esc(seg.reading) + "</rt></ruby>";
      } else {
        out += esc(
          seg.text.slice(Math.max(from, seg.start) - seg.start, Math.min(to, end) - seg.start),
        );
      }
    }
    return out;
  }

  /** ルビだけ 付ける（辞書が まだ 届いて いない ときの 描き方。ページの R() と 同じ 結果）。 */
  function rubyOnly(source) {
    const parsed = parse(source);
    return renderRange(parsed, 0, parsed.text.length);
  }

  /**
   * ルビ記法の 文を、辞書の ことばに 下線を 付けた HTML に する。
   * `skip` に 入れた 語には 下線を 付けない（吹き出しが 答えを 見せて しまう 問い）。
   * 外した 所に 短い 語が 当たり直さない よう、当てて から 外す。
   * 見出しではなく **文の 中の 位置**で 外す——「検討」を 外しても「再検討」「検討中」が
   * 長い 語として 勝つと、別の 見出しで 同じ 答えが 見えて しまう ため。
   */
  function annotate(source, entries, skip) {
    const parsed = parse(source);
    const hidden = [];
    for (const word of (skip || []).map(plain)) {
      if (!word) continue;
      for (let at = parsed.text.indexOf(word); at !== -1; at = parsed.text.indexOf(word, at + 1)) {
        hidden.push([at, at + word.length]);
      }
    }
    const matches = findTerms(parsed.text, entries, parsed.noCut).filter(
      (m) => !hidden.some(([from, to]) => m.at < to && from < m.at + m.length),
    );
    let out = "";
    let cursor = 0;
    for (const m of matches) {
      out += renderRange(parsed, cursor, m.at);
      out +=
        '<span class="vocab-term" tabindex="0" role="button" data-term="' +
        esc(m.entry.term) +
        '">' +
        renderRange(parsed, m.at, m.at + m.length) +
        "</span>";
      cursor = m.at + m.length;
    }
    return out + renderRange(parsed, cursor, parsed.text.length);
  }

  /** ルビ記法を 外した ただの 字。 */
  function plain(text) {
    return String(text == null ? "" : text).replace(RUBY_RE, "$1");
  }

  /* ---------- 吹き出しの 中身（src/lib/text/furigana.ts の annotateRuby の 写し） ---------- */

  /** 説明文に その語の 読み辞書で ルビを 付ける（長い 表記から、漢字の 位置でだけ 引く）。 */
  function rubyHtml(text, furigana) {
    const src = String(text == null ? "" : text);
    const entries = (furigana || [])
      .filter(
        ([surface, reading]) => surface.length > 0 && reading.length > 0 && KANJI.test(surface),
      )
      .sort((a, b) => b[0].length - a[0].length);
    let out = "";
    let plainStart = 0;
    let i = 0;
    while (i < src.length) {
      if (!KANJI.test(src[i] ?? "")) {
        i += 1;
        continue;
      }
      const hit = entries.find(([surface]) => src.startsWith(surface, i));
      if (!hit) {
        i += 1;
        continue;
      }
      out += esc(src.slice(plainStart, i));
      out += "<ruby>" + esc(hit[0]) + "<rt>" + esc(hit[1]) + "</rt></ruby>";
      i += hit[0].length;
      plainStart = i;
    }
    return out + esc(src.slice(plainStart));
  }

  /**
   * 見出しの 語。漢字の ある 語は 読みを ルビで 上に 付ける（必ず守るルール2）。
   * アプリは 読みを 語の 横に 置くが、それだと 漢字が ルビの 外に 出て、
   * e2e の「ルビの 外の 漢字」に 数えられた（2026-12-08、報告の カートの「進捗」）。
   * 漢字の ない 語（ID・おりまして など）は アプリと 同じく 横に 読みを 添える。
   */
  function headingHtml(entry) {
    const term = String(entry.term == null ? "" : entry.term);
    const reading = String(entry.reading == null ? "" : entry.reading);
    if ([...term].some((c) => KANJI.test(c))) {
      return "<ruby>" + esc(term) + "<rt>" + esc(reading) + "</rt></ruby>";
    }
    return (
      esc(term) +
      (reading && reading !== term ? '<span class="wp-reading">' + esc(reading) + "</span>" : "")
    );
  }

  function popoverHtml(entry) {
    return (
      '<span class="wp-term">' +
      headingHtml(entry) +
      "</span>" +
      '<span class="wp-ja">' +
      rubyHtml(entry.explanationJa, entry.furigana) +
      "</span>" +
      (entry.meaningEn ? '<span class="wp-en">' + esc(entry.meaningEn) + "</span>" : "")
    );
  }

  /* ---------- ページに つなぐ ---------- */

  let entries = null;
  const byTerm = new Map();

  /**
   * ページが 文を 描く ときに 呼ぶ。辞書が 届いて いれば 下線つき、
   * まだなら ルビだけで 描いて しるしを 残し、届いた ときに その場で 描き直す
   *（問題の 答えた 状態を 消さない ため、ページ全体は 描き直さない）。
   */
  function text(source, skip) {
    if (entries) return annotate(source, entries, skip);
    return (
      '<span class="nd-wait" data-src="' +
      esc(source) +
      '" data-skip="' +
      esc((skip || []).join("\n")) +
      '">' +
      rubyOnly(source) +
      "</span>"
    );
  }

  /** 画面の ふちに 触れさせない 余白・ことばとの あいだ（word-popover.tsx と そろえる）。 */
  const EDGE_MARGIN = 12;
  const POPOVER_GAP = 8;

  function mount(options) {
    const doc = root.document;
    const url = (options && options.url) || "/dictionary/learner.json";
    let box = doc.getElementById("word-popover");
    if (!box) {
      box = doc.createElement("div");
      box.id = "word-popover";
      box.setAttribute("role", "note");
      box.className = "hidden";
      doc.body.appendChild(box);
    }
    let anchor = null;

    /** マウスの ある きかいだけ、のせただけで 開く（指の きかいは 押す）。src/lib/pointer.ts と 同じ。 */
    const canHover = () =>
      typeof root.matchMedia === "function" &&
      root.matchMedia("(hover: hover) and (pointer: fine)").matches;

    function open(el) {
      const entry = byTerm.get(el.dataset.term);
      if (!entry) return;
      box.innerHTML = popoverHtml(entry);
      anchor = el;
      box.classList.remove("hidden");
      place();
    }
    function close() {
      anchor = null;
      box.classList.add("hidden");
      // 閉じた 吹き出しの 字を ページに 残さない（アプリも 閉じれば 描かない）
      box.innerHTML = "";
    }
    /** ことばの 上に 出す。上に 入らない ときだけ 下へ。左右は 画面から はみ出さない。 */
    function place() {
      if (!anchor) return;
      // 問題を 描き直すと ことばごと 消える
      if (!doc.body.contains(anchor)) return close();
      const rect = anchor.getBoundingClientRect();
      // 画面ごと 隠れた（「戻る」で ホームへ 出た など）。左上に 残さない
      if (rect.width === 0 && rect.height === 0) return close();
      const height = box.offsetHeight;
      const width = box.offsetWidth;
      const below = rect.top < height + EDGE_MARGIN;
      const centerX = rect.left + rect.width / 2;
      const rightmost = Math.max(EDGE_MARGIN, root.innerWidth - width - EDGE_MARGIN);
      box.style.left = Math.min(Math.max(centerX - width / 2, EDGE_MARGIN), rightmost) + "px";
      box.style.top = (below ? rect.bottom + POPOVER_GAP : rect.top - POPOVER_GAP - height) + "px";
    }

    doc.addEventListener("mouseover", (event) => {
      if (!canHover()) return;
      const el = event.target.closest && event.target.closest(".vocab-term");
      if (el && el !== anchor) open(el);
      else if (!el && anchor) close();
    });
    // ページは アプリの 中の 枠（iframe）。語から 枠の 外へ 速く 出ると 上の mouseover が
    // 来ないので、外へ 出た ことで 閉じる（dictionary-text.tsx の onMouseLeave と 同じ 役目）
    doc.addEventListener("mouseout", (event) => {
      if (canHover() && anchor && !event.relatedTarget) close();
    });
    doc.addEventListener("click", (event) => {
      const el = event.target.closest && event.target.closest(".vocab-term");
      if (canHover()) {
        // のせた 時点で 開いて いる。押しても 閉じない（dictionary-text.tsx と 同じ）
        if (el) open(el);
        return;
      }
      if (el) {
        if (el === anchor) close();
        else open(el);
      } else if (anchor) {
        close();
      }
    });
    /*
     * キーボードで 来た ときだけ 開く。指で 押すと「フォーカスで 開く → 続く click で 閉じる」の
     * 順に なり、1回目の タップで 吹き出しが 出なかった（2026-12-08 スマホ幅で 確かめて 直した）。
     * 指や マウスで 押した ときは 上の click が 開け閉めする。
     */
    const byKeyboard = (el) => {
      try {
        return el.matches(":focus-visible");
      } catch {
        // :focus-visible を 知らない 古い ブラウザは 前の とおり
        return true;
      }
    };
    doc.addEventListener("focusin", (event) => {
      const el = event.target.closest && event.target.closest(".vocab-term");
      if (el && byKeyboard(el)) open(el);
    });
    doc.addEventListener("focusout", (event) => {
      if (event.target === anchor) close();
    });
    // 捕捉で 聞く——中の スクロールする 欄も 拾う
    root.addEventListener("scroll", place, true);
    root.addEventListener("resize", place);

    // 取れなければ 下線が 出ない だけで、本文は そのまま 読める
    return root
      .fetch(url)
      .then((res) => (res.ok ? res.json() : []))
      .catch(() => [])
      .then((list) => {
        entries = Array.isArray(list) ? list : [];
        entries.forEach((entry) => byTerm.set(entry.term, entry));
        doc.querySelectorAll(".nd-wait").forEach((span) => {
          const skip = span.dataset.skip ? span.dataset.skip.split("\n") : [];
          span.innerHTML = annotate(span.dataset.src, entries, skip);
          span.classList.remove("nd-wait");
        });
        return entries;
      });
  }

  root.NexDict = {
    findTerms,
    parse,
    annotate,
    rubyHtml,
    rubyOnly,
    popoverHtml,
    plain,
    text,
    mount,
  };
})(typeof window !== "undefined" ? window : globalThis);
