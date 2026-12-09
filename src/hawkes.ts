// Power-law ("aftershock") Hawkes process for liquidation cascades. Pure math, no network.
//
//   lambda(t) = nu + K * sum_i w_i / (c + t - t_i)^p      (t, t_i in seconds; only events before t)
//
//   nu  the calm, everyday liquidation rate (events per second)
//   K   how hard each liquidation kicks the next one
//   c   the short delay before the kick lands (seconds)
//   p   how slowly the pressure fades (p > 1; bigger fades faster)
//   w_i the size weight of liquidation i: a $2M forced close kicks harder than a $2K one (our improvement;
//       w_i = 1 for every event gives the plain version from the post)
//
// Fitted by maximum likelihood on the coin's recorded liquidations. The branching ratio
// n = K * mean(w) * c^(1-p) / (p-1) is the share of liquidations caused by earlier ones; it is kept below 0.95
// so the fitted process stays stable.

export interface HawkesEvent {
  /** Seconds (any origin, same as the times you ask about). */
  t: number;
  /** Size weight (1 = average-sized liquidation). */
  w: number;
}

export interface HawkesParams {
  nu: number;
  K: number;
  c: number;
  p: number;
}

export interface HawkesFit extends HawkesParams {
  /** Share of liquidations caused by earlier ones (0 to 0.95). */
  branching: number;
  events: number;
  windowSec: number;
  logLik: number;
  /** Log-likelihood of a plain Poisson (no clustering) on the same events, for comparison. */
  poissonLogLik: number;
}

/** An event older than this no longer adds to the intensity (keeps the sums fast; the kick has faded by then). */
export const MEMORY_SEC = 1800;

/** Intensity at time t from the events before t (events sorted by time). */
export function intensity(events: readonly HawkesEvent[], t: number, prm: HawkesParams): number {
  let s = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    const dt = t - e.t;
    if (dt <= 0) continue;
    if (dt > MEMORY_SEC) break;
    s += e.w / Math.pow(prm.c + dt, prm.p);
  }
  return prm.nu + prm.K * s;
}

/** How much one event adds to the compensator between its own time and `end` (integral of its kernel). */
function kernelMass(dtToEnd: number, c: number, p: number): number {
  const d = Math.min(dtToEnd, MEMORY_SEC);
  return (Math.pow(c, 1 - p) - Math.pow(c + d, 1 - p)) / (p - 1);
}

export function branchingRatio(K: number, meanW: number, c: number, p: number): number {
  return (K * meanW * Math.pow(c, 1 - p)) / (p - 1);
}

/**
 * Fits nu, K, c, p by maximum likelihood on events in [start, end] (seconds, sorted).
 * For each (c, p) on a grid, the kernel sums are computed once; nu and K are then searched on a fine grid.
 * Returns null with fewer than 20 events (not enough to say anything).
 */
export function fitHawkes(eventsIn: readonly HawkesEvent[], start: number, end: number): HawkesFit | null {
  const events = eventsIn.filter((e) => e.t >= start && e.t <= end);
  const N = events.length;
  const T = end - start;
  if (N < 20 || !(T > 0)) return null;
  const meanW = events.reduce((s, e) => s + e.w, 0) / N;
  const poissonNu = N / T;
  const poissonLogLik = N * Math.log(poissonNu) - poissonNu * T;

  let best: HawkesFit | null = null;
  for (const p of [1.2, 1.4, 1.7, 2.0, 2.5, 3.0]) {
    for (const c of [0.5, 2, 5, 15, 45]) {
      // S_j = sum over earlier events of w_i / (c + t_j - t_i)^p; C = total kernel mass up to `end`.
      const S = new Float64Array(N);
      let lo = 0;
      for (let j = 0; j < N; j++) {
        const tj = events[j]!.t;
        while (lo < j && tj - events[lo]!.t > MEMORY_SEC) lo++;
        let s = 0;
        for (let i = lo; i < j; i++) {
          const dt = tj - events[i]!.t;
          if (dt <= 0) continue;
          s += events[i]!.w / Math.pow(c + dt, p);
        }
        S[j] = s;
      }
      let C = 0;
      for (const e of events) C += e.w * kernelMass(end - e.t, c, p);
      const unitN = branchingRatio(1, meanW, c, p); // branching ratio per unit of K
      for (let bi = 0; bi <= 19; bi++) {
        const n = bi * 0.05; // 0 .. 0.95
        const K = n / unitN;
        for (const f of [0.15, 0.25, 0.4, 0.6, 0.8, 1, 1.25, 1.6]) {
          const nu = Math.max(1e-9, poissonNu * Math.max(0.05, 1 - n) * f);
          let ll = -nu * T - K * C;
          for (let j = 0; j < N; j++) ll += Math.log(nu + K * S[j]!);
          if (!best || ll > best.logLik) best = { nu, K, c, p, branching: n, events: N, windowSec: T, logLik: ll, poissonLogLik };
        }
      }
    }
  }
  return best;
}

/** Size weight for a liquidation of `usd` dollars, relative to a typical one: sqrt of the ratio, kept between 0.2 and 5. */
export function sizeWeight(usd: number, typicalUsd: number): number {
  if (!(usd > 0) || !(typicalUsd > 0)) return 1;
  return Math.min(5, Math.max(0.2, Math.sqrt(usd / typicalUsd)));
}

export function median(xs: readonly number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
