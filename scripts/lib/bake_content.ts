/**
 * content/ の JSON を **zod に通した形で** 1つの TS モジュールに焼き込む。
 *
 * ## なぜ「zod に通した形」なのか（2026-09-02）
 *
 * 前は生の JSON を並べるだけで、**検証は読み手（`src/lib/content.ts`）が実行時に
 * やっていた**。git 由来の教材は `lint_content.ts` が pre-commit と CI で
 * 同じ `contentSchema` に通しているので、**Worker の上でもう一度 通す意味が無い**。
 * それなのに毎リクエストで通し直していて、これが実行時間の大半を占めていた。
 *
 * 実測（2026-09-02・手元の Mac）:
 *   - 全 kind の `contentSchema.safeParse` … **33.9 ms**
 *   - 通さずそのまま使う場合          … **0.11 ms**（約300分の1）
 * 本番の Worker では同じ処理が 500〜665 ms かかっていた（`wrangler tail` で計測）。
 * しかも zod は検証のたびに**全オブジェクトの複製**を作るので、生データと
 * 検証ずみデータを二重に抱えることになり、1 isolate 128MB のメモリも食う。
 * 同時アクセスでそこに当たると Error 1102（Worker exceeded resource limits）になる。
 *
 * そこで**検証をビルド時に寄せる**。ここで一度だけ通し、その出力を焼き込む。
 * 実行時は形が保証ずみのものとして そのまま使う（`src/lib/content.ts` の `parseKind`）。
 *
 * ## 焼き込むのは「入力」ではなく「zod の出力」である
 *
 * `contentSchema` には `.default()` が 57か所あり、**生 JSON と検証後の値は違う**
 *（`points` の 1、`accent` の "sky"、`passRate` の 70 など）。zod は既知の鍵以外を
 * 落としもする。だから焼き込むのは必ず `parsed.data` のほうで、生データを焼くと
 * 既定値が消えて画面が静かに変わる。`.transform()` や Date/Map/Set は
 * 1つも使っていないので、出力は JSON へそのまま戻せる（この前提が崩れたら
 * ここで JSON.stringify できなくなるので、黙って壊れることはない）。
 *
 * ## fs を実行時に触らない、という元からの理由（据え置き）
 *
 * `src/lib/content.ts` は以前 `readdirSync(content/)` で JSON を読んでいた。
 * ビルド時の静的生成だけなら動くが、ページに `revalidate` を付けた時点で
 * **サーバ側の再生成がリクエスト中に走る**。Cloudflare Workers には fs が無いので
 * readdirSync は失敗し、try/catch が空配列にして黙って通す。結果、デプロイ先では
 * git 由来の教材が丸ごと消える（詳細ページが404、マップはコードの既定値に後退）。
 * 実測: 2026-08-05、確認URLで /stage/m2-asakai・/manga/… が全て404、
 * /map の STEP 3 が「朝会と報告」から「報告」に戻っていた。
 *
 * 生成物は**コミットする**。ビルド順に依存させないため。
 * 中身がずれていないかは `npm run lint:content` が検査する（ずれたら error）。
 *
 * ## 生成物の型の検査を外す（`// @ts-nocheck`）理由（2026-12-08）
 *
 * 生成物は 2MB を超える1つの配列リテラルで、`npm run typecheck` は辞書の語が
 * 増えると **TS2590（Expression produces a union type that is too complex to
 * represent）** で落ちる。PR #855 で 94語を足したときに実際に落ちた。
 *
 * 原因は TypeScript が配列リテラルの要素の型を1つにまとめる処理
 *（subtype reduction）。要素どうしを比べ合わせて、比べた回数が 10万回に
 * 届いた時点で「全部でいくつになるか」を見積もり、**100万回を超えそうなら
 * あきらめて TS2590 を出す**。比べるのは配列の後ろの要素からで、前のほうに
 * 同じ形が無い語（`romaji` の欄が無い、など）が後ろに並ぶほど1語あたりの
 * 比べる回数が増え、見積もりが跳ね上がる。辞書（`content/vocab/vocabulary.json`）の
 * `words` は 1000語を超え、欄の組み合わせが 20とおりあるので、どこで超えても
 * おかしくない。#855 は語に `romaji` を足して形をそろえ、その場しのぎで通した。
 *
 * 実測（2026-12-08・手元の Mac・TypeScript 5.9.3）:
 *   - 欄の組み合わせを変えた語を辞書の後ろに 200語 足す → **TS2590 で落ちる**
 *   - 同じ中身で先頭に `// @ts-nocheck` だけ足す      → 通る
 *
 * `// @ts-nocheck` の付いたファイルは、tsc が中身の型を1つも計算しない
 *（構文の誤りだけは今までどおり error になる）。読み手は `GIT_CONTENTS` に書いた
 * 型の注釈（`readonly unknown[]`）しか見ないので、外して失うものは無い——
 * `unknown[]` には何を入れても型の誤りにならず、中身の形は `lint:content` と
 * `tests/git_contents_baked.test.ts` が zod で見ている。だから辞書がいまの何倍に
 * 育っても、語の形がまちまちでも落ちない。**型の注釈は外さないこと**（外すと
 * 読み手のために中身から型を計算し直すことになり、同じところで詰まる）。
 *
 * 書き出すプログラムは1バイトも変わらない（足すのはコメントだけ）ので、
 * 上の「実行時の検証を無くす」理由・実測値も、Worker の大きさもそのまま。
 * 配列を `JSON.parse` の文字列で持つ案もあったが、esbuild で縮めて gzip した
 * 大きさが 515.0 KiB → 516.8 KiB と、縮め方しだいで増えるので採らなかった。
 *
 * 実行は `npm run gen:content`（`scripts/generate_content_index.mjs` 経由）。
 * ここが TypeScript なのは `src/content/schema.ts` を読むためで、素の node からは
 * 直接 import できない。だから mjs 側が tsx を噛ませて呼ぶ。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { contentSchema } from "../../src/content/schema";

const ROOT = join(import.meta.dirname, "..", "..");
const CONTENT_DIR = join(ROOT, "content");
export const GENERATED_PATH = join(ROOT, "src", "content", "git-contents.generated.ts");

/** content/ 配下の *.json を、パス順に安定して集める。 */
export function collectContentFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".json")) files.push(full);
    }
  };
  try {
    walk(CONTENT_DIR);
  } catch {
    return [];
  }
  return files;
}

/**
 * 生成するファイルの中身を組み立てる（比較にも使うので純関数にしておく）。
 *
 * スキーマに通らないファイルは**落とさずに素通しする**。ここで黙って消すと
 * 「教材が1本だけ画面から消える」という気づけない壊れ方になるためで、
 * 止めるのは `lint_content.ts` の役目（error にしてコミットも CI も落とす）。
 */
export function buildGeneratedSource(): string {
  const files = collectContentFiles();
  const items = files.map((file) => {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    const parsed = contentSchema.safeParse(raw);
    return {
      file: relative(ROOT, file).split("\\").join("/"),
      data: parsed.success ? parsed.data : raw,
    };
  });

  const body = items.map((item) => `  // ${item.file}\n  ${JSON.stringify(item.data)},`).join("\n");

  return `// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- 生成物の型の検査を外す（理由は下）
// @ts-nocheck
/**
 * 自動生成。手で編集しない（\`npm run gen:content\` で作り直す）。
 *
 * content/ の JSON を **contentSchema に通した形で** バンドルへ焼き込んだもの。
 * 実行環境の fs に依存せず読むためのファイルであり（Cloudflare Workers には fs が
 * 無い）、同時に **実行時の検証を無くす**ためのファイルでもある
 * （scripts/lib/bake_content.ts に理由と実測値）。
 * ずれていたら \`npm run lint:content\` が error で落とす。
 *
 * 先頭の \`@ts-nocheck\` は、語が増えると配列の型の計算が上限を超えて
 * \`npm run typecheck\` が TS2590 で落ちるのを防ぐためのもの。型は下の注釈
 * （\`readonly unknown[]\`）だけを使うので、外して失うものは無い
 * （理由と実測値は scripts/lib/bake_content.ts）。
 */

/** 検証ずみ・既定値ずみの教材（読み手はそのまま使ってよい — src/lib/content.ts）。 */
export const GIT_CONTENTS: readonly unknown[] = [
${body}
];
`;
}

/**
 * content/ の JSON を **contentSchema に通した形で** 読む（焼き込みと 同じ 中身）。
 *
 * 焼き込み以外の 書き出し（ポップアップ辞書・単語セット）も ここから 読む。
 * `src/lib/content.ts` を 通さないのは、あれが **生成物を 読む** ため——
 * 作り直す 側が 作り直す 前の ものを 読むと、1回ぶん 遅れる。
 */
export function parsedContents(): unknown[] {
  const out: unknown[] = [];
  for (const file of collectContentFiles()) {
    const parsed = contentSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function writeGenerated(): number {
  writeFileSync(GENERATED_PATH, buildGeneratedSource());
  return collectContentFiles().length;
}

if (process.argv[1] && process.argv[1].endsWith("bake_content.ts")) {
  const count = writeGenerated();
  console.log(`${relative(ROOT, GENERATED_PATH)} を書き出しました（${count} ファイル）`);
}
