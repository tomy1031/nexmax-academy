import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GoogleGenAI,
  Modality,
  type LiveConnectConfig,
  type LiveServerMessage,
  type Session,
} from "@google/genai";
import { expect, test } from "@playwright/test";
import {
  DRAIN_TIMEOUT_MS,
  JUDGE_SYSTEM,
  QUIET_MS,
  REPLY_TIMEOUT_MS,
} from "../../src/components/meeting/judge-api";
import { createLiveToken } from "../../src/lib/ai/live-token";
import { createToolTurns, silentToolResponse } from "../../src/lib/ai/live-tool-turns";
import { LIVE_TALK_MODELS, LIVE_TEXT_MODELS, LIVE_TTS_MODELS } from "../../src/lib/ai/models";
import { SAMPLE_TEXT } from "../../src/lib/audio/live-tts";
import { NARRATOR_INSTRUCTION } from "../../src/lib/audio/narrator";
import { ASAKAI_TOOL } from "../../src/lib/meeting/asakai-judge";
import {
  buildJudgePrompt,
  CARD_TOOL,
  isKanaOnly,
  JUDGE_TOOL,
  kanjiOffenders,
  parseJudge,
} from "../../src/lib/meeting/judge";
import { TALK_TOOL } from "../../src/lib/talkgame/judge";
import { evalKey } from "./eval-key";

/**
 * Live の **先頭の モデル**が、うちの つなぎかたを 受け付けるか（鍵が あるときだけ）
 *
 * ## なぜ 要るか（2026-09-16・3.8 Live へ 先頭を 移した とき）
 * 画面の 通し（`judge.ai.spec.ts` など）は **緑でも 先頭の モデルで 通ったとは かぎらない**。
 * 見かた・たいわ・声の つなぎは 開けなければ 黙って 次の 名前へ 落ちる——3.8 が 断っても 3.1 で
 * 緑に なる（2026-09-16 までは たいわと 声が 先頭しか ためさず、断られると 声が 全部 止まって いた。
 * 落ちる 仕組みそのものは `live-fallback.ai.spec.ts` が 見る）。
 * だから ここでは **落ちる 先を 持たずに**、一覧の 先頭へ 直接 つなぐ。
 *
 * 3.8 には 送ると 断られる 設定が ある（`src/lib/ai/models.ts` の 注記）。つなぎの 形は
 * 画面の 実装と 同じに して おく——ここの 形が ずれると、この 検証は 何も 守らない。
 *
 * - ミーティング・対話ゲームの 声 … `use-live-voice.ts`（押して 話す・自動の 区切りを 切る）
 * - たいわ（要件定義 など） ……… `use-live-session.ts`（押して 話す・書いて 送る。2026-09-16 から 🎤 が オンの あいだだけ）
 * - AIの みかた ……………………… `judge-api.ts`（道具で 見かたを 返させる・つなぎを 使い回す。
 *   頼みと 答えの 結びつけは `live-tool-turns.ts` を そのまま 使う）
 * - 音声づくり ……………………… `live-tts.ts`（書いて ある とおりに 読む）
 *
 * 鍵は 学習者と 同じく **短命トークンに 替えて** 使う（作れない 鍵の ときだけ 鍵で 直接）。
 * Gemini は Live しか 叩かない（docs/constraints.md「Gemini は Live だけ」）。
 * 鍵が 通信の 記録に 残らない ように トレースは 切る（`judge.ai.spec.ts` と 同じ）。
 */
test.use({ trace: "off", video: "off" });

/** つなぎを 重ねない（無料枠の Live は 1分あたりの つなぎ数が 少ない）。 */
test.describe.configure({ mode: "default" });

const IN_RATE = 16_000;
const CHUNK = IN_RATE / 10;

/** 学習者の 声の かわり（作り置きの 日本語の 音。24kHz・16bit・1ch）。 */
const VOICE_SAMPLE = join(process.cwd(), "public/audio/meetings/kaisha_matsui/probe-1.wav");

/** 相手役の 決まり（聞き返しの 決まりは docs/constraints.md の 会話練習の 型）。 */
const HOST_SYSTEM = [
  "あなたは 日本の IT会社の 社長です。学生と 日本語で 話します。",
  "学生の 話を ポジティブに 受け止めて、みじかい やさしい 日本語で 返事を します。",
  "聞き取れなかった ときや 分からなかった ときは、分かった ふりを せず 聞き返します。",
].join("\n");

interface ToolCall {
  readonly id?: string;
  readonly name?: string;
  readonly args?: Record<string, unknown>;
}

interface Live {
  readonly session: Session;
  /** 返って きた 声の 長さ（バイト）。 */
  audioBytes(): number;
  /** 返って きた 声（24kHz・16bit・1ch）。別の つなぎに 聞かせて 確かめる ときに 使う。 */
  pcm(): Buffer;
  /** 相手の 発話の 文字起こし。 */
  said(): string;
  /** こちらの 声の 聞き取り。 */
  heard(): string;
  /** 相手が ターンを 言い終えたか。 */
  turnDone(): boolean;
  /** 相手の セリフが 途中で 止められたか（割り込み）。 */
  interrupted(): boolean;
  /** 届いた 順（音の かけら・割り込み・言い終わり）。reset では 消さない。 */
  events(): readonly ("audio" | "interrupted" | "complete")[];
  /** reset から あとに 届いた 道具の 呼び出し。 */
  toolCalls(): readonly ToolCall[];
  /** 切られた 理由（切られて いなければ null）。鍵も トークンも 入らない。 */
  closedWith(): string | null;
  /** つぎの ターンを 見るために 数えなおす。 */
  reset(): void;
  close(): void;
}

const sleep = (ms: number) => new Promise((wait) => setTimeout(wait, ms));

async function openLive(
  key: string,
  model: string,
  config: LiveConnectConfig,
  /** 届いた ものを そのまま 見たい とき（AIの みかたの 守りに 渡す）。 */
  listen?: (message: LiveServerMessage) => void,
): Promise<Live> {
  const minted = await createLiveToken({ apiKey: key });
  const canUseKey =
    !minted.ok && (minted.reason === "tokenRejected" || minted.reason === "invalidRequest");
  if (!minted.ok && !canUseKey) throw new Error(`短命トークンが 作れません（${minted.reason}）`);
  const auth = minted.ok ? minted.token : key;

  let bytes = 0;
  let chunks: Buffer[] = [];
  let said = "";
  let heard = "";
  let done = false;
  let cut = false;
  const events: ("audio" | "interrupted" | "complete")[] = [];
  let calls: ToolCall[] = [];
  let closed: string | null = null;

  const ai = new GoogleGenAI({ apiKey: auth, apiVersion: "v1beta" });
  const connecting = ai.live.connect({
    model,
    config,
    callbacks: {
      onmessage: (message) => {
        listen?.(message);
        const content = message.serverContent;
        for (const part of content?.modelTurn?.parts ?? []) {
          if (!part.inlineData?.data) continue;
          const chunk = Buffer.from(part.inlineData.data, "base64");
          chunks.push(chunk);
          bytes += chunk.length;
          if (events.at(-1) !== "audio") events.push("audio");
        }
        if (content?.interrupted) events.push("interrupted");
        if (content?.outputTranscription?.text) said += content.outputTranscription.text;
        if (content?.inputTranscription?.text) heard += content.inputTranscription.text;
        if (content?.turnComplete) {
          done = true;
          events.push("complete");
        }
        if (content?.interrupted) cut = true;
        for (const call of message.toolCall?.functionCalls ?? []) {
          calls = [...calls, { id: call.id, name: call.name, args: call.args }];
        }
      },
      onerror: () => {
        closed ??= "error";
      },
      onclose: (event) => {
        closed ??= `code ${event.code}${event.reason ? ` / ${event.reason}` : ""}`;
      },
    },
  });
  /*
   * SDK の connect は **したくの 合図（setupComplete）を 待つ**。設定を 断られると
   * 合図が 来ないまま 待ちつづける ので、ここで 期限を 切って 断られた 理由を 出す。
   */
  const session = await Promise.race([
    connecting,
    sleep(20_000).then(() => {
      throw new Error(`${model} に つながりません（${closed ?? "したくの 合図が 来ない"}）`);
    }),
  ]);

  return {
    session,
    audioBytes: () => bytes,
    pcm: () => Buffer.concat(chunks),
    said: () => said,
    heard: () => heard,
    turnDone: () => done,
    interrupted: () => cut,
    events: () => events,
    toolCalls: () => calls,
    closedWith: () => closed,
    reset: () => {
      bytes = 0;
      chunks = [];
      said = "";
      heard = "";
      done = false;
      cut = false;
      calls = [];
    },
    close: () => {
      try {
        session.close();
      } catch {
        // もう 閉じて いる
      }
    },
  };
}

/** 条件が そろうまで 待つ。先に 切られたら その 理由で 落とす（待ち続けない）。 */
async function waitFor(live: Live, what: string, check: () => boolean, ms = 45_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return;
    const closed = live.closedWith();
    if (closed) throw new Error(`${what} の 前に 切られました（${closed}）`);
    await sleep(100);
  }
  throw new Error(`${what} が ${ms / 1000}秒 待っても 来ません`);
}

/** WAV（24kHz）→ 16kHz の PCM。マイクの 送り方（`audio/pcm;rate=16000`）に そろえる。 */
function voiceSampleAt16k(): Int16Array {
  const wav = readFileSync(VOICE_SAMPLE);
  const rate = wav.readUInt32LE(24);
  const source = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) >> 1);
  const out = new Int16Array(Math.floor((source.length * IN_RATE) / rate));
  for (let i = 0; i < out.length; i += 1) {
    const at = (i * rate) / IN_RATE;
    const low = Math.floor(at);
    const high = Math.min(low + 1, source.length - 1);
    out[i] = Math.round(source[low]! + (source[high]! - source[low]!) * (at - low));
  }
  return out;
}

/** Live が 返した 声（24kHz の PCM）→ 16kHz。別の つなぎに マイクの 声と して 聞かせる。 */
function liveVoiceAt16k(pcm: Buffer): Int16Array {
  const rate = 24_000;
  const source = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1);
  const out = new Int16Array(Math.floor((source.length * IN_RATE) / rate));
  for (let i = 0; i < out.length; i += 1) {
    const at = (i * rate) / IN_RATE;
    const low = Math.floor(at);
    const high = Math.min(low + 1, source.length - 1);
    out[i] = Math.round(source[low]! + (source[high]! - source[low]!) * (at - low));
  }
  return out;
}

/** マイクと 同じ 大きさ（0.1秒ずつ）で 流す。 */
async function streamPcm(live: Live, pcm: Int16Array) {
  for (let at = 0; at < pcm.length; at += CHUNK) {
    const chunk = pcm.subarray(at, at + CHUNK);
    live.session.sendRealtimeInput({
      audio: {
        data: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64"),
        mimeType: `audio/pcm;rate=${IN_RATE}`,
      },
    });
    await sleep(50);
  }
}

/** 押して 話す 1回（`use-live-voice.ts` の startTalking → 音 → stopTalking）。 */
async function pushToTalk(live: Live, pcm: Int16Array) {
  live.session.sendRealtimeInput({ activityStart: {} });
  await streamPcm(live, pcm);
  live.session.sendRealtimeInput({ activityEnd: {} });
}

/** 文字起こしの ならし（空白・句読点・記号を 落とす）。 */
const plain = (text: string) => text.replace(/[\s、。，．,.!?！？「」…ー]/g, "");

test.describe("Live の 先頭の モデル（鍵が あるときだけ）", () => {
  test.beforeEach(async () => {
    test.skip(evalKey() === "", "GEMINI_API_KEY が 無いので とばしました");
    test.setTimeout(150_000);
    // 前の テストの つなぎと 間を あける（1分あたりの つなぎ数）
    await sleep(3_000);
  });

  test(`ミーティングの 声: ${LIVE_TALK_MODELS[0]} が 合図・押して 話す・聞き取りにくい 声に 返す`, async () => {
    const model = LIVE_TALK_MODELS[0];
    const live = await openLive(evalKey(), model, {
      responseModalities: [Modality.AUDIO],
      systemInstruction: HOST_SYSTEM,
      inputAudioTranscription: { languageCodes: ["ja-JP"] },
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      speechConfig: {
        languageCode: "ja-JP",
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Schedar" } },
      },
    });
    try {
      // 1) つないだ 直後の 合図（文字・role 付き）に 声で 返す
      live.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text: "こんにちは。" }] }],
        turnComplete: true,
      });
      await waitFor(live, "合図への 声の 返事", () => live.audioBytes() > 0 && live.turnDone());
      console.log(`[live-models] voice ${model} 合図 → 「${live.said().trim()}」`);

      // 2) 押して 話す（activityStart → 音 → activityEnd）
      live.reset();
      const pcm = voiceSampleAt16k();
      await pushToTalk(live, pcm);
      await waitFor(
        live,
        "押して 話した ことへの 声の 返事",
        () => live.audioBytes() > 0 && live.turnDone(),
      );
      console.log(
        `[live-models] voice ${model} 聞き取り「${live.heard().trim()}」 → 「${live.said().trim()}」`,
      );
      expect(live.heard().trim(), "こちらの 声が 聞き取られて いない").not.toBe("");

      /*
       * 3) 聞き取りにくい 声（0.4秒の かけら）でも **黙らない**。
       * 3.8 は 先回りの 声（proactive audio）が 常に 有効で、関係ない と 見た 入力には
       * 返事を しない ことが ある。ミーティングは 相手の 返事で 聞き取りを 確定する ので、
       * ここで 黙られると 学習者の 画面が 止まる（検収 2026-09-16 の 指摘）。
       */
      live.reset();
      const middle = Math.floor(pcm.length / 2);
      await pushToTalk(live, pcm.subarray(middle - IN_RATE * 0.2, middle + IN_RATE * 0.2));
      await waitFor(
        live,
        "聞き取りにくい 声への 返事（黙った）",
        () => live.audioBytes() > 0 && live.turnDone(),
        30_000,
      );
      console.log(
        `[live-models] voice ${model} かけら「${live.heard().trim()}」 → 「${live.said().trim()}」`,
      );
      expect(live.closedWith()).toBeNull();
    } finally {
      live.close();
    }
  });

  test(`たいわ: ${LIVE_TALK_MODELS[0]} が 書いて 送る・話し中に 送る・押して 話すに 返す`, async () => {
    const model = LIVE_TALK_MODELS[0];
    // `use-live-session.ts` と 同じ 形（2026-09-16 から 自動の 区切りを 切る）
    const live = await openLive(evalKey(), model, {
      responseModalities: [Modality.AUDIO],
      systemInstruction: HOST_SYSTEM,
      inputAudioTranscription: { languageCodes: ["ja-JP"] },
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      speechConfig: {
        languageCode: "ja-JP",
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Schedar" } },
      },
    });
    try {
      // 1) 書いて 送る（send は 文字列の turns）
      live.session.sendClientContent({
        turns: "はじめまして。アプリの ことを 聞きに きました。",
        turnComplete: true,
      });
      await waitFor(live, "書いて 送った ことへの 声の 返事", () => live.audioBytes() > 0);

      /*
       * 2) 相手が 話して いる 最中に もう 一度 送る。3.8 は 生成を 止める（割り込み）。
       * 止まる かどうかは 1つ目の 返事の 長さ しだいなので **記録だけ** する。
       * 2つ目の 返事は「1つ目の 区切り（言い終わり か 割り込み）の あとの 音 → 言い終わり」で 見る。
       */
      const sentAt = live.events().length;
      const firstDone = live.events().includes("complete");
      live.session.sendClientContent({ turns: "よさんは いくらですか。", turnComplete: true });
      await waitFor(live, "話し中に 送った ことへの 返事", () => {
        const after = live.events().slice(sentAt);
        const edge = firstDone
          ? -1
          : after.findIndex((event) => event === "interrupted" || event === "complete");
        if (!firstDone && edge < 0) return false;
        const sound = after.indexOf("audio", edge + 1);
        return sound >= 0 && after.indexOf("complete", sound + 1) >= 0;
      });
      console.log(
        `[live-models] taiwa ${model} 話し中に 送る（1つ目が 先に 終わって いた ${firstDone}・割り込み ${live.interrupted()}）→ ${live.events().slice(sentAt).join(",")}`,
      );

      // 3) 押して 話す（🎤 オン → 音 → 🎤 オフ）
      await sleep(1_000);
      live.reset();
      await pushToTalk(live, voiceSampleAt16k());
      await waitFor(
        live,
        "押して 話した ことへの 声の 返事",
        () => live.audioBytes() > 0 && live.turnDone(),
      );
      console.log(
        `[live-models] taiwa ${model} 聞き取り「${live.heard().trim()}」 → 「${live.said().trim()}」`,
      );
      expect(live.heard().trim(), "こちらの 声が 聞き取られて いない").not.toBe("");
      expect(live.closedWith()).toBeNull();
    } finally {
      live.close();
    }
  });

  /*
   * 朝礼・夕礼の 声（`asakai-session.tsx` の LISTEN_ONLY）。相手に **何も 言わせない**
   * つなぎで、学習者の 聞き取りだけが 返るか（2026-09-18「マイクが うまく 動かない」の 切り分け）。
   *
   * ほかの 声の 検証は **相手が 返事を する** 形だけ だった。3.8 は 先回りの 声が 常に 有効で、
   * 返事を しない と 決めた ターンの 聞き取りが 来ないと、朝礼では **話しても 何も 起きない**。
   * 先頭（3.8）と 控え（3.1）の 両方を 見て、ちがいを 記録に 残す。
   */
  for (const model of LIVE_TALK_MODELS.slice(0, 2)) {
    test(`朝礼の 聞くだけ: ${model} が 返事を せずに 聞き取りを 返す`, async () => {
      const live = await openLive(evalKey(), model, {
        responseModalities: [Modality.AUDIO],
        // asakai-session.tsx の LISTEN_ONLY と 同じ 文（ずれたら ここも 直す）
        systemInstruction: [
          "あなたは 朝礼の 司会の となりで 聞いて いる 係です。",
          "学生が 話し終わったら、**何も 言いません**。声でも 文字でも 返事を しません。",
          "しつもんも しません。あいづちも 打ちません。ただ 聞くだけです。",
          "つぎに 何を 聞くかは 画面が 決めます。",
        ].join("\n"),
        inputAudioTranscription: { languageCodes: ["ja-JP"] },
        outputAudioTranscription: {},
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        speechConfig: { languageCode: "ja-JP" },
      });
      try {
        const results: string[] = [];
        // 2回 押して 話す（1回目だけ 聞き取れる、を 見のがさない）
        for (const round of [1, 2]) {
          live.reset();
          await pushToTalk(live, voiceSampleAt16k());
          const endedAt = Date.now();
          let firstHeardMs: number | null = null;
          const until = endedAt + 15_000;
          while (Date.now() < until && !live.closedWith()) {
            if (firstHeardMs === null && live.heard().trim()) firstHeardMs = Date.now() - endedAt;
            // 聞き取りが 来て から 2秒 静かなら 終わり（画面の FLUSH_AFTER_MS より 長め）
            if (firstHeardMs !== null && Date.now() - endedAt > firstHeardMs + 2_000) break;
            await sleep(100);
          }
          const line = `${round}回目 聞き取り「${live.heard().trim()}」（指を はなして ${firstHeardMs ?? "-"}ms）・返事の 声 ${live.audioBytes()}B「${live.said().trim()}」・言い終わり ${live.turnDone()}`;
          results.push(line);
          console.log(`[live-models] listen-only ${model} ${line}`);
          expect.soft(live.heard().trim(), `${round}回目の 聞き取りが 来ない`).not.toBe("");
          await sleep(1_000);
        }
        expect(live.closedWith(), results.join(" / ")).toBeNull();
      } finally {
        live.close();
      }
    });
  }

  /*
   * AIの みかた: 同じ つなぎで 続けて 2回 頼んでも 答えを 混ぜない
   *
   * 2026-12-03、4 は **空の 返事の あとに 同じ 見かたを もう 一度 送って きた**（3回中1回）。
   * 画面は 同じ つなぎで 続けて 頼む（カード・朝礼・漢字の 言い直し）ので、その 2回目を
   * 次の 答えに すると 前の 答えの 判定が 学生に 出る。そこで 画面には 古い 呼び出しを
   * 捨てる 守り（`src/lib/ai/live-tool-turns.ts`）を 入れた。ここでは **画面と 同じ 守りを
   * 通して**、本物の モデルで 混ざらない ことを 見る。
   *
   * 前は「空の 返事の あとに もう 一度 呼ばれたら 失敗」だった。守りが 入ったので、
   * よけいな 呼び出しは 失敗に せず 記録に 残し、失敗の 条件は「2回目の 判定に 1回目の
   * 判定が 混ざる」に した。4 だけで なく 控えの 3.8・3.1 でも 見る。
   * この 書き換えは tomy さんの 了承ずみ（2026-12-03「書き換えてよい」・要望 #830）。
   */
  for (const model of LIVE_TEXT_MODELS.slice(0, 3)) {
    test(`AIの みかた: ${model} が 同じ つなぎで 続けて 頼んでも 答えを 混ぜない`, async () => {
      const started = Date.now();
      /** 届いた 順（呼び出し・声・言い終わり）。4 の 二重の 呼び出しが どこで 来るかを 残す。 */
      const timeline: string[] = [];
      const stale: string[] = [];
      let session: Session | null = null;
      // 画面（judge-api.ts の openSession）と 同じ 守り・同じ 空の 返事・同じ 上限
      const turns = createToolTurns({
        send: (prompt) =>
          session?.sendClientContent({
            turns: [{ role: "user", parts: [{ text: prompt }] }],
            turnComplete: true,
          }),
        respond: (calls) => session?.sendToolResponse(silentToolResponse(calls) as never),
        makeError: (reason) => new Error(`AIの みかたの 頼みが 終わらない（${reason}）`),
        replyTimeoutMs: REPLY_TIMEOUT_MS,
        drainTimeoutMs: DRAIN_TIMEOUT_MS,
        quietMs: QUIET_MS,
        onStale: (call, reason) => stale.push(`${reason}:${String(call.args?.relevance)}`),
      });
      const live = await openLive(
        evalKey(),
        model,
        {
          responseModalities: [Modality.AUDIO],
          systemInstruction: JUDGE_SYSTEM,
          tools: [JUDGE_TOOL] as never,
          temperature: 0.4,
        },
        (message) => {
          const at = `${Date.now() - started}ms`;
          const calls = message.toolCall?.functionCalls ?? [];
          if (calls.length > 0) timeline.push(`${at} 呼び出し×${calls.length}`);
          if (message.serverContent?.modelTurn?.parts?.length && !timeline.at(-1)?.endsWith("声")) {
            timeline.push(`${at} 声`);
          }
          if (message.serverContent?.turnComplete) timeline.push(`${at} 言い終わり`);
          turns.onMessage(message);
        },
      );
      session = live.session;
      const prompt = (utterance: string) =>
        buildJudgePrompt({
          ask: "しゅっしんは どこですか。",
          hint: "わたしは ◯◯から きました。",
          keywords: [],
          judgePrompt: "",
          hostName: "ヘンディ",
          learnerName: "ソック",
          utterance,
          attempt: 1,
        });

      try {
        /*
         * かみ合う 答えと かみ合わない 答えを 交互に、**受け取って すぐ 次を** 頼む
         *（漢字の 言い直しと 同じ 間合い。言い終わりと 静かな 間は 守りが 待つ）。
         * 4 の 二重の 呼び出しは 3回に 1回 ほど なので、1往復だけでは 来ないまま 通って
         * しまう（2026-12-03 の 別の AI による チェックの 指摘）。同じ つなぎで 3往復 する。
         * 前の 答えが 次の 答えに なると、onTopic と offTopic が 入れかわって 見える。
         */
        const rounds = [
          { utterance: "わたしは プノンペンから きました。", onTopic: true },
          { utterance: "うるさいです。", onTopic: false },
          { utterance: "わたしは シェムリアップから きました。", onTopic: true },
          { utterance: "きょうは あめです。", onTopic: false },
          { utterance: "わたしは バッタンバンから きました。", onTopic: true },
          { utterance: "ねこが すきです。", onTopic: false },
        ];
        const answers: Record<string, unknown>[] = [];
        for (const [index, round] of rounds.entries()) {
          answers.push(await turns.ask(prompt(round.utterance)));
          timeline.push(`${Date.now() - started}ms ${index + 1}回目を 受け取った`);
        }
        // 遅れて 届く 呼び出しも 記録に 残す（前は ここで 6秒 待って 数えて いた）
        await sleep(6_000);
        for (const [index, answer] of answers.entries()) {
          console.log(`[live-models] judge ${model} ${index + 1}回目 → ${JSON.stringify(answer)}`);
        }
        console.log(
          `[live-models] judge ${model} 流れ: ${timeline.join(" / ")}・捨てた 呼び出し ${stale.length}（${stale.join(", ") || "なし"}）`,
        );
        for (const [index, round] of rounds.entries()) {
          const answer = answers[index]!;
          expect(
            parseJudge(answer, 1),
            `${index + 1}回目の 見かたの 形が 受け口（zod）を 通らない`,
          ).not.toBeNull();
          if (round.onTopic) {
            expect(answer.relevance, `${index + 1}回目に 前の 見かたが 返った`).toBe("onTopic");
          } else {
            expect(answer.relevance, `${index + 1}回目に 前の 見かたが 返った`).not.toBe("onTopic");
          }
        }
        // 空の 返事（SILENT）の 形を 断られて いない
        expect(live.closedWith(), "空の 返事の 形を 断られた").toBeNull();
      } finally {
        turns.close(new Error("closed"));
        live.close();
      }
    });
  }

  /*
   * AIの みかた: ミーティングと 同じ 頼み（漢字の 言い直しまで）に 期限内に 答える
   *
   * 2026-12-03、要望 #830 の PR で、画面の 通し（judge.ai.spec.ts）だけが 4 で
   * 「みかたが 返らない（reason=timeout）」に なった（3.8 の ころは 毎回 通って いた）。
   * 上の 混ぜない 検査は 地名の 答えで、漢字の 言い直し（2回目の 頼み）が 起きない。
   * 画面と 同じ 教材（会社の ほうこく ミーティングの 1問目）・同じ 答え
   *（「2018年に できました。」）・同じ 言い直しの 手順で、**どこで 止まるか**を 残す。
   * 画面は 問いごとに つなぎを 張り直すので、ここも 1回ごとに つなぎ直す。
   */
  for (const model of LIVE_TEXT_MODELS.slice(0, 3)) {
    test(`AIの みかた: ${model} が ミーティングと 同じ 頼み（漢字の 言い直しまで）に 期限内に 答える`, async () => {
      test.setTimeout(150_000);
      const meeting = JSON.parse(
        readFileSync(join(process.cwd(), "content/meetings/kaisha_houkoku_meeting.json"), "utf8"),
      ) as {
        host: { name: string };
        judgePrompt?: string;
        questions: { ask: string; hint: string; keywords: string[] }[];
      };
      const first = meeting.questions[0]!;
      const context = {
        ask: first.ask,
        hint: first.hint,
        keywords: first.keywords,
        judgePrompt: meeting.judgePrompt ?? "",
        hostName: meeting.host.name,
        learnerName: "ソック",
        utterance: "2018年に できました。",
        attempt: 1,
      };
      const results: string[] = [];
      let failed = 0;
      for (let trial = 1; trial <= 3; trial += 1) {
        const started = Date.now();
        const timeline: string[] = [];
        let session: Session | null = null;
        const turns = createToolTurns({
          send: (prompt) =>
            session?.sendClientContent({
              turns: [{ role: "user", parts: [{ text: prompt }] }],
              turnComplete: true,
            }),
          respond: (calls) => session?.sendToolResponse(silentToolResponse(calls) as never),
          makeError: (reason) => new Error(reason),
          replyTimeoutMs: REPLY_TIMEOUT_MS,
          drainTimeoutMs: DRAIN_TIMEOUT_MS,
          quietMs: QUIET_MS,
          onStale: (call, reason) =>
            timeline.push(
              `${Date.now() - started}ms 捨てた(${reason}:${String(call.args?.relevance)})`,
            ),
        });
        const live = await openLive(
          evalKey(),
          model,
          {
            // 画面（judge-api.ts の openSession）と 同じ 設定（字幕も 付けない）
            responseModalities: [Modality.AUDIO],
            systemInstruction: JUDGE_SYSTEM,
            tools: [JUDGE_TOOL] as never,
            temperature: 0.4,
          },
          (message) => {
            const at = `${Date.now() - started}ms`;
            const calls = message.toolCall?.functionCalls ?? [];
            if (calls.length > 0) {
              timeline.push(
                `${at} 呼び出し×${calls.length}(${calls.map((c) => String(c.args?.relevance)).join(",")})`,
              );
            }
            const content = message.serverContent;
            if (content?.modelTurn?.parts?.length && !timeline.at(-1)?.endsWith("声")) {
              timeline.push(`${at} 声`);
            }
            if (content?.outputTranscription?.text) {
              timeline.push(`${at} 字幕「${content.outputTranscription.text}」`);
            }
            if (content?.interrupted) timeline.push(`${at} 割り込み`);
            if (content?.turnComplete) timeline.push(`${at} 言い終わり`);
            turns.onMessage(message);
          },
        );
        session = live.session;
        let outcome = "";
        try {
          const raw = await turns.ask(buildJudgePrompt(context));
          timeline.push(`${Date.now() - started}ms 1回目を 受け取った`);
          let judge = parseJudge(raw, 1);
          if (judge && !isKanaOnly(judge)) {
            timeline.push(`漢字: ${kanjiOffenders(judge).join("・")}`);
            judge = parseJudge(await turns.ask(buildJudgePrompt(context, true)), 1);
            timeline.push(`${Date.now() - started}ms 言い直しを 受け取った`);
          }
          outcome = !judge
            ? "形が ちがう"
            : isKanaOnly(judge)
              ? `ok ${judge.relevance}`
              : "漢字が 残った";
        } catch (error) {
          failed += 1;
          outcome = `止まった（${error instanceof Error ? error.message : String(error)}）`;
        } finally {
          // 遅れて 届く ものも 残す
          await sleep(3_000);
          turns.close(new Error("closed"));
          live.close();
        }
        results.push(
          `${trial}回目 ${outcome}: ${timeline.join(" / ")}・切断 ${live.closedWith() ?? "なし"}`,
        );
      }
      for (const line of results) console.log(`[live-models] judge-meeting ${model} ${line}`);
      expect(failed, results.join("\n")).toBe(0);
    });
  }

  test(`道具の 形: ${LIVE_TEXT_MODELS[0]} が 見かた・札・対話・朝礼の 4つを 受け付ける`, async () => {
    const model = LIVE_TEXT_MODELS[0];
    const tools: readonly { functionDeclarations: readonly unknown[] }[] = [
      JUDGE_TOOL,
      CARD_TOOL,
      TALK_TOOL,
      ASAKAI_TOOL,
    ];
    // 形の 受け付けだけを 見る ので、1本の つなぎに まとめる（つなぎ数を 増やさない）
    const live = await openLive(evalKey(), model, {
      responseModalities: [Modality.AUDIO],
      systemInstruction: JUDGE_SYSTEM,
      tools: [
        { functionDeclarations: tools.flatMap((tool) => tool.functionDeclarations) },
      ] as never,
      temperature: 0,
    });
    try {
      await sleep(2_000);
      console.log(
        `[live-models] tools ${model} 受け付け（${live.closedWith() ?? "切られていない"}）`,
      );
      expect(live.closedWith(), "道具の 形を 断られた").toBeNull();
    } finally {
      live.close();
    }
  });

  test(`音声づくり: ${LIVE_TTS_MODELS[0]} が 書いて ある 文を 答えずに 読む`, async () => {
    const model = LIVE_TTS_MODELS[0];
    const live = await openLive(evalKey(), model, {
      responseModalities: [Modality.AUDIO],
      outputAudioTranscription: {},
      systemInstruction: NARRATOR_INSTRUCTION,
      speechConfig: {
        languageCode: "ja-JP",
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Schedar" } },
      },
    });
    try {
      live.session.sendClientContent({ turns: SAMPLE_TEXT, turnComplete: true });
      await waitFor(live, "読み上げの 声", () => live.audioBytes() > 0 && live.turnDone());
      // 文字起こしの さいごの ひときれは turnComplete の あとに 届く ことが ある
      await sleep(700);
      const seconds = live.audioBytes() / 24_000 / 2;
      let said = plain(live.said());
      console.log(`[live-models] tts ${model} ${seconds.toFixed(1)}秒 「${live.said().trim()}」`);
      expect(seconds, "読み上げに しては 短すぎる").toBeGreaterThan(1.5);
      /*
       * 4 Live は 読み上げの とき **自分の 声の 文字起こしを 返さない**（2026-12-03。
       * 6秒 待っても 1字も 来ない。会話の ときは 返す）。そのときは 作った 声を
       * **別の モデルの 聞くだけの つなぎ**に 聞かせて、何と 言って いるかを 文字に する
       *（自分の 声を 自分で 書き起こすより きびしい。Gemini は Live だけ）。
       * この 書き換えは tomy さんの 了承ずみ（2026-12-03「たいわと音声づくりを 4 に」——
       * 「音声づくりの 確認テストは 4 の 音を 別の Live に 聞かせて 確かめる 形に 書き換える」を 選んだ）。
       */
      if (said === "") {
        const earModel = LIVE_TALK_MODELS.find((name) => name !== model) ?? model;
        await sleep(3_000);
        const ear = await openLive(evalKey(), earModel, {
          responseModalities: [Modality.AUDIO],
          systemInstruction: [
            "あなたは 朝礼の 司会の となりで 聞いて いる 係です。",
            "学生が 話し終わったら、**何も 言いません**。声でも 文字でも 返事を しません。",
            "しつもんも しません。あいづちも 打ちません。ただ 聞くだけです。",
          ].join("\n"),
          inputAudioTranscription: { languageCodes: ["ja-JP"] },
          realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
          speechConfig: { languageCode: "ja-JP" },
        });
        try {
          await pushToTalk(ear, liveVoiceAt16k(live.pcm()));
          const endedAt = Date.now();
          let firstHeardMs: number | null = null;
          while (Date.now() - endedAt < 15_000 && !ear.closedWith()) {
            if (firstHeardMs === null && ear.heard().trim()) firstHeardMs = Date.now() - endedAt;
            if (firstHeardMs !== null && Date.now() - endedAt > firstHeardMs + 2_000) break;
            await sleep(100);
          }
          said = plain(ear.heard());
          console.log(
            `[live-models] tts ${model} の 声を ${earModel} が 聞いた「${ear.heard().trim()}」`,
          );
        } finally {
          ear.close();
        }
      }
      // あいさつを 返されても 通らない ように、**文の 後ろ半分**が 読まれて いるかを 見る
      expect(said, "「よていを つたえます」を 読んで いない").toMatch(/(よてい|予定)/);
      expect(said, "「よていを つたえます」を 読んで いない").toMatch(/(つたえ|伝え)/);
    } finally {
      live.close();
    }
  });
});
