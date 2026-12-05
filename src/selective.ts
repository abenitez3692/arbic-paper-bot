// The high-selectivity test: two extra paper accounts that run the fast accounts' VWAP rules but only
// take a trade when every signal agrees (strong volume, a clearly trending market, the 1-hour trend,
// plus everything the normal rules already ask for). They exist to show what win rate and profit that
// actually produces next to the normal accounts. PAPER ONLY: nothing here can reach a broker.
import { ACCOUNTS, type AccountConfig } from "./config.ts";

export interface ShadowDef {
  id: string;
  baseId: string;
}

export const SHADOWS: ShadowDef[] = [
  { id: "selective-crypto", baseId: "crypto-fast" },
  { id: "selective-stock", baseId: "stocks-fast" },
];

export function shadowCfg(def: ShadowDef): AccountConfig {
  const base = ACCOUNTS.find((a) => a.id === def.baseId);
  if (!base) throw new Error(`missing base account ${def.baseId}`);
  return { ...base, id: def.id, name: `${base.name.split(" (")[0]} - high-selectivity test` };
}

export function shadowParams(base: Record<string, number>): Record<string, number> {
  return { ...base, selective: 1, selRelVol: 1.5 };
}

export const shadowById = (id: string): ShadowDef | undefined => SHADOWS.find((s) => s.id === id);
