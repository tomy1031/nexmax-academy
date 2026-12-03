/**
 * 使う AI モデルの名前 — アプリ内で唯一の一覧
 *
 * ## なぜ1か所に集めるか
 * Gemini の preview モデルは**名前ごと入れ替わる**。2026-08-06 に実際に起きた:
 * たいわは `gemini-2.5-flash-native-audio-preview-09-2025`、音声生成は
 * `gemini-live-2.5-flash-preview` を指したままで、どちらも消えていた。
 * キーは正しいのに動かず、画面には「じゅんびちゅう」としか出ないので、
 * 先生は自分のキーを疑い続けることになった。
 *
 * 名前が3ファイルに散っていたのが原因なので、ここ1つにする。
 *
 * ## 候補を複数持つ
 * 1つだけ書くと、また消えたときに同じことが起きる。**上から順にためす**。
 * どれも通らなければ、画面は「つかえる モデルが ありません」と言えるようになる
 *（/api/studio/gemini-check がキーで実際に使えるものを調べる）。
 *
 * 出典: https://ai.google.dev/gemini-api/docs/models（2026-08-06 確認）
 *
 * ## 3.8 Live を 先頭に する（2026-09-16）
 * `gemini-3.8-live` が 2026-09-15 に **Stable（GA）**で 出た。Google は 3.1 を
 *「Legacy Live API preview model. We recommend updating to Gemini 3.8 Live」と
 * 書いて いる——preview は いずれ 消える ので、消える 前に 先頭を 移す。
 * 無料枠でも 使える（料金表の Free Tier が「Free of charge」）。
 *
 * **3.8 には 送ると 断られる 設定が ある**（移行の 注記・2026-09-16 確認）。
 * 足す ときは 先に 読む:
 * - `thinkingConfig`（`thinking_level`）を 送らない
 * - `enableAffectiveDialog` を 送らない（API から 消えた）
 * - `proactivity: { proactiveAudio: false }` を 送らない（先回りの 声は **常に 有効**で、
 *   false は エラー）
 * - `sendClientContent` の `turnComplete: true` は、相手が 話して いても **その場で 止める**
 * 出典: https://ai.google.dev/gemini-api/docs/models/gemini-3.8-live
 *
 * 3.8 には「Extended Thinking」版も ある。考える ぶん 返事が 遅れる ので、
 * 学習者と 話す ここには 入れない。
 *
 * ## 4 Live を たいわと 音声づくりの 先頭に する（2026-12-03）
 * `gemini-4-live` が 2026-12-02 に **Stable（GA）**で 出た（名前は「4.0」では なく `gemini-4-live`）。
 * Google は 3.8 の 説明に「We recommend updating to Gemini 4 Live」と 書いた。3.8 の
 * 止まる 日は まだ 出て いない ので、つながらない ときの 1番目の 控えに 残す
 *（3.8 が だめな ときの 次点は 3.1——2026-09-18 の 指定。並びは 4 → 3.8 → 3.1 → 2.5）。
 * 無料枠でも 使える（料金表の Free Tier が「Free of charge」）。
 * AIの みかた（`LIVE_TEXT_MODELS`）は、二重の 見かたへの 守りを 入れてから 同じ 並びに した
 *（同じ日・要望 #830。理由は その 一覧の 注記）。
 *
 * 4 Live で 変わった 所（2026-12-03 確認）。いまの つなぎかたは どれにも 当たらない:
 * - 考える 量（`thinkingLevel`）を 受け付ける ように なった。**送らなければ MINIMAL**
 *   （いちばん 速い）。LOW 以上に すると `turnComplete` が「話し終わり」を 意味しなく なり、
 *   道具は NON_BLOCKING しか 使えない——学習者と 話す ここでは 送らない
 * - `enableAffectiveDialog` は 3.8 と 同じく 送らない。先回りの 声も 3.8 と 同じく 常に 有効
 * - 声は 2,000種 以上に 増えた（3.8 の 30種を 含むかは 資料に 名前が 無い。
 *   `tests/e2e/live-models.ai.spec.ts` が 先頭へ 声つきで 直接 つないで 見る）
 * - 3.8 の「Extended Thinking」版は 4 Live に まとまった（別の 名前は 無い）。
 *   `gemini-4-live-translate` は 通訳 専用で、ここには 入れない
 * 出典: https://ai.google.dev/gemini-api/docs/models/gemini-4-live
 */

/**
 * たいわ（Live対話・音声で話す）。
 * 4 を 先頭に、つながらない ときの 控えとして 3.8・3.1 以前を 残す。
 */
export const LIVE_TALK_MODELS = [
  "gemini-4-live",
  "gemini-3.8-live",
  "gemini-3.1-flash-live-preview",
  "gemini-2.5-flash-native-audio-preview-12-2025",
  "gemini-2.5-flash-live",
] as const;

/**
 * リスニングの音声づくり（Live TTS）。
 * たいわと同じ並びにしておく——片方だけ古い名前が残ると、
 * 「たいわは動くのに 音声づくりは動かない」という追いにくい状態になる。
 *
 * **4 Live は 読み上げの とき 自分の 声の 文字起こしを 返さない**（2026-12-03 に 3回
 * ためして 3回とも 空。会話の ときは 返す）。読んで いる ことは、4 の 音を 3.8 に
 * 聞かせて 確かめた（「おはようございます。今日の予定を伝えます。」と 聞き取れた。
 * 問いの 形の 文にも 答えず 読んだ）。先生の 画面（`src/lib/audio/live-tts.ts`）は
 * 文字起こしを 見ない ので そのまま 使える。台本から 作る スクリプト
 *（`scripts/lib/live_tts.ts`）は 文字起こしで 読めたかを 見る ので、`transcribeWhenEmpty`
 * の 無い 呼び出しでは 4 を「読めて いない」と して 3.8 へ 進む（音は 3.8 で できる）。
 */
export const LIVE_TTS_MODELS = [
  "gemini-4-live",
  "gemini-3.8-live",
  "gemini-3.1-flash-live-preview",
  "gemini-2.5-flash-native-audio-preview-12-2025",
  "gemini-2.5-flash-live",
] as const;

/**
 * 見かたの JSON を もらう Live（判定専用の 使い捨ての つなぎ）。
 *
 * ## Live は **文字だけの 返し（TEXT）に 対応して いない**
 * `responseModalities: [TEXT]` で つなごうと して、どの 名前でも 開けなかった
 *（鍵ありの 通し検証で reason=modelNotFound が 続いた・2026-08-20）。
 * 先に 同じ ことを した 実装（相槌の 練習）にも そう 書いて ある——
 *「Live系モデルは TEXT出力 非対応のため、AUDIO で答えさせ
 *  outputAudioTranscription（自分の発話の文字起こし）から 読み取る」。
 *
 * だから **AUDIO で 答えさせて、その 文字起こしから JSON を 読む**。
 * 音は 鳴らさない（判定の つなぎは 再生先を 持たない）。
 *
 * 並びは 鍵ありの 検証で 通った ものを 先頭に する。3.8 は 道具の 形 4つが
 * 受け付けられ、同じ つなぎで 2回 頼んでも 答えが 混ざらない ことを
 * `tests/e2e/live-models.ai.spec.ts` で 見る（3.1 は 先の 実装で 確かめて あった）。
 * 3.8 は TEXT でも 返せるが、ここは AUDIO の まま——控えの 3.1 が TEXT を 受けない。
 *
 * ## 4 Live は 守りを 入れてから 先頭に した（2026-12-03・要望 #830）
 * 鍵ありの 検証で、4 は **空の 返事の あとに 同じ 見かたを もう 一度 送って きた**
 *（3回 ためして 1回）。札・朝礼 などは 同じ つなぎを 続けて 使う ので、遅れて 来た
 * 2回目を つぎの 答えの 見かたと 取りちがえると、前の 答えの 判定が 学生に 出る。
 * そこで 古い 呼び出しを 捨てる 守り（`src/lib/ai/live-tool-turns.ts`）を 入れてから、
 * たいわ・音声づくりと 同じ 4 → 3.8 → 3.1 の 順に した（tomy さんの 指定「AI の みかたは
 * 3.8 の まま、守りを 入れてから 4 に」2026-12-03）。
 */
export const LIVE_TEXT_MODELS = [
  "gemini-4-live",
  "gemini-3.8-live",
  "gemini-3.1-flash-live-preview",
  "gemini-2.5-flash-live",
  "gemini-2.5-flash-native-audio-preview-12-2025",
] as const;

/** エリアの絵・まんがのコマ。 */
export const IMAGE_MODELS = ["gemini-3.1-flash-image", "gemini-2.5-flash-image"] as const;

/** ことばの抜き出しなど、文字だけの判断。 */
export const TEXT_MODEL = "gemini-2.5-flash";

/** 既定（設定していないときに使うもの）。 */
export const DEFAULT_LIVE_TALK_MODEL = LIVE_TALK_MODELS[0];
export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS[0];

/**
 * 先生が選んだモデル名として受け取ってよい形か。
 *
 * サーバは受け取った名前をそのまま Google へ渡すので、URL を壊す文字を弾く。
 * 一覧に無い名前も通す——モデルは増えるので、こちらの一覧が古いことを理由に
 * 新しいモデルを使えなくしない。
 */
export function isModelName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9.-]{2,63}$/.test(value);
}

/** Live に使えそうなモデルか（ListModels の結果を絞るのに使う）。 */
export function looksLiveCapable(name: string): boolean {
  return name.includes("live") || name.includes("native-audio");
}

/**
 * 使えるモデルの中から、**こちらの並び順で**選ぶ。
 *
 * 「せつぞくを ためす」で拾った一覧の先頭をそのまま採っていたため、
 * Google が返す順しだいで古いモデルが既定になっていた（新しい 3.1 が
 * 使えるのに 2.5 で話していた、という状態が起きる）。
 * 順番を決めるのはこちら側の一覧（`LIVE_TALK_MODELS`）で、
 * そこに1つも無いときだけ、相手の一覧の先頭に従う（知らない新型を締め出さない）。
 */
export function preferredLiveModel(available: readonly string[]): string {
  const wanted = LIVE_TALK_MODELS.find((name) => available.includes(name));
  return wanted ?? available[0] ?? DEFAULT_LIVE_TALK_MODEL;
}

/**
 * 前に 既定だった 名前（新しい ものほど 後ろに 足す）。
 *
 * 先生の 画面（AI指示出し）の「保存」は、2026-09-16 まで 選んで いなくても
 * **その時の 既定**を 端末（前の 鍵 `nexmax.liveModel`）に 書いて いた。たいわは
 * 端末の 名前を 一覧より 先に 使う ので、既定を 3.8 に 上げても、一度 保存した
 * 端末だけ 3.1 で 話し続ける。前の 鍵に 残った 名前は 選んだ ものか ただの 既定か
 * 区別できない ——**前の 鍵の 前の 既定は「選んで いない」と 同じに 扱う**。
 * いまは 選んだ ときだけ 新しい 鍵に 書く ので、ここに 足すのは 前の 鍵の ぶんだけで よい。
 */
const SUPERSEDED_LIVE_DEFAULTS: readonly string[] = ["gemini-3.1-flash-live-preview"];

/** 端末に 残って いた 名前が、前の 既定か（そうなら 一覧の 並びに 任せる）。 */
export function isSupersededLiveDefault(name: string): boolean {
  return SUPERSEDED_LIVE_DEFAULTS.includes(name);
}
