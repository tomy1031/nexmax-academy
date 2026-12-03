/**
 * Live のツール呼び出しを「頼んだ1件の答え」に結びつける（要望 #830・2026-12-03）
 *
 * AIのみかた（`src/components/meeting/judge-api.ts`）は、判定専用の接続にツールを持たせ、
 * 届いたツール呼び出しの引数を判定として受け取る。カード・朝礼・漢字の言い直しなどは
 * **同じ接続で続けて頼む**ので、前の頼みの呼び出しが遅れて届くと、それを次の頼みの答えと
 * 取りちがえ、**前の答えの判定が学生に出る**（必ず守るルールの1「結果をぼかさない」の逆で、
 * まちがった判定を言い切ってしまう）。
 *
 * ## 起きたこと
 * `gemini-4-live` は、空の返事（sendToolResponse）のあとに同じ判定をもう一度送ってきた
 * （2026-12-03 の鍵ありの通し検証で3回中1回）。前は「届いた呼び出し＝いま待っている1件の答え」
 * だったので、この2回目が次の頼みの答えになりえた。
 *
 * ## 守り（2つ）
 * 1. **空の返事を SILENT で返す**（`silentToolResponse`）。既定（WHEN_IDLE）の返事は
 *    「結果を受けて何か言って」の合図にもなり、相手は返事のためにもう1ターン話し、そこで
 *    同じツールをもう一度呼ぶことがある。SILENT は「会話に足すだけで、話し出させない」。
 *    非同期（NON_BLOCKING）の呼び出しにだけ効き、それ以外では無視される（SDK の型の説明）。
 * 2. **相手のターンが言い終わるまで、次の頼みを送らない**（このファイルの `createToolTurns`）。
 *    - 頼みを送ると、相手のターンが1つ始まる。言い終わり（`turnComplete`）で閉じる
 *    - 答えに使うのは、**送ったあとに届いた最初の1件だけ**。同じターンで重ねて届いたもの、
 *      頼んでいないのに始まったターン（返事への反応など）で届いたものは、空の返事だけ返して捨てる
 *    - 次の頼みは、開いているターンが全部閉じてから送る。閉じないまま `drainTimeoutMs` を
 *      過ぎたら、その接続は使わない（`usable()` が false。呼ぶ側が張り直す）。
 *      遅れた呼び出しがまだ来るかもしれない接続で頼むより、張り直しの数秒を払うほうがよい
 *
 * 頼みは1件ずつ順に送る（重なったら前の頼みが終わるのを待つ）。前は「待っている1件」の
 * 置き場が1つしかなく、重なると前の頼みの答えが行き場を失っていた。
 *
 * 画面の実装と鍵ありの通し検証（`tests/e2e/live-models.ai.spec.ts`）は、同じこのファイルを使う。
 * 形がずれると、通し検証は何も守らない。
 */

/** 届いたツール呼び出し（使う所だけ）。 */
export interface LiveToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/**
 * 捨てた呼び出しの理由（記録用）。
 * - duplicate … 答えをもう受け取ったターンで、重ねて届いた
 * - unrequested … 頼んでいないのに始まったターン（空の返事への反応など）で届いた
 * - late … 期限を過ぎてから届いた（その接続はもう使わない）
 */
export type StaleReason = "duplicate" | "unrequested" | "late";

export interface ToolTurnsOptions {
  /** 頼みの文を送る。 */
  readonly send: (prompt: string) => void;
  /** 届いた呼び出しに空の返事を返す（返さないと相手が待ちつづける）。 */
  readonly respond: (calls: readonly LiveToolCall[]) => void;
  /** 失敗の形（呼ぶ側のエラーの型にそろえる）。 */
  readonly makeError: (reason: "timeout" | "network") => Error;
  /** 送ってから答えが届くまでの上限。過ぎたら接続は使わない。 */
  readonly replyTimeoutMs: number;
  /** 前のターンが言い終わるのを待つ上限。過ぎたら接続は使わない。 */
  readonly drainTimeoutMs: number;
  /** 捨てた呼び出しの記録（`?debug=1`）。 */
  readonly onStale?: (call: LiveToolCall, reason: StaleReason) => void;
}

export interface ToolTurns {
  /** 届いたものを全部ここへ渡す（判定に関係ないものは見ない）。 */
  readonly onMessage: (message: unknown) => void;
  /** 1件頼んで、その答え（ツールの引数）を受け取る。 */
  readonly ask: (prompt: string) => Promise<Record<string, unknown>>;
  /** 切れた。待っている頼みを落とし、以後の頼みはすぐ断る。 */
  readonly close: (error: Error) => void;
  /** まだ頼んでよい接続か（答えが来ないまま期限が来た・言い終わらない接続は使わない）。 */
  readonly usable: () => boolean;
}

interface Waiting {
  readonly resolve: (args: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
}

export function createToolTurns(options: ToolTurnsOptions): ToolTurns {
  let closedWith: Error | null = null;
  /** 期限切れで、遅れた呼び出しがまだ来るかもしれない接続。 */
  let stuck = false;
  /** まだ言い終わっていない相手のターンの数（頼んだぶん＋頼んでいないのに始まったぶん）。 */
  let openTurns = 0;
  /** 送ったあと、まだ答えをもらっていない頼み。 */
  let waiting: Waiting | null = null;
  /** 言い終わりを待っている次の頼み。 */
  let onDrained: (() => void) | null = null;
  /** 頼みを1件ずつ流す列。 */
  let lane: Promise<unknown> = Promise.resolve();

  const drained = () => {
    if (openTurns > 0) return;
    const next = onDrained;
    onDrained = null;
    next?.();
  };

  const onMessage = (message: unknown) => {
    if (closedWith) return;
    const calls = readToolCalls(message);
    if (calls.length > 0) {
      options.respond(calls);
      for (const call of calls) {
        const answer = waiting;
        if (answer) {
          waiting = null;
          answer.resolve(call.args);
          continue;
        }
        options.onStale?.(call, stuck ? "late" : openTurns > 0 ? "duplicate" : "unrequested");
        // 頼んでいないのにターンが始まっていた（返事への反応など）。言い終わるまで次を送らない
        if (openTurns === 0) openTurns = 1;
      }
    }
    const content = serverContentOf(message);
    if (!content) return;
    if (openTurns === 0 && hasModelOutput(content)) openTurns = 1;
    if (content.turnComplete === true) {
      openTurns = Math.max(0, openTurns - 1);
      drained();
    }
  };

  const waitDrained = () =>
    new Promise<void>((resolve, reject) => {
      if (openTurns === 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        onDrained = null;
        stuck = true;
        reject(options.makeError("timeout"));
      }, options.drainTimeoutMs);
      onDrained = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const runOne = async (prompt: string) => {
    if (closedWith) throw closedWith;
    if (stuck) throw options.makeError("timeout");
    await waitDrained();
    if (closedWith) throw closedWith;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting = null;
        // 答えはこのあと遅れて届くかもしれない。この接続ではもう頼まない
        stuck = true;
        reject(options.makeError("timeout"));
      }, options.replyTimeoutMs);
      waiting = {
        resolve: (args) => {
          clearTimeout(timer);
          resolve(args);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      openTurns += 1;
      options.send(prompt);
    });
  };

  return {
    onMessage,
    ask: (prompt) => {
      const run = lane.then(() => runOne(prompt));
      lane = run.catch(() => undefined);
      return run;
    },
    close: (error) => {
      if (closedWith) return;
      closedWith = error;
      const answer = waiting;
      waiting = null;
      answer?.reject(error);
      // 言い終わりを待っている頼みも、待たずに断る（runOne が closedWith を見て投げる）
      const next = onDrained;
      onDrained = null;
      next?.();
    },
    usable: () => !closedWith && !stuck,
  };
}

/**
 * 空の返事（会話に足すだけで、相手を話し出させない）。
 *
 * 届いた呼び出しには、答えに使ったかどうかに関係なく、全部に返す。
 * 返さないと、相手はその呼び出しの結果を待ちつづける。
 */
export function silentToolResponse(calls: readonly LiveToolCall[]) {
  return {
    functionResponses: calls.map((call) => ({
      id: call.id,
      name: call.name,
      response: { ok: true },
      scheduling: "SILENT",
    })),
  };
}

/** ツール呼び出しを取り出す（形が変わっても落ちないように、要る所だけ見る）。 */
export function readToolCalls(message: unknown): LiveToolCall[] {
  if (!message || typeof message !== "object") return [];
  const calls = (
    message as { toolCall?: { functionCalls?: { id?: string; name?: string; args?: unknown }[] } }
  ).toolCall?.functionCalls;
  const found: LiveToolCall[] = [];
  for (const call of calls ?? []) {
    if (!call?.args || typeof call.args !== "object") continue;
    found.push({
      id: call.id ?? "",
      name: call.name ?? "",
      args: call.args as Record<string, unknown>,
    });
  }
  return found;
}

interface ServerContent {
  readonly turnComplete?: boolean;
  readonly modelTurn?: { readonly parts?: readonly unknown[] };
  readonly outputTranscription?: { readonly text?: string };
}

function serverContentOf(message: unknown): ServerContent | null {
  if (!message || typeof message !== "object") return null;
  const content = (message as { serverContent?: unknown }).serverContent;
  return content && typeof content === "object" ? (content as ServerContent) : null;
}

/** 相手が何か話し出したか（音・文字起こし）。 */
function hasModelOutput(content: ServerContent): boolean {
  return (content.modelTurn?.parts?.length ?? 0) > 0 || Boolean(content.outputTranscription?.text);
}
