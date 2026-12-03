import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LIVE_TALK_MODEL,
  isSupersededLiveDefault,
  LIVE_TALK_MODELS,
  LIVE_TEXT_MODELS,
  LIVE_TTS_MODELS,
  preferredLiveModel,
} from "../src/lib/ai/models";
import { getLiveModel, saveLiveModel } from "../src/lib/profile";

/**
 * どのモデルで話すかは、**こちらの並び順**で決める。
 *
 * 「せつぞくを ためす」で拾った一覧の先頭を採っていたため、Google が返す順しだいで
 * 古いモデルが既定になっていた（新しい 3.1 が使えるのに 2.5 で話していた）。
 */
describe("たいわに使うモデルの選び方", () => {
  it("使えるなら、こちらの一覧の いちばん上（＝新しいほう）を選ぶ", () => {
    const available = ["gemini-2.5-flash-live", DEFAULT_LIVE_TALK_MODEL];
    expect(preferredLiveModel(available)).toBe(DEFAULT_LIVE_TALK_MODEL);
    // 相手の一覧の並びが逆でも結果は変わらない
    expect(preferredLiveModel([...available].reverse())).toBe(DEFAULT_LIVE_TALK_MODEL);
  });

  it("既定が使えないときは、こちらの一覧の つぎに新しいものへ落ちる", () => {
    const second = LIVE_TALK_MODELS[1]!;
    expect(preferredLiveModel(["gemini-2.5-flash-live", second])).toBe(second);
  });

  it("こちらの一覧に1つも無いときは、相手の先頭に従う（知らない新型を締め出さない）", () => {
    expect(preferredLiveModel(["gemini-9-future-live"])).toBe("gemini-9-future-live");
  });

  it("使えるものが1つも無ければ 既定を返す（呼ぶ側が空文字を扱わずに済む）", () => {
    expect(preferredLiveModel([])).toBe(DEFAULT_LIVE_TALK_MODEL);
  });
});

/**
 * 4 Live を たいわと 音声づくりの 先頭に する（2026-12-03。前は 3.8・2026-09-16）
 *
 * Live の つなぎは 3つ（たいわ・音声づくり・見かた）あり、一覧も 3つ ある。
 * 先頭が ちがう のは **見かただけ**で、わざと（下の 了承）。
 *
 * このテストの 期待値を 3.8 から 4 に 書き換えるのは tomy さんの 了承ずみ
 *（2026-12-03「書き換えてよい」。控えの 並びは「4 → 3.8 → 3.1」を 選んだ。
 * 「3.8のつぎは3.5のはず」と 聞いて 調べたが、会話に 使える 3.5 の Live は 無かった——
 * 3.5 は 通訳 専用と 文字起こし 専用だけ）。
 * 鍵ありで ためした あと、同じ日に「たいわと 音声づくりを 4 に」を 選んだ——AIの みかたは
 * 4 が 同じ 見かたを 二重に 送る ことが あった ので 3.8 の まま（`src/lib/ai/models.ts`）。
 */
describe("Live の 先頭は 4（AIの みかたは 3.8）", () => {
  it("たいわと 音声づくりは gemini-4-live から ためす", () => {
    expect(LIVE_TALK_MODELS[0]).toBe("gemini-4-live");
    expect(LIVE_TTS_MODELS[0]).toBe("gemini-4-live");
    expect(DEFAULT_LIVE_TALK_MODEL).toBe("gemini-4-live");
  });

  it("AIの みかたは 二重の 見かたへの 守りが 入るまで 3.8 から ためし、4 は 入れない", () => {
    expect(LIVE_TEXT_MODELS[0]).toBe("gemini-3.8-live");
    expect(LIVE_TEXT_MODELS).not.toContain("gemini-4-live");
  });

  it("4 に つながらない 鍵の ために、3.8 → 3.1 の 順で 控えを 残す", () => {
    for (const list of [LIVE_TALK_MODELS, LIVE_TTS_MODELS]) {
      expect(list.slice(0, 3)).toEqual([
        "gemini-4-live",
        "gemini-3.8-live",
        "gemini-3.1-flash-live-preview",
      ]);
    }
    expect(LIVE_TEXT_MODELS.slice(0, 2)).toEqual([
      "gemini-3.8-live",
      "gemini-3.1-flash-live-preview",
    ]);
  });

  it("3.8 に つながらない 鍵の ために、3.1 を 控えとして 残す", () => {
    for (const list of [LIVE_TALK_MODELS, LIVE_TTS_MODELS, LIVE_TEXT_MODELS]) {
      expect(list).toContain("gemini-3.1-flash-live-preview");
    }
  });

  it("使える 一覧に 4 と 3.8 が あれば 4 を 選ぶ", () => {
    expect(preferredLiveModel(["gemini-3.8-live", "gemini-4-live"])).toBe("gemini-4-live");
  });

  it("たいわと 音声づくりは 同じ 並び（片方だけ 古い 名前が 残らない）", () => {
    expect([...LIVE_TTS_MODELS]).toEqual([...LIVE_TALK_MODELS]);
  });

  it("使える 一覧に 3.8 と 3.1 が あれば 3.8 を 選ぶ", () => {
    expect(preferredLiveModel(["gemini-3.1-flash-live-preview", "gemini-3.8-live"])).toBe(
      "gemini-3.8-live",
    );
  });
});

/** localStorage の 代わり（node には 無い）。 */
function stubStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    },
  });
}

describe("端末に 残った 前の 既定は、3.8 より 先に 使わない", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("前の 鍵に「保存」で 残った 3.1 は 選んで いないのと 同じ（一覧の 先頭＝3.8 に なる）", () => {
    expect(isSupersededLiveDefault("gemini-3.1-flash-live-preview")).toBe(true);
    stubStorage({ "nexmax.liveModel": "gemini-3.1-flash-live-preview" });
    expect(getLiveModel()).toBe("");
  });

  it("前の 鍵に 残った ほかの 名前は 先生が 選んだ ものとして 読み継ぐ", () => {
    stubStorage({ "nexmax.liveModel": "gemini-2.5-flash-native-audio-preview-12-2025" });
    expect(getLiveModel()).toBe("gemini-2.5-flash-native-audio-preview-12-2025");
  });

  it("選んで 保存した 名前は、3.1 でも そのまま 使う（3.8 が 使えない 鍵の 逃げ道）", () => {
    for (const chosen of [
      "gemini-3.8-live",
      "gemini-3.1-flash-live-preview",
      "gemini-2.5-flash-native-audio-preview-12-2025",
    ]) {
      stubStorage({ "nexmax.liveModel": "gemini-3.1-flash-live-preview" });
      saveLiveModel(chosen);
      expect(getLiveModel()).toBe(chosen);
    }
  });

  it("選び直したら 前の 鍵は 消える（空に 戻しても 前の 名前が 生き返らない）", () => {
    stubStorage({ "nexmax.liveModel": "gemini-2.5-flash-native-audio-preview-12-2025" });
    saveLiveModel("");
    expect(getLiveModel()).toBe("");
  });

  it("何も 残って いなければ 空（呼ぶ側が 一覧の 先頭を 使う）", () => {
    stubStorage();
    expect(getLiveModel()).toBe("");
    expect(isSupersededLiveDefault("")).toBe(false);
    expect(isSupersededLiveDefault("gemini-3.8-live")).toBe(false);
  });
});
