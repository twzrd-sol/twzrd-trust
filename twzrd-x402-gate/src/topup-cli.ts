/**
 * `twzrd-topup`: look at recorded OpenRouter top-ups, ask OpenRouter about one,
 * or close one after checking the wallet. It never pays.
 */
import { createInterface } from "node:readline/promises";
import { closeTopup, createOpenRouterTopup, type TopupResult } from "./openrouter-topup.js";
import { openTopupStore, TopupError } from "./topup-store.js";

const USAGE = `twzrd-topup: OpenRouter credit top-ups made through twzrd-x402-gate. Never pays.

  twzrd-topup list
  twzrd-topup check <purchase>      asks OpenRouter; needs OPENROUTER_MANAGEMENT_KEY
  twzrd-topup close <purchase> --paid|--not-paid --note "what you saw in the wallet"

Options: --account <name>   --dir <record directory, default ~/.twzrd/topups>

"close" is for a person, after looking in the wallet for a transfer to the
recipient. It asks you to type the purchase name and needs a terminal.`;

function describe(r: TopupResult): string {
  const lines = [`${r.purchase}  ${r.status}  $${r.creditsUsd} credits${r.totalUsd ? `, $${r.totalUsd} with fee` : ""}`];
  if (r.reason) lines.push(`  ${r.reason}`);
  if (r.recipient && r.status !== "credited") lines.push(`  recipient        ${r.recipient}`);
  if (r.purchaseId) lines.push(`  purchase id      ${r.purchaseId}`);
  if (r.paymentReference) lines.push(`  payment          ${r.paymentReference}`);
  if (r.status !== "credited") lines.push(`  idempotency key  ${r.idempotencyKey}`);
  return lines.join("\n");
}

async function askInTerminal(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return await terminal.question(question); } finally { terminal.close(); }
}

export type TopupCliIo = {
  isTty?: boolean;
  ask?: (question: string) => Promise<string>;
  print?: (text: string) => void;
  fetch?: typeof globalThis.fetch;
};

export async function runTopupCli(argv: string[], io: TopupCliIo = {}): Promise<number> {
  const print = io.print ?? ((text: string) => console.log(text));
  const usage = (): number => { print(USAGE); return 2; };
  const words: string[] = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (["--paid", "--not-paid", "--help", "-h"].includes(arg)) switches.add(arg);
    else if (["--account", "--dir", "--note"].includes(arg)) {
      i += 1;
      const value = argv[i];
      if (value === undefined) return usage();
      values.set(arg, value);
    } else if (arg.startsWith("-")) return usage();
    else words.push(arg);
  }
  if (switches.has("--help") || switches.has("-h")) { print(USAGE); return 0; }

  const [command, purchase, extra] = words;
  const where = { recordDir: values.get("--dir"), account: values.get("--account") };
  const open = () => createOpenRouterTopup({
    ...where,
    managementKey: process.env.OPENROUTER_MANAGEMENT_KEY ?? "",
    maxTotalUsd: "0.01",
    maxPerDayUsd: "0.01",
    pay: async () => { throw new Error("twzrd-topup never pays"); },
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });

  try {
    if (command === "list" && purchase === undefined) {
      const all = open().list();
      print(all.length ? all.map(describe).join("\n") : `no top-ups recorded in ${openTopupStore({ dir: where.recordDir, account: where.account }).file}`);
      return 0;
    }
    if (command === "check" && purchase !== undefined && extra === undefined) {
      const result = await open().check(purchase);
      print(describe(result));
      return result.status === "needs_human" ? 1 : 0;
    }
    const paid = switches.has("--paid");
    if (command === "close" && purchase !== undefined && extra === undefined && paid !== switches.has("--not-paid")) {
      if (!(io.isTty ?? Boolean(process.stdin.isTTY))) { print("close needs a person at a terminal; nothing changed"); return 2; }
      const found = open().list().find((r) => r.purchase === purchase);
      if (!found) throw new TopupError("UNKNOWN_PURCHASE", `no top-up named ${purchase} is recorded`);
      print(describe(found));
      const effect = paid ? "Record this as PAID" : "Record this as NOT paid, so another top-up can be bought";
      const answer = await (io.ask ?? askInTerminal)(`${effect}. Type the purchase name to confirm: `);
      if (answer.trim() !== purchase) { print("not confirmed; nothing changed"); return 1; }
      const close = { ...where, purchase, outcome: paid ? "paid" as const : "not_paid" as const, note: values.get("--note") ?? "" };
      // Each extra question answers one refusal, so a person is asked only what applies.
      const questions = new Map([
        ["WALLET_NOT_ANSWERED", { flag: "walletRequestCancelled", word: "cancelled", ask: "The wallet never gave an answer. If its payment request is still open, someone could approve it later.\nType cancelled once you have checked in the wallet that no request is open: " }],
        ["SELLER_SAW_PAYMENT", { flag: "overrideSeller", word: "not paid", ask: "OpenRouter has reported a payment for this. Closing it as not paid lets another top-up be bought.\nType not paid if the wallet really shows no transfer: " }],
      ]);
      const answers: Record<string, boolean> = {};
      for (;;) {
        try { print(describe(await closeTopup({ ...close, ...answers }))); return 0; }
        catch (err) {
          const question = err instanceof TopupError ? questions.get(err.code) : undefined;
          if (!question || answers[question.flag]) throw err;
          const reply = await (io.ask ?? askInTerminal)(question.ask);
          if (reply.trim().toLowerCase() !== question.word) { print("not confirmed; nothing changed"); return 1; }
          answers[question.flag] = true;
        }
      }
    }
  } catch (err) {
    print(err instanceof Error ? err.message : "failed");
    return 1;
  }
  return usage();
}
