// Minimal agent-fun/replay/v2 wire layer, written for this entry (no SDK copy).
//
// The harness writes one JSON line per message on our stdin (hello, then one batch per slot, then
// done) and expects exactly one reply line per batch, echoing the batch's seq, before it sends the
// next line. Amounts travel as u64 decimal strings; we keep them as bigint inside the bot and
// stringify on the way out.
//
// Determinism matters: every entry is executed twice and the two action logs must match byte for
// byte, so nothing here reads the clock, the environment or Math.random.

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export type U64 = string;

export interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
}

export interface Fees {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: U64;
  priority_fee_lamports: U64;
  failed_tx_bps: number;
}

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: Fees;
}

export interface ChainMeta {
  slot: number;
  chain_seq: number;
  block_time: number | null;
}

export interface TradeEventRecord extends ChainMeta {
  event: 'TradeEvent';
  mint: string;
  is_buy: boolean;
  user: string;
  quote_amount: U64;
  token_amount: U64;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
  real_token_reserves: U64;
  fee_basis_points: U64;
  creator_fee_basis_points: U64;
}

export interface CreateEventRecord extends ChainMeta {
  event: 'CreateEvent';
  mint: string;
  creator: string;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
}

export interface CompleteEventRecord extends ChainMeta {
  event: 'CompleteEvent';
  mint: string;
}

export type ChainEvent = TradeEventRecord | CreateEventRecord | CompleteEventRecord;

export interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

/** An order as the strategy hands it over; client_id is assigned here. */
export type OrderInput =
  | { side: 'buy'; mint: string; quote_lamports: bigint; max_slippage_bps: number }
  | { side: 'sell'; mint: string; token_amount: bigint; max_slippage_bps: number };

export interface Strategy {
  onHello?(hello: Hello): void;
  onBatch(batch: Batch): OrderInput[];
}

/** Reserves of one curve, as last reported by a trade, a mark or the CreateEvent. */
export interface Curve {
  mint: string;
  created_slot: number | null;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
}

const encoder = new TextEncoder();

/** Split stdin into `\n` lines, decoded as UTF-8. */
async function* lines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8');
  let buffered = '';
  for await (const chunk of input) {
    buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    for (;;) {
      const nl = buffered.indexOf('\n');
      if (nl === -1) break;
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
  }
  if (buffered.length > 0) yield buffered;
}

/**
 * Run a strategy against the harness on stdin/stdout: read a line, fold it in, answer every batch
 * with exactly one reply, stop at done.
 */
export async function runStrategy(strategy: Strategy): Promise<void> {
  let seen = 0;
  for await (const line of lines(process.stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      if (hello.protocol !== PROTOCOL) throw new Error(`harness speaks ${String(hello.protocol)}, this bot speaks ${PROTOCOL}`);
      strategy.onHello?.(hello);
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      const orders = strategy.onBatch(batch).map((o, i) => ({
        side: o.side,
        client_id: `b${batch.seq}-${i}`,
        mint: o.mint,
        ...(o.side === 'buy' ? { quote_lamports: o.quote_lamports.toString() } : { token_amount: o.token_amount.toString() }),
        max_slippage_bps: o.max_slippage_bps,
      }));
      const text = `${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`;
      if (encoder.encode(text).byteLength > 65_536) throw new Error(`batch ${batch.seq}: reply over 64 KiB`);
      process.stdout.write(text);
      seen++;
    } else if (msg.type === 'done') {
      return;
    } else {
      throw new Error(`unknown message type ${String(msg.type)} after ${seen} batches`);
    }
  }
}
