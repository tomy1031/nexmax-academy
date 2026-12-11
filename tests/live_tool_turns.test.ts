import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createToolTurns,
  readToolCalls,
  silentToolResponse,
  type LiveToolCall,
  type StaleReason,
} from "../src/lib/ai/live-tool-turns";

/**
 * AIのみかたの接続で、古いツール呼び出しを次の頼みの答えにしない（要望 #830・2026-12-03）
 *
 * `gemini-4-live` は空の返事のあとに同じ判定をもう一度送ってくることがあった（鍵ありの通し検証で
 * 3回中1回）。カード・朝礼・漢字の言い直しは同じ接続で続けて頼むので、その2回目を次の答えにすると
 * **前の答えの判定が学生に出る**。ここでは届きものを作り物で並べて、取りちがえないことを見る。
 * 本物の Gemini での確かめは `tests/e2e/live-models.ai.spec.ts`（鍵があるときだけ）。
 */

class TestError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function setup(
  overrides: { replyTimeoutMs?: number; drainTimeoutMs?: number; quietMs?: number } = {},
) {
  const sent: string[] = [];
  const responded: string[] = [];
  const stale: { id: string; reason: StaleReason }[] = [];
  const turns = createToolTurns({
    send: (prompt) => sent.push(prompt),
    respond: (calls) => responded.push(...calls.map((call) => call.id)),
    makeError: (reason) => new TestError(reason),
    replyTimeoutMs: overrides.replyTimeoutMs ?? 12_000,
    drainTimeoutMs: overrides.drainTimeoutMs ?? 8_000,
    // 静かな間は、それを見るテストでだけ入れる（ほかは届く順だけを見る）
    quietMs: overrides.quietMs ?? 0,
    onStale: (call, reason) => stale.push({ id: call.id, reason }),
  });
  /** 相手からの届きもの。 */
  const call = (id: string, args: Record<string, unknown>) =>
    turns.onMessage({ toolCall: { functionCalls: [{ id, name: "nihongo_no_mikata", args }] } });
  const done = () => turns.onMessage({ serverContent: { turnComplete: true } });
  const speak = () =>
    turns.onMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AA" } }] } } });
  return { turns, sent, responded, stale, call, done, speak };
}

/** 約束の いまの 状態（終わっていなければ "pending"）。 */
function track<T>(promise: Promise<T>) {
  const state: { value: T | "pending"; error: unknown } = { value: "pending", error: null };
  promise.then(
    (value) => {
      state.value = value;
    },
    (error: unknown) => {
      state.error = error;
    },
  );
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ふだんの 1往復", () => {
  it("送ったあとに届いた呼び出しが、その頼みの答えになる", async () => {
    const { turns, sent, responded, call, done } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目"]);

    call("a", { relevance: "onTopic" });
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });
    // 受け取った呼び出しには返事を返す（返さないと相手が待ちつづける）
    expect(responded).toEqual(["a"]);
    expect(turns.usable()).toBe(true);
  });

  it("言い終わりの合図が答えより先に届いても答えは受け取り、次の頼みはもう一度言い終わりを見てから送る", async () => {
    const { turns, sent, stale, call, done } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    done();
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });

    /*
     * 届く順がゆれたとき、言い終わりを数えるだけだと「もう閉じた」と見て次を送り、
     * 1回目のターンの続きで届いた2回目の呼び出しを、次の答えにしてしまう
     * （2026-12-03 の別の AI によるチェックの指摘 A）。答えのあとは言い終わりを見るまで待つ。
     */
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目"]);
    call("a2", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toBe("pending");
    expect(stale).toEqual([{ id: "a2", reason: "duplicate" }]);

    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目", "2回目"]);
    call("b", { relevance: "offTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ relevance: "offTopic" });
  });

  it("頼みの途中で中身のない言い終わりが1つ多く届いても、答えのターンの言い終わりを待つ", async () => {
    // 指摘 B: ask1 → 余分な言い終わり → 答え → （次を送らない）→ 重複 → 本当の言い終わり
    const { turns, sent, stale, call, done } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    done();
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });

    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    call("a2", { relevance: "onTopic" });
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目", "2回目"]);
    expect(stale).toEqual([{ id: "a2", reason: "duplicate" }]);
    call("b", { relevance: "offTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ relevance: "offTopic" });
  });
});

describe("二重に届いた呼び出しを、次の答えにしない", () => {
  it("同じターンで重ねて届いた2回目は捨て、次の頼みは言い終わってから送る", async () => {
    const { turns, sent, responded, stale, call, done } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });

    // 漢字の言い直しのように、答えを受け取ってすぐ次を頼む
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    // 前のターンがまだ言い終わっていないので、送らない
    expect(sent).toEqual(["1回目"]);

    // 4 Live の二重の呼び出し（前の答えと同じ判定）
    call("a2", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toBe("pending");
    expect(stale).toEqual([{ id: "a2", reason: "duplicate" }]);

    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目", "2回目"]);
    call("b", { relevance: "offTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ relevance: "offTopic" });
    // 捨てた呼び出しにも返事は返す
    expect(responded).toEqual(["a", "a2", "b"]);
  });

  it("言い終わったあと、頼んでいないのに始まったターンの呼び出しは捨て、それが終わるまで次を送らない", async () => {
    const { turns, sent, stale, call, done } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });

    // 空の返事への反応として、相手がもう1ターン話し、同じ判定を呼ぶ
    call("a2", { relevance: "onTopic" });
    expect(stale).toEqual([{ id: "a2", reason: "unrequested" }]);

    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目"]);

    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目", "2回目"]);
    call("b", { relevance: "offTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ relevance: "offTopic" });
  });

  it("頼んでいないのに声で話し出したターンも、言い終わるまで次を送らない", async () => {
    const { turns, sent, call, done, speak } = setup();
    void turns.ask("1回目");
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    done();
    speak();

    void turns.ask("2回目");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目"]);
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目", "2回目"]);
  });

  it("1つの届きものに呼び出しが2つあれば、1つ目だけを答えにし、両方に返事を返す", async () => {
    const { turns, responded, stale } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    turns.onMessage({
      toolCall: {
        functionCalls: [
          { id: "a", name: "nihongo_no_mikata", args: { relevance: "onTopic" } },
          { id: "a2", name: "nihongo_no_mikata", args: { relevance: "onTopic" } },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });
    expect(responded).toEqual(["a", "a2"]);
    expect(stale).toEqual([{ id: "a2", reason: "duplicate" }]);
  });
});

describe("頼みが重なったとき", () => {
  it("前の頼みが答えをもらって言い終わるまで、次の頼みは送らない（答えが入れかわらない）", async () => {
    const { turns, sent, call, done } = setup();
    const first = track(turns.ask("1回目"));
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["1回目"]);

    call("a", { topic: "family" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ topic: "family" });
    expect(sent).toEqual(["1回目"]);

    done();
    await vi.advanceTimersByTimeAsync(0);
    call("b", { topic: "none" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ topic: "none" });
    expect(sent).toEqual(["1回目", "2回目"]);
  });
});

describe("期限と切断", () => {
  it("答えが来ないまま期限が来たら断り、その接続はもう使わない（遅れて届いた答えも使わない）", async () => {
    const { turns, sent, stale, call } = setup({ replyTimeoutMs: 12_000 });
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(first.error).toBeInstanceOf(TestError);
    expect((first.error as TestError).reason).toBe("timeout");
    expect(turns.usable()).toBe(false);

    // 遅れて届いた1回目の答え
    call("late", { relevance: "onTopic" });
    expect(stale).toEqual([{ id: "late", reason: "late" }]);

    // この接続では頼まない（呼ぶ側が張り直す）
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect((second.error as TestError).reason).toBe("timeout");
    expect(sent).toEqual(["1回目"]);
  });

  it("答えのあといつまでも言い終わらなければ、次の頼みを待たずに接続を使わなくする（呼ぶ側が黙って張り直す）", async () => {
    const { turns, sent, call } = setup({ drainTimeoutMs: 8_000 });
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });

    // 時計は答えを受け取った時点で動く（次の頼みが来てからではない＝学生を8秒待たせない）
    await vi.advanceTimersByTimeAsync(7_999);
    expect(turns.usable()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(turns.usable()).toBe(false);

    // この接続に頼んでも送らずに断る
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect((second.error as TestError).reason).toBe("timeout");
    expect(sent).toEqual(["1回目"]);
  });

  it("言い終わりを待っているあいだに期限が来たら、待っていた頼みを送らずに断る", async () => {
    const { turns, sent, call } = setup({ drainTimeoutMs: 8_000 });
    void turns.ask("1回目");
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(3_000);

    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(second.value).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect((second.error as TestError).reason).toBe("timeout");
    expect(sent).toEqual(["1回目"]);
    expect(turns.usable()).toBe(false);
  });

  it("頼んでいないターンで言い終わりが先・呼び出しが後に届いても、ずっと待ちつづけない", async () => {
    // 指摘 C: 前は数が1のまま戻らず、次の頼みが来てから8秒待って断っていた
    const { turns, call, done } = setup({ drainTimeoutMs: 8_000 });
    void turns.ask("1回目");
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    done();
    done();
    call("a2", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(8_000);
    // 閉じない接続は、次の頼みの前に使わなくなっている（呼ぶ側の openJudge が張り直す）
    expect(turns.usable()).toBe(false);
  });

  it("切れたら、待っている頼みも、言い終わりを待っている頼みも、その理由で断る", async () => {
    const { turns, sent, call } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });

    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    turns.close(new TestError("network"));
    await vi.advanceTimersByTimeAsync(0);
    expect((second.error as TestError).reason).toBe("network");
    expect(sent).toEqual(["1回目"]);
    expect(turns.usable()).toBe(false);

    const third = track(turns.ask("3回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect((third.error as TestError).reason).toBe("network");
  });

  it("答えを待っている最中に切れたら、その頼みを断る", async () => {
    const { turns } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    turns.close(new TestError("upstream"));
    await vi.advanceTimersByTimeAsync(0);
    expect((first.error as TestError).reason).toBe("upstream");
  });
});

describe("静かな間と、呼ぶ側の都合", () => {
  it("言い終わったあとも、相手が静かになるのを見てから次を送る（反応のターンと入れちがわない）", async () => {
    const { turns, sent, stale, call, done } = setup({ quietMs: 500 });
    void turns.ask("1回目");
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    done();
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toEqual(["1回目"]);

    // 静かな間のうちに、空の返事への反応のターンが始まった
    call("a2", { relevance: "onTopic" });
    expect(stale).toEqual([{ id: "a2", reason: "unrequested" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual(["1回目"]);

    done();
    await vi.advanceTimersByTimeAsync(499);
    expect(sent).toEqual(["1回目"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(["1回目", "2回目"]);
    call("b", { relevance: "offTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ relevance: "offTopic" });
  });

  it("言い終わりを待つあいだに呼ぶ側が諦めたら送らない（接続はそのまま使える）", async () => {
    const { turns, sent, call, done } = setup();
    void turns.ask("1回目");
    await vi.advanceTimersByTimeAsync(0);
    call("a", { relevance: "onTopic" });
    let gaveUp = false;
    const second = track(turns.ask("2回目", () => !gaveUp));
    await vi.advanceTimersByTimeAsync(0);
    gaveUp = true;
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect((second.error as TestError).reason).toBe("timeout");
    expect(sent).toEqual(["1回目"]);
    expect(turns.usable()).toBe(true);
  });

  it("送る処理が失敗したら、待ちの記録を残さずに断り、期限で接続を壊さない", async () => {
    const sent: string[] = [];
    let broken = true;
    const turns = createToolTurns({
      send: (prompt) => {
        if (broken) throw new Error("socket closed");
        sent.push(prompt);
      },
      respond: () => {},
      makeError: (reason) => new TestError(reason),
      replyTimeoutMs: 12_000,
      drainTimeoutMs: 8_000,
      quietMs: 0,
    });
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect((first.error as TestError).reason).toBe("network");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(turns.usable()).toBe(true);

    broken = false;
    const second = track(turns.ask("2回目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["2回目"]);
    turns.onMessage({
      toolCall: { functionCalls: [{ id: "b", name: "n", args: { relevance: "offTopic" } }] },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toEqual({ relevance: "offTopic" });
  });

  it("引数の無い呼び出しにも返事を返し、答えには使わない", async () => {
    const { turns, responded, call } = setup();
    const first = track(turns.ask("1回目"));
    await vi.advanceTimersByTimeAsync(0);
    turns.onMessage({ toolCall: { functionCalls: [{ id: "empty", name: "nihongo_no_mikata" }] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(responded).toEqual(["empty"]);
    expect(first.value).toBe("pending");
    call("a", { relevance: "onTopic" });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.value).toEqual({ relevance: "onTopic" });
  });
});

describe("空の返事の形", () => {
  it("相手を話し出させない形（SILENT）で、届いた呼び出し全部に返す", () => {
    const calls: LiveToolCall[] = [
      { id: "a", name: "nihongo_no_mikata", args: {} },
      { id: "b", name: "fuda_no_hantei", args: {} },
    ];
    expect(silentToolResponse(calls)).toEqual({
      functionResponses: [
        { id: "a", name: "nihongo_no_mikata", response: { ok: true }, scheduling: "SILENT" },
        { id: "b", name: "fuda_no_hantei", response: { ok: true }, scheduling: "SILENT" },
      ],
    });
  });

  it("呼び出しでない届きものは拾わず、引数の無い呼び出しは引数なしとして拾う（返事を返すため）", () => {
    expect(readToolCalls({ setupComplete: {} })).toEqual([]);
    expect(readToolCalls(null)).toEqual([]);
    expect(
      readToolCalls({
        toolCall: {
          functionCalls: [
            { id: "x", name: "n" },
            { id: "y", name: "n", args: {} },
          ],
        },
      }),
    ).toEqual([
      { id: "x", name: "n", args: null },
      { id: "y", name: "n", args: {} },
    ]);
  });
});
