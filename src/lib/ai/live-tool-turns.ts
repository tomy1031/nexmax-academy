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
 * ## 守り
 * 1. **空の返事を SILENT で返す**（`silentToolResponse`）。既定（WHEN_IDLE）の返事は
 *    「結果を受けて何か言って」の合図にもなり、相手は返事のためにもう1ターン話し、そこで
 *    同じツールをもう一度呼ぶことがある。SILENT は「会話に足すだけで、話し出させない」。
 *    非同期（NON_BLOCKING）の呼び出しにだけ効き、それ以外では無視される（SDK の型の説明）。
 *    無視されるときも守りの 2 が効く。
 * 2. **答えのターンが言い終わるのを見てから、次の頼みを送る**（このファイルの `createToolTurns`）。
 *    - 答えに使うのは、**頼みを送ったあとに届いた、引数のある最初の1件だけ**。
 *      同じターンで重ねて届いたもの、頼んでいないのに始まったターン（返事への反応など）で
 *      届いたものは、空の返事だけ返して捨てる
 *    - 答えを受け取ったら、そのターンは**このあと言い終わりを見るまで開いている**ものとする。
 *      言い終わりの合図が答えより先に届いた（届く順がゆれた）ときも、もう一度言い終わりを待つ。
 *      言い終わりを数えるだけだと、順がゆれたときに前のターンの2回目の呼び出しを
 *      次の頼みの答えにしてしまう（2026-12-03 の別の AI によるチェックの指摘）
 *    - 言い終わったあとも、相手が `quietMs` のあいだ何も送ってこないのを見てから送る
 *      （空の返事への反応のターンが、次の頼みと入れちがいで始まるのを避ける）
 *    - 答えのあと `drainTimeoutMs` たっても言い終わらない接続は、その時点で使わなくする
 *      （`usable()` が false。呼ぶ側は次の頼みの前に黙って張り直す）。遅れた呼び出しが
 *      まだ来るかもしれない接続で頼むより、張り直しの数秒を払うほうがよい
 *
 * 頼みは1件ずつ順に送る（重なったら前の頼みが終わるのを待つ）。前は「待っている1件」の
 * 置き場が1つしかなく、重なると前の頼みの答えが行き場を失っていた。
 *
 * 画面の実装と鍵ありの通し検証（`tests/e2e/live-models.ai.spec.ts`）は、同じこのファイルを使う。
 * 形がずれると、通し検証は何も守らない。
 */

/** 届いたツール呼び出し（使う所だけ）。引数の無いものは答えに使わない。 */
export interface LiveToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown> | null;
}

/**
 * 捨てた呼び出しの理由（記録用）。
 * - duplicate … 答えをもう受け取ったターンで、重ねて届いた（引数の無いものもここ）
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
  /** 答えのあと、そのターンが言い終わるまでの上限。過ぎたら接続は使わない。 */
  readonly drainTimeoutMs: number;
  /** 言い終わったあと、相手が何も送ってこないのを見る時間。 */
  readonly quietMs: number;
  /** 捨てた呼び出しの記録（`?debug=1`）。 */
  readonly onStale?: (call: LiveToolCall, reason: StaleReason) => void;
}

export interface ToolTurns {
  /** 届いたものを全部ここへ渡す（判定に関係ないものは見ない）。 */
  readonly onMessage: (message: unknown) => void;
  /**
   * 1件頼んで、その答え（ツールの引数）を受け取る。
   * `stillWanted` は、言い終わりを待ったあと送る直前に見る（呼ぶ側が待ちを諦めていたら送らない）。
   */
  readonly ask: (prompt: string, stillWanted?: () => boolean) => Promise<Record<string, unknown>>;
  /** 切れた。待っている頼みを落とし、以後の頼みはすぐ断る。 */
  readonly close: (error: Error) => void;
  /** まだ頼んでよい接続か（答えが来ないまま期限が来た・言い終わらない接続は使わない）。 */
  readonly usable: () => boolean;
}

interface Waiting {
  readonly resolve: (args: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
}

interface DrainWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export function createToolTurns(options: ToolTurnsOptions): ToolTurns {
  let closedWith: Error | null = null;
  /** 期限切れで、遅れた呼び出しがまだ来るかもしれない接続。 */
  let stuck = false;
  /** まだ言い終わりを見ていない相手のターンの数（頼んだぶん＋頼んでいないのに始まったぶん）。 */
  let openTurns = 0;
  /** 送ったあと、まだ答えをもらっていない頼み。 */
  let waiting: Waiting | null = null;
  /** 言い終わりを待っている次の頼み。 */
  let drainWaiter: DrainWaiter | null = null;
  /** 答えのあと（＝頼みを待っていないとき）、開いたターンが言い終わるまでの時計。 */
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  /** 相手から最後に何か届いた時刻。 */
  let lastMessageAt = 0;
  /** 頼みを1件ずつ流す列。 */
  let lane: Promise<unknown> = Promise.resolve();

  const stopDrainClock = () => {
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = null;
  };

  /** 頼みを待っていないのにターンが開いている——言い終わるまでの時計を動かす。 */
  const startDrainClock = () => {
    if (drainTimer || waiting || openTurns === 0) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      if (openTurns === 0) return;
      stuck = true;
      const next = drainWaiter;
      drainWaiter = null;
      next?.reject(options.makeError("timeout"));
    }, options.drainTimeoutMs);
  };

  const turnClosed = () => {
    openTurns = Math.max(0, openTurns - 1);
    if (openTurns > 0) return;
    stopDrainClock();
    const next = drainWaiter;
    drainWaiter = null;
    next?.resolve();
  };

  const onMessage = (message: unknown) => {
    if (closedWith) return;
    lastMessageAt = Date.now();
    const calls = readToolCalls(message);
    if (calls.length > 0) {
      // 答えに使うかどうかに関係なく、全部に返す（返さないと相手のターンが閉じない）
      options.respond(calls);
      for (const call of calls) {
        const answer = waiting;
        if (answer && call.args) {
          waiting = null;
          // このあと言い終わりを見るまで、次の頼みは送らない（届く順がゆれても）
          openTurns = Math.max(openTurns, 1);
          startDrainClock();
          answer.resolve(call.args);
          continue;
        }
        options.onStale?.(call, stuck ? "late" : openTurns > 0 ? "duplicate" : "unrequested");
        // 頼んでいないのにターンが始まっていた（返事への反応など）。言い終わるまで次を送らない
        if (openTurns === 0) openTurns = 1;
        startDrainClock();
      }
    }
    const content = serverContentOf(message);
    if (!content) return;
    if (openTurns === 0 && hasModelOutput(content)) {
      openTurns = 1;
      startDrainClock();
    }
    if (content.turnComplete === true) turnClosed();
  };

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** 開いているターンが言い終わり、そのあと静かになるまで待つ。 */
  const waitDrained = async () => {
    for (;;) {
      if (closedWith) throw closedWith;
      if (stuck) throw options.makeError("timeout");
      if (openTurns > 0) {
        startDrainClock();
        await new Promise<void>((resolve, reject) => {
          drainWaiter = { resolve, reject };
        });
        continue;
      }
      const left = options.quietMs - (Date.now() - lastMessageAt);
      if (left <= 0) return;
      // 静かな間のうちに、反応のターンが始まるかを見る（始まれば上で言い終わりを待つ）
      await sleep(left);
    }
  };

  const runOne = async (prompt: string, stillWanted?: () => boolean) => {
    await waitDrained();
    // 待っているあいだに呼ぶ側が諦めた。送らない（接続はそのまま使える）
    if (stillWanted && !stillWanted()) throw options.makeError("timeout");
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
      try {
        options.send(prompt);
      } catch {
        // 送れなかった。待ちの記録とターンの数を戻して断る
        clearTimeout(timer);
        waiting = null;
        openTurns = Math.max(0, openTurns - 1);
        reject(options.makeError("network"));
      }
    });
  };

  return {
    onMessage,
    ask: (prompt, stillWanted) => {
      const run = lane.then(() => runOne(prompt, stillWanted));
      lane = run.catch(() => undefined);
      return run;
    },
    close: (error) => {
      if (closedWith) return;
      closedWith = error;
      stopDrainClock();
      const answer = waiting;
      waiting = null;
      answer?.reject(error);
      const next = drainWaiter;
      drainWaiter = null;
      next?.reject(error);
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
    if (!call || typeof call !== "object") continue;
    found.push({
      id: call.id ?? "",
      name: call.name ?? "",
      args:
        call.args && typeof call.args === "object" ? (call.args as Record<string, unknown>) : null,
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
