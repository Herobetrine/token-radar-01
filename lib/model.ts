// Token Radar model: fitted peer multiples, launch odds and farm plans.
//
// Everything here is a pure function of the sealed snapshot: no I/O, no clock,
// no randomness and no locale-dependent formatting, so two runs over the same
// snapshot produce byte-identical output.
//
// Model summary (stated, not hidden):
//   1. Peers are the protocols that already carry a token (mcap_usd non-null).
//      Peers with a non-positive market cap (16 rows report 0 or -1 after the
//      source's truncation) cannot enter a log fit and are excluded from the
//      regression only; they still count as has_token in the integrity split.
//   2. Fit log(mcap) ~ a + b * log(tvl) by OLS: one global fit, plus a fit per
//      category with >= 5 peers, each shrunk toward the global fit with weight
//      n/(n+8) on (a, b). After a first OLS pass, peers whose |residual| is
//      over 2.5x the MAD-scaled residual sigma are dropped and the fit is
//      redone once (the dropped count is reported as trimmed_peers).
//   3. Base implied value = exp(fit(log TVL)) with the category fit when one
//      exists, else the global fit, times a growth factor: change_7d clamped
//      to [-40, +60] pct, weight 0.35, so the factor stays in [0.86, 1.21];
//      a null change_7d gives factor 1.
//   4. Launch odds come from the snapshot itself: protocols are bucketed by
//      age band at the snapshot date, a band's odds are its share of already
//      tokenised protocols, smoothed toward the overall rate with prior
//      strength 20.
//   5. Validation is leave-one-out over the fittable peers, refitting without
//      each held-out peer, against a naive baseline that values every peer at
//      the global median mcap/TVL multiple times its TVL.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface Farm {
  capital_usd: number;
  hours_per_week: number;
  weeks: number;
  est_cost_usd: number;
  est_reward_usd: number;
  usd_per_hour: number;
  verdict: string;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d_pct: number | null;
  age_days: number | null;
  implied_value_usd: number;
  odds_pct: number;
  expected_value_usd: number;
  multiple_applied: number;
  peer_fit: string;
  farm_plan: string[];
  // The competition gate reads the steps under the key `farm_steps`
  // (RULES.txt, board_file/farm_steps rows); farm_plan is kept for the dashboard.
  farm_steps: string[];
  farm: Farm;
  watchlist: boolean;
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  mcap_usd: number;
  tvl_usd: number;
  ratio: number;
}

export interface Validation {
  peers: number;
  loo_median_abs_log_err: number;
  loo_within_2x_pct: number;
  loo_within_3x_pct: number;
  baseline_median_abs_log_err: number;
  baseline_within_2x_pct: number;
  baseline_within_3x_pct: number;
  trimmed_peers: number;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_NAME = 'peer-fit-log-regression-v1';
export const BOARD_TARGET = 240;
const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

// ---------------------------------------------------------------- snapshot

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.floor_usd !== 'number' || !Number.isFinite(o.floor_usd)) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: typeof o.source === 'string' ? o.source : '',
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Whole days from listed_at to asOf, clamped at zero; null when the age is unknown. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

// ---------------------------------------------------------------- regression

interface Peer {
  slug: string;
  category: string | null;
  x: number; // log(tvl_usd)
  y: number; // log(mcap_usd)
  tvl_usd: number;
  mcap_usd: number;
}

interface Fit {
  a: number;
  b: number;
}

/** Peers that can enter a log fit: token-bearing with positive TVL and market cap. */
function fittablePeers(snapshot: Snapshot): Peer[] {
  return snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
    .map((p) => ({
      slug: p.slug,
      category: p.category,
      x: Math.log(p.tvl_usd),
      y: Math.log(p.mcap_usd as number),
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd as number,
    }))
    .sort((u, v) => cmpStr(u.slug, v.slug));
}

function ols(peers: Peer[]): Fit {
  const n = peers.length;
  let sx = 0;
  let sy = 0;
  for (const p of peers) {
    sx += p.x;
    sy += p.y;
  }
  const mx = sx / n;
  const my = sy / n;
  let sxy = 0;
  let sxx = 0;
  for (const p of peers) {
    sxy += (p.x - mx) * (p.y - my);
    sxx += (p.x - mx) * (p.x - mx);
  }
  const b = sxx > 0 ? sxy / sxx : 0;
  return { a: my - b * mx, b };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** One OLS pass, one MAD trim at 2.5 sigma, one refit. Returns the kept peers. */
function trimmedFit(peers: Peer[]): { fit: Fit; kept: Peer[]; trimmed: number } {
  const first = ols(peers);
  const residuals = peers.map((p) => p.y - (first.a + first.b * p.x));
  const mad = median(residuals.map((r) => Math.abs(r - median(residuals))));
  const sigma = 1.4826 * mad;
  if (!(sigma > 0)) return { fit: first, kept: peers, trimmed: 0 };
  const kept = peers.filter((_, i) => Math.abs(residuals[i]!) <= 2.5 * sigma);
  if (kept.length === peers.length || kept.length < 3) return { fit: first, kept: peers, trimmed: 0 };
  return { fit: ols(kept), kept, trimmed: peers.length - kept.length };
}

interface FitSet {
  global: Fit;
  byCategory: Map<string, Fit>;
  trimmed: number;
}

/** Global fit plus shrunk per-category fits, all from one trimmed peer set. */
function fitAll(peers: Peer[]): FitSet {
  const { fit: global, kept, trimmed } = trimmedFit(peers);
  const groups = new Map<string, Peer[]>();
  for (const p of kept) {
    if (p.category === null) continue;
    const g = groups.get(p.category);
    if (g) g.push(p);
    else groups.set(p.category, [p]);
  }
  const byCategory = new Map<string, Fit>();
  for (const cat of [...groups.keys()].sort(cmpStr)) {
    const g = groups.get(cat)!;
    if (g.length < 5) continue;
    const raw = ols(g);
    const w = g.length / (g.length + 8);
    byCategory.set(cat, { a: w * raw.a + (1 - w) * global.a, b: w * raw.b + (1 - w) * global.b });
  }
  return { global, byCategory, trimmed };
}

function predict(fits: FitSet, category: string | null, tvl: number): { value: number; which: string } {
  const cat = category !== null ? fits.byCategory.get(category) : undefined;
  const fit = cat ?? fits.global;
  return { value: Math.exp(fit.a + fit.b * Math.log(tvl)), which: cat ? 'category' : 'global' };
}

// ---------------------------------------------------------------- validation

function computeValidation(peers: Peer[]): Validation {
  const full = fitAll(peers);
  const multiples = peers.map((p) => p.mcap_usd / p.tvl_usd);
  const baselineMultiple = median(multiples);
  const logErr: number[] = [];
  const baseErr: number[] = [];
  let within2 = 0;
  let within3 = 0;
  let baseWithin2 = 0;
  let baseWithin3 = 0;
  const ln2 = Math.log(2);
  const ln3 = Math.log(3);
  for (const held of peers) {
    const rest = peers.filter((p) => p.slug !== held.slug);
    const fits = fitAll(rest);
    const pred = predict(fits, held.category, held.tvl_usd).value;
    const err = Math.abs(Math.log(pred / held.mcap_usd));
    logErr.push(err);
    if (err <= ln2) within2++;
    if (err <= ln3) within3++;
    const bErr = Math.abs(Math.log((baselineMultiple * held.tvl_usd) / held.mcap_usd));
    baseErr.push(bErr);
    if (bErr <= ln2) baseWithin2++;
    if (bErr <= ln3) baseWithin3++;
  }
  const n = peers.length;
  return {
    peers: n,
    loo_median_abs_log_err: round4(median(logErr)),
    loo_within_2x_pct: round1((within2 / n) * 100),
    loo_within_3x_pct: round1((within3 / n) * 100),
    baseline_median_abs_log_err: round4(median(baseErr)),
    baseline_within_2x_pct: round1((baseWithin2 / n) * 100),
    baseline_within_3x_pct: round1((baseWithin3 / n) * 100),
    trimmed_peers: full.trimmed,
  };
}

// ---------------------------------------------------------------- launch odds

type Band = 'lt365' | 'd365_729' | 'd730_1459' | 'gte1460' | 'unknown';

function bandOf(age: number | null): Band {
  if (age === null) return 'unknown';
  if (age < 365) return 'lt365';
  if (age < 730) return 'd365_729';
  if (age < 1460) return 'd730_1459';
  return 'gte1460';
}

/** Smoothed token-launch rate per age band, as a percentage with 1 decimal. */
function bandOdds(snapshot: Snapshot): Map<Band, number> {
  const total = snapshot.protocols.length;
  const withToken = snapshot.protocols.filter((p) => p.mcap_usd !== null).length;
  const overall = withToken / total;
  const counts = new Map<Band, { n: number; tok: number }>();
  for (const p of snapshot.protocols) {
    const band = bandOf(ageDays(snapshot.as_of, p.listed_at));
    const c = counts.get(band) ?? { n: 0, tok: 0 };
    c.n++;
    if (p.mcap_usd !== null) c.tok++;
    counts.set(band, c);
  }
  const out = new Map<Band, number>();
  for (const band of ['lt365', 'd365_729', 'd730_1459', 'gte1460', 'unknown'] as Band[]) {
    const c = counts.get(band) ?? { n: 0, tok: 0 };
    const rate = (c.tok + 20 * overall) / (c.n + 20);
    out.set(band, round1(rate * 100));
  }
  return out;
}

// ---------------------------------------------------------------- farm plans

function capitalFor(tvl: number): number {
  if (tvl >= 1_000_000_000) return 1000;
  if (tvl >= 250_000_000) return 500;
  if (tvl >= 50_000_000) return 250;
  return 100;
}

function weeksFor(age: number | null): number {
  if (age === null) return 16;
  if (age < 365) return 20;
  if (age < 730) return 16;
  if (age < 1460) return 12;
  return 8;
}

function hoursFor(p: SnapshotProtocol): number {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('leveraged') || c.includes('basis')) return 3;
  if (p.chains.length >= 3) return 3;
  if (p.chains.length >= 2) return 2;
  return 2;
}

/** Two concrete, category-aware on-chain actions for this protocol. */
function categoryActions(p: SnapshotProtocol, chain: string, capital: number): [string, string] {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('dex') || c.includes('swap')) {
    return [
      `Provide $${capital} of liquidity to ${n}'s top pool on ${chain} (the deepest stable or blue-chip pair in its own app) and keep the LP position open.`,
      `Route at least one swap per week through ${n} on ${chain}, alternating pairs, so the wallet shows recurring trader activity as well as liquidity.`,
    ];
  }
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('uncollateralized')) {
    return [
      `Supply $${capital} of USDC or the main collateral asset to ${n} on ${chain} through its own app and leave the deposit untouched.`,
      `Borrow a small amount (at most 30% of the supplied value) against the deposit and recycle it into a second supply, then repay and re-borrow monthly to build a borrow history.`,
    ];
  }
  if (c.includes('restak') || c.includes('babylon') || c.includes('anchor btc') || c.includes('decentralized btc') || c.includes('restaked')) {
    return [
      `Stake $${capital} worth of the asset ${n} accepts (staked ETH or BTC, per its own app) through ${n} on ${chain} and keep the staking receipt token in the wallet.`,
      `Restake or delegate the receipt position inside ${n} once, then leave it delegated so every weekly snapshot records the same active stake.`,
    ];
  }
  if (c.includes('liquid staking') || c.includes('staking')) {
    return [
      `Stake $${capital} worth of the chain's native asset through ${n} on ${chain} and hold the liquid staking receipt token it issues.`,
      `Use the receipt token once in a supported pool or lending market, then return it to the wallet so the stake stays visible at snapshot time.`,
    ];
  }
  if (c.includes('bridge') || c.includes('cross chain')) {
    return [
      `Bridge $${capital} of USDC through ${n} to ${chain}, then bridge a smaller amount back a week later so both directions are recorded.`,
      `Use the bridged funds in one destination-chain app each week instead of bridging back immediately, so the wallet is an active user, not a one-off transfer.`,
    ];
  }
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options') || c.includes('interest rate')) {
    return [
      `Deposit $${capital} of USDC as margin on ${n} on ${chain} and open one small, hedged position rather than a directional bet.`,
      `Trade one small contract per week on ${n} and close each position within the week, keeping total losses inside the stated cost budget.`,
    ];
  }
  if (c.includes('curator') || c.includes('allocator') || c.includes('liquidity manager') || c.includes('vault') || c.includes('yield')) {
    return [
      `Deposit $${capital} of USDC into a ${n} vault on ${chain} through its own app and keep the vault shares in the wallet.`,
      `Split a second, smaller deposit into a different ${n} vault after two weeks, so the wallet holds more than one curated strategy.`,
    ];
  }
  if (c.includes('rwa') || c.includes('stable') || c.includes('algo') || c.includes('reserve')) {
    return [
      `Mint or deposit $${capital} of the yield-bearing asset ${n} issues on ${chain} through its own app and hold the asset.`,
      `Make one additional small mint or deposit each month on ${n} and keep every receipt, so the holding history spans several snapshots.`,
    ];
  }
  if (c.includes('prediction')) {
    return [
      `Fund ${n} with $${capital} on ${chain} and take one position in its most liquid market.`,
      `Take one new market position per week on ${n}, settling each in turn, so the wallet shows steady participation rather than a single bet.`,
    ];
  }
  if (c.includes('insurance')) {
    return [
      `Buy $${capital} of cover from ${n} on ${chain} for a position you actually hold, and keep the policy active.`,
      `Renew or extend the ${n} cover once before it lapses, so coverage is continuous across the farming window.`,
    ];
  }
  if (c.includes('launchpad') || c.includes('token locker') || c.includes('governance')) {
    return [
      `Deposit $${capital} of USDC into ${n} on ${chain} through its own app and complete every participation step it lists.`,
      `Vote or take part in one ${n} governance or launch action per month and keep the resulting receipts in the wallet.`,
    ];
  }
  if (c.includes('payments') || c.includes('card') || c.includes('otc')) {
    return [
      `Move $${capital} of real volume through ${n} on ${chain} (a payment, card load or OTC trade, per its own app) rather than parking funds idle.`,
      `Repeat one smaller ${n} transaction each week so the wallet shows a recurring payment pattern across the whole window.`,
    ];
  }
  if (c.includes('chain') || c.includes('synthetics') || c.includes('privacy') || c.includes('ai') || c.includes('indexes') || c.includes('nft')) {
    return [
      `Deposit $${capital} of USDC into ${n}'s main product on ${chain} through its own app and keep the resulting position open.`,
      `Repeat the core ${n} action once a week (a deposit, mint or trade, whichever its app centres on) so activity is spread across many weeks.`,
    ];
  }
  return [
    `Deposit $${capital} of USDC into ${n} on ${chain} through its own app and keep the position open for the full window.`,
    `Repeat one qualifying ${n} action per week (deposit, claim or vote, per its app) so the wallet is active in most weeks, not just the first.`,
  ];
}

interface FarmPlan {
  steps: string[];
  farm: Farm;
}

function buildFarmPlan(p: SnapshotProtocol, age: number | null, expected: number): FarmPlan {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  // The plan works the primary chain plus at most two more, however many
  // chains the protocol lists; costs are stated per chain actually farmed.
  const chainCount = Math.min(3, Math.max(1, p.chains.length));
  const capital = capitalFor(p.tvl_usd);
  const weeks = weeksFor(age);
  const hours = hoursFor(p);
  const setupCost = 8 + 4 * chainCount;
  const weeklyCost = 1 + chainCount;
  const estCost = Math.round(setupCost + weeklyCost * weeks);
  // The early-user pool is shared, not paid to one wallet: assume about 2% of
  // expected value reaches early users, split across an estimated farmer count
  // that scales with TVL, with this position's share weighted by the square
  // root of its capital (size helps, with diminishing returns).
  const estFarmers = Math.min(50000, Math.max(300, Math.round(p.tvl_usd / 200000)));
  const shareWeight = Math.sqrt(capital / 250);
  const estReward = Math.round((expected * 0.02 * shareWeight) / estFarmers);
  const usdPerHour = round2(estReward / (hours * weeks + 2));
  const verdict = usdPerHour >= 15 ? 'farm' : usdPerHour >= 5 ? 'selective' : 'skip';
  const [action1, action2] = categoryActions(p, chain, capital);
  const steps = [
    `Set up a dedicated wallet for ${p.name}, fund it with $${capital} plus gas on ${chain}, and log the wallet address, the start date and every transaction hash from day one.`,
    action1,
    action2,
    `Hold the position for ${weeks} weeks at about ${hours} hours per week. Estimated total cost is $${estCost} in gas and fees across ${chainCount} chain${chainCount === 1 ? '' : 's'} (about $${setupCost} setup plus $${weeklyCost} per week), separate from the $${capital} of capital that stays deployed.`,
    `Check the position weekly for utilisation, health factor and pool changes; rebalance only when a pool closes or a ratio drifts, and never chase a new pool in the final week.`,
    `Track ${p.name} points, snapshots and announcements every week and keep the farm log claim-ready. Assumption: about 2% of expected value reaches early users, shared across an estimated ${estFarmers} farmers; this position's estimated share is $${estReward} (about $${usdPerHour} per hour), so be ready to claim promptly and exit in stages if a token launches.`,
  ];
  return { steps, farm: { capital_usd: capital, hours_per_week: hours, weeks, est_cost_usd: estCost, est_reward_usd: estReward, usd_per_hour: usdPerHour, verdict } };
}

// ---------------------------------------------------------------- board

export interface RadarBuild {
  rows: BoardRow[];
  validation: Validation;
  integrity: Record<string, number>;
  live: LiveRow[];
  modelNote: string;
}

export function buildRadar(snapshot: Snapshot): RadarBuild {
  const peers = fittablePeers(snapshot);
  const fits = fitAll(peers);
  const validation = computeValidation(peers);
  const odds = bandOdds(snapshot);
  const watch = new Set(snapshot.watchlist);

  // Integrity buckets, applied in this order so every protocol lands in
  // exactly one: has_token, excluded_cex, excluded_versioned_name, then the
  // rankable pre-token pool split into on_board / pretoken_below_cutoff.
  const hasToken = snapshot.protocols.filter((p) => p.mcap_usd !== null);
  const preToken = snapshot.protocols.filter((p) => p.mcap_usd === null);
  const excludedCex = preToken.filter((p) => p.category === 'CEX');
  const restAfterCex = preToken.filter((p) => p.category !== 'CEX');
  const excludedVersioned = restAfterCex.filter((p) => VERSIONED.test(p.name));
  const rankable = restAfterCex.filter((p) => !VERSIONED.test(p.name));

  const scored = rankable.map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const pred = predict(fits, p.category, p.tvl_usd);
    const growthPct = p.change_7d === null ? 0 : Math.min(60, Math.max(-40, p.change_7d));
    const growthFactor = p.change_7d === null ? 1 : 1 + (growthPct / 100) * 0.35;
    const implied = Math.max(1, Math.round(pred.value * growthFactor));
    const oddsPct = odds.get(bandOf(age))!;
    const expected = Math.round(implied * (oddsPct / 100));
    const { steps, farm } = buildFarmPlan(p, age, expected);
    return { p, age, implied, oddsPct, expected, steps, farm, which: pred.which };
  });
  scored.sort((a, b) => b.implied - a.implied || cmpStr(a.p.slug, b.p.slug));

  const chosen: typeof scored = [];
  const chosenSlugs = new Set<string>();
  for (const s of scored) {
    if (watch.has(s.p.slug)) {
      chosen.push(s);
      chosenSlugs.add(s.p.slug);
    }
  }
  for (const s of scored) {
    if (chosen.length >= BOARD_TARGET) break;
    if (chosenSlugs.has(s.p.slug)) continue;
    chosen.push(s);
    chosenSlugs.add(s.p.slug);
  }
  chosen.sort((a, b) => b.implied - a.implied || cmpStr(a.p.slug, b.p.slug));

  const rows: BoardRow[] = chosen.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d_pct: s.p.change_7d,
    age_days: s.age,
    implied_value_usd: s.implied,
    odds_pct: s.oddsPct,
    expected_value_usd: s.expected,
    multiple_applied: round3(s.implied / s.p.tvl_usd),
    peer_fit: s.which,
    farm_plan: s.steps,
    farm_steps: s.steps,
    farm: s.farm,
    watchlist: watch.has(s.p.slug),
  }));

  const integrity: Record<string, number> = {
    has_token: hasToken.length,
    on_board: rows.length,
    pretoken_below_cutoff: rankable.length - rows.length,
    excluded_cex: excludedCex.length,
    excluded_versioned_name: excludedVersioned.length,
  };

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd as number) - (a.mcap_usd as number) || cmpStr(a.slug, b.slug))
    .slice(0, 24)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      mcap_usd: p.mcap_usd as number,
      tvl_usd: p.tvl_usd,
      ratio: p.tvl_usd > 0 ? round2((p.mcap_usd as number) / p.tvl_usd) : 0,
    }));

  const modelNote =
    'Implied value: exp(a + b*log TVL) from an OLS fit of log market cap on log TVL over token-bearing peers ' +
    '(per-category fits for categories with >=5 peers, shrunk toward the global fit with weight n/(n+8); ' +
    'one MAD trim at 2.5 sigma, then refit), times a growth factor from 7d TVL change clamped to [-40,+60] pct ' +
    'with weight 0.35. Launch odds: smoothed share of already-tokenised protocols in the protocol age band. ' +
    'Farm reward assumes about 2% of expected value reaches early users, shared across an estimated ' +
    'farmer count that scales with TVL, this position weighted by the square root of its capital. ' +
    '16 token-bearing rows report a ' +
    'non-positive market cap and cannot enter the log fit; they count as has_token but not as peers.';

  return { rows, validation, integrity, live, modelNote };
}

/** Self-checks: returns a problem string, or null when the board is sound. */
export function boardIssue(rows: BoardRow[], snapshot: Snapshot): string | null {
  const bySlugSet = new Set(snapshot.protocols.map((p) => p.slug));
  const slugs = new Set(rows.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (rows.length < 220 || rows.length > 260) return `board has ${rows.length} rows, outside 220..260`;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.rank !== i + 1) return `row ${i} has rank ${r.rank}`;
    if (!bySlugSet.has(r.slug)) return `${r.slug} is not in the snapshot`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (i > 0 && r.implied_value_usd > rows[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
    if (r.farm_plan.length < 3 || r.farm_plan.length > 12) return `${r.slug} has ${r.farm_plan.length} farm steps`;
    for (const s of r.farm_plan) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
  }
  if (rows.length >= 2 && rows[0]!.implied_value_usd === rows[rows.length - 1]!.implied_value_usd) return 'all rows share one implied value';
  return null;
}
