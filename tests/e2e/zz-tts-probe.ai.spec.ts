import { GoogleGenAI, Modality, type LiveConnectConfig, type Session } from "@google/genai";
import { test } from "@playwright/test";
import { createLiveToken } from "../../src/lib/ai/live-token";
import { SAMPLE_TEXT } from "../../src/lib/audio/live-tts";
import { NARRATOR_INSTRUCTION } from "../../src/lib/audio/narrator";
import { evalKey } from "./eval-key";

/**
 * 一時の 切り分け（PR #827・マージ前に 消す）
 *
 * 4 Live の 音声づくりで、音は 返るのに 文字起こしが 空だった。
 * 1) 文字起こしが 遅れて 届くだけか（turnComplete から 何ミリ秒で 来るか）
 * 2) 音は 書いた 文を 読んで いるか（返事に なって いないか）——4 Live の 音を
 *    3.8 の 聞くだけの つなぎに 聞かせ、聞き取りの 文字で 見る（Gemini は Live だけ）
 */
test.use({ trace: "off", video: "off" });
test.describe.configure({ mode: "default" });

const sleep = (ms: number) => new Promise((wait) => setTimeout(wait, ms));
const IN_RATE = 16_000;
const OUT_RATE = 24_000;
const CHUNK = IN_RATE / 10;

interface Probe {
  readonly session: Session;
  pcm(): Buffer;
  said(): string;
  heard(): string;
  completeAt(): number | null;
  saidAt(): number | null;
  keys(): readonly string[];
  closed(): string | null;
}

async function open(key: string, model: string, config: LiveConnectConfig): Promise<Probe> {
  const minted = await createLiveToken({ apiKey: key });
  const auth = minted.ok ? minted.token : key;
  const chunks: Buffer[] = [];
  let said = "";
  let heard = "";
  let completeAt: number | null = null;
  let saidAt: number | null = null;
  const keys = new Set<string>();
  let closed: string | null = null;
  const ai = new GoogleGenAI({ apiKey: auth, apiVersion: "v1beta" });
  const session = await ai.live.connect({
    model,
    config,
    callbacks: {
      onmessage: (message) => {
        const content = message.serverContent;
        for (const key of Object.keys(content ?? {})) keys.add(key);
        for (const part of content?.modelTurn?.parts ?? []) {
          if (part.inlineData?.data) chunks.push(Buffer.from(part.inlineData.data, "base64"));
        }
        if (content?.outputTranscription?.text) {
          said += content.outputTranscription.text;
          saidAt ??= Date.now();
        }
        if (content?.inputTranscription?.text) heard += content.inputTranscription.text;
        if (content?.turnComplete) completeAt ??= Date.now();
      },
      onclose: (event) => {
        closed ??= `code ${event.code}${event.reason ? ` / ${event.reason}` : ""}`;
      },
    },
  });
  return {
    session,
    pcm: () => Buffer.concat(chunks),
    said: () => said,
    heard: () => heard,
    completeAt: () => completeAt,
    saidAt: () => saidAt,
    keys: () => [...keys],
    closed: () => closed,
  };
}

function to16k(pcm: Buffer): Int16Array {
  const source = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1);
  const out = new Int16Array(Math.floor((source.length * IN_RATE) / OUT_RATE));
  for (let i = 0; i < out.length; i += 1) {
    const at = (i * OUT_RATE) / IN_RATE;
    const low = Math.floor(at);
    const high = Math.min(low + 1, source.length - 1);
    out[i] = Math.round(source[low]! + (source[high]! - source[low]!) * (at - low));
  }
  return out;
}

const TEXTS = [SAMPLE_TEXT, "わかりました。", "あしたの 会議は 何時からですか？"];

test.describe("一時の 切り分け: 4 Live の 読み上げ（鍵が あるときだけ）", () => {
  test.beforeEach(() => {
    test.skip(evalKey() === "", "GEMINI_API_KEY が 無いので とばしました");
    test.setTimeout(240_000);
  });

  test("4 Live の 音を 3.8 に 聞かせて、書いた 文を 読んで いるか 見る", async () => {
    for (const text of TEXTS) {
      await sleep(3_000);
      // src/lib/audio/live-tts.ts と 同じ つなぎ（文字起こしだけ 足す）
      const tts = await open(evalKey(), "gemini-4-live", {
        responseModalities: [Modality.AUDIO],
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: "Schedar" } },
          languageCode: "ja-JP",
        },
        systemInstruction: NARRATOR_INSTRUCTION,
      });
      const sentAt = Date.now();
      tts.session.sendClientContent({ turns: text, turnComplete: true });
      const until = Date.now() + 45_000;
      while (Date.now() < until && tts.completeAt() === null && !tts.closed()) await sleep(100);
      // 文字起こしが 遅れて 来るかを 6秒 見る
      await sleep(6_000);
      tts.session.close();
      const pcm = tts.pcm();
      const seconds = pcm.byteLength / OUT_RATE / 2;
      const complete = tts.completeAt();
      const saidAt = tts.saidAt();
      console.log(
        `[tts-probe] 4 「${text}」 音 ${seconds.toFixed(1)}秒・言い終わり ${complete ? complete - sentAt : "-"}ms・文字起こし「${tts.said().trim()}」（言い終わりから ${saidAt && complete ? saidAt - complete : "-"}ms）・届いた 欄 ${tts.keys().join(",")}・切れ ${tts.closed() ?? "-"}`,
      );
      if (pcm.byteLength === 0) continue;

      await sleep(3_000);
      const ear = await open(evalKey(), "gemini-3.8-live", {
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
      const input = to16k(pcm);
      ear.session.sendRealtimeInput({ activityStart: {} });
      for (let at = 0; at < input.length; at += CHUNK) {
        const chunk = input.subarray(at, at + CHUNK);
        ear.session.sendRealtimeInput({
          audio: {
            data: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64"),
            mimeType: `audio/pcm;rate=${IN_RATE}`,
          },
        });
        await sleep(50);
      }
      ear.session.sendRealtimeInput({ activityEnd: {} });
      await sleep(6_000);
      ear.session.close();
      console.log(`[tts-probe] 3.8 が 聞いた 4 の 音「${ear.heard().trim()}」`);
    }
  });
});
