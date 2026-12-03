import { isIndependentProductionProbe, type Depth, type State, type Unit } from "@myelin/core";
import {
  decideMcqRole,
  getFillStepsEligibility,
  getSpotFlawEligibility,
  hasPendingMcqProductionCheck,
  isScoreDue,
  pickDrillDepth,
  pickRepModality,
  type RepModality,
  type RwkvUnitScore,
} from "../rwkv.js";

export type SittingBucket = "urgency" | "coverage" | "fresh" | "backfill" | "locked";

export interface PlannedSittingSlot {
  unit_id: string;
  bucket: SittingBucket;
  cluster: string;
  planned_role: "standalone" | "preliminary" | "none";
  depth: Depth;
  modality: RepModality;
  arc_id?: string;
  arc_title?: string;
  arc_beat_index?: number;
  arc_beat_count?: number;
}

export interface PlannedArc {
  arc_id: string;
  title: string;
  cluster: string;
  unit_ids: string[];
  beats: PlannedSittingSlot[];
}

export function extractPlannedArcs(slots: readonly PlannedSittingSlot[]): PlannedArc[] {
  const byId = new Map<string, PlannedSittingSlot[]>();
  for (const s of slots) {
    if (!s.arc_id) continue;
    const list = byId.get(s.arc_id) ?? [];
    list.push(s);
    byId.set(s.arc_id, list);
  }
  const out: PlannedArc[] = [];
  for (const [arc_id, beats] of byId) {
    if (beats.length < 2) continue;
    const sorted = [...beats].sort((a, b) => (a.arc_beat_index ?? 0) - (b.arc_beat_index ?? 0));
    out.push({
      arc_id,
      title: sorted[0]!.arc_title ?? sorted[0]!.cluster,
      cluster: sorted[0]!.cluster,
      unit_ids: sorted.map((b) => b.unit_id),
      beats: sorted,
    });
  }
  return out;
}

export interface PlanSittingOptions {
  cap?: number;
  compact?: boolean;
  now: number;
  excludeIds?: ReadonlySet<string>;
  recentIds?: ReadonlySet<string>;
  lockedSittingIds?: readonly string[];
  standaloneUsed?: number;
  preliminaryUsed?: number;
}

const CLUSTER_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "what",
  "why",
  "how",
  "are",
  "not",
  "but",
  "can",
  "its",
  "has",
  "have",
  "does",
  "over",
  "than",
  "then",
  "only",
  "each",
  "both",
  "also",
  "more",
  "less",
  "same",
  "such",
  "some",
  "very",
  "just",
  "general",
  "because",
  "given",
  "using",
  "between",
  "during",
  "after",
  "before",
  "about",
  "under",
  "through",
  "where",
  "which",
  "while",
  "their",
  "there",
  "these",
  "those",
  "should",
  "would",
  "could",
  "pass",
  "rule",
  "method",
  "function",
  "tensor",
  "vector",
  "matrix",
  "value",
  "values",
  "technical",
  "report",
]);

function normalizeTextTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/μp/g, "mup")
    .replace(/\\mu\s*p/g, "mup")
    .replace(/\$[^$]*\$/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !CLUSTER_STOPWORDS.has(tok));
}

function isCleanTopicLabel(raw: string | null | undefined): boolean {
  const s = (raw ?? "").trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  if (lower === "general" || lower === "(none)") return false;
  if (s.length > 64) return false;
  if (s.includes("$") || s.includes("\\")) return false;
  if (/^(because|when|if|in|for|since|suppose|consider)\s+/i.test(s) && s.split(/\s+/).length >= 6) return false;
  if (/[.!?]$/.test(s) && s.split(/\s+/).length >= 6) return false;
  return true;
}

/**
 * Pure derived cluster grouping for sitting planning & synthesis pairing.
 * Never mutates `unit.topic` so RWKV deck identity and replay scores stay invariant.
 */
export function deriveTopicClusters(units: readonly Unit[]): Map<string, string> {
  const cleanCounts = new Map<string, number>();
  const cleanTokens = new Map<string, Set<string>>();
  const rawCleanByUnit = new Map<string, string>();

  for (const u of units) {
    if (isCleanTopicLabel(u.topic)) {
      const norm = (u.topic ?? "").trim().toLowerCase().replace(/\s+/g, " ");
      rawCleanByUnit.set(u.id, norm);
      cleanCounts.set(norm, (cleanCounts.get(norm) ?? 0) + 1);
      if (!cleanTokens.has(norm)) {
        cleanTokens.set(norm, new Set(normalizeTextTokens(norm)));
      }
    }
  }

  // Merge fragmented clean topic labels into their largest overlapping canonical label.
  const sortedLabels = [...cleanCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
    .map(([label]) => label);
  const canonicalOf = new Map<string, string>();
  const canonicalRoots: string[] = [];

  for (const label of sortedLabels) {
    const toks = cleanTokens.get(label) ?? new Set<string>();
    let matchedRoot: string | null = null;
    if (toks.size > 0) {
      let bestScore = 0;
      for (const root of canonicalRoots) {
        const rToks = cleanTokens.get(root) ?? new Set<string>();
        if (rToks.size === 0) continue;
        let inter = 0;
        for (const t of toks) {
          if (rToks.has(t)) inter++;
        }
        if (inter === 0) continue;
        const minSize = Math.min(toks.size, rToks.size);
        const overlap = inter / minSize;
        if (overlap >= 0.5 && (inter >= 2 || minSize === 1)) {
          if (overlap > bestScore) {
            bestScore = overlap;
            matchedRoot = root;
          }
        }
      }
    }
    if (matchedRoot) {
      canonicalOf.set(label, matchedRoot);
    } else {
      canonicalOf.set(label, label);
      canonicalRoots.push(label);
    }
  }

  const clusterByUnit = new Map<string, string>();
  for (const [uid, rawClean] of rawCleanByUnit) {
    clusterByUnit.set(uid, canonicalOf.get(rawClean) ?? rawClean);
  }

  // Build adjacency over `rests_on` so unlabeled / leaked-prose units inherit neighbor clusters cleanly.
  const unitById = new Map(units.map((u) => [u.id, u]));
  const neighbors = new Map<string, Set<string>>();
  for (const u of units) {
    for (const pid of u.rests_on) {
      if (!unitById.has(pid)) continue;
      let a = neighbors.get(u.id);
      if (!a) {
        a = new Set();
        neighbors.set(u.id, a);
      }
      a.add(pid);
      let b = neighbors.get(pid);
      if (!b) {
        b = new Set();
        neighbors.set(pid, b);
      }
      b.add(u.id);
    }
  }

  for (let pass = 0; pass < 2; pass++) {
    for (const u of units) {
      if (clusterByUnit.has(u.id)) continue;
      const adj = neighbors.get(u.id);
      if (!adj || adj.size === 0) continue;
      const votes = new Map<string, number>();
      for (const nid of adj) {
        const c = clusterByUnit.get(nid);
        if (c) votes.set(c, (votes.get(c) ?? 0) + 1);
      }
      if (votes.size > 0) {
        const best = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]!;
        clusterByUnit.set(u.id, best[0]);
      }
    }
  }

  // Content-token fallback for remaining unlabeled / noisy units: match to canonical clusters by domain tokens.
  const clusterTokenBag = new Map<string, Set<string>>();
  for (const root of canonicalRoots) {
    clusterTokenBag.set(root, new Set(cleanTokens.get(root) ?? []));
  }
  for (const u of units) {
    const c = clusterByUnit.get(u.id);
    if (!c) continue;
    const bag = clusterTokenBag.get(c) ?? new Set<string>();
    for (const t of normalizeTextTokens(u.topic ?? "")) bag.add(t);
    clusterTokenBag.set(c, bag);
  }

  for (const u of units) {
    if (clusterByUnit.has(u.id)) continue;
    const uToks = new Set(normalizeTextTokens(`${u.topic ?? ""} ${u.text}`));
    let bestCluster: string | null = null;
    let bestMatches = 0;
    for (const [cluster, bag] of clusterTokenBag) {
      let hits = 0;
      for (const t of uToks) {
        if (bag.has(t)) hits++;
      }
      if (hits > bestMatches && hits >= 2) {
        bestMatches = hits;
        bestCluster = cluster;
      }
    }
    if (bestCluster) {
      clusterByUnit.set(u.id, bestCluster);
    } else {
      const topTok = normalizeTextTokens(u.text)[0];
      clusterByUnit.set(u.id, topTok ? `auto:${topTok}` : `unit:${u.id}`);
    }
  }

  return clusterByUnit;
}

/**
 * DAG-aware ranker layered on top of RWKV-Instant recall probabilities:
 * - Unblocked foundations always sort before compound units with weak prerequisites.
 * - Among unblocked due units with review history, adds a FIRe-style compression tie-breaker
 *   favoring units whose clean pass refreshes currently-due `rests_on` ancestors.
 */
export function rankDrillCandidates(
  candidates: readonly Unit[],
  state: State,
  scores: Map<string, RwkvUnitScore>,
): Unit[] {
  const isWeak = (u: Unit): boolean => {
    const s = scores.get(u.id);
    return !s || s.reviews === 0 || s.p_imm < 0.85;
  };
  const hasWeakPrereq = (u: Unit, seen = new Set<string>()): boolean => {
    if (seen.has(u.id)) return false;
    seen.add(u.id);
    for (const pid of u.rests_on) {
      const p = state.units[pid];
      if (!p || p.status !== "active" || p.observe_only) continue;
      if (isWeak(p) || hasWeakPrereq(p, seen)) return true;
    }
    return false;
  };
  const dueAncestorCredit = (u: Unit): number => {
    let count = 0;
    for (const pid of u.rests_on) {
      const p = state.units[pid];
      if (!p || p.status !== "active" || p.observe_only) continue;
      const ps = scores.get(p.id);
      if (ps && ps.reviews > 0 && isScoreDue(ps)) count++;
    }
    return count;
  };
  const blocked = new Map<string, number>();
  const compression = new Map<string, number>();
  for (const u of candidates) {
    const isBlocked = hasWeakPrereq(u) ? 1 : 0;
    blocked.set(u.id, isBlocked);
    compression.set(u.id, isBlocked === 0 ? dueAncestorCredit(u) : 0);
  }
  return [...candidates].sort((a, b) => {
    const ba = blocked.get(a.id) ?? 0;
    const bb = blocked.get(b.id) ?? 0;
    if (ba !== bb) return ba - bb;
    const sa = scores.get(a.id)?.p_imm ?? 0;
    const sb = scores.get(b.id)?.p_imm ?? 0;
    const ca = compression.get(a.id) ?? 0;
    const cb = compression.get(b.id) ?? 0;
    const effA = sa - Math.min(2, ca) * 0.04;
    const effB = sb - Math.min(2, cb) * 0.04;
    if (effA !== effB) return effA - effB;
    return a.found_at - b.found_at;
  });
}

function getDirectProductionProbes(u: Unit, state: State) {
  return u.evidence
    .map((id) => state.evidence[id])
    .filter((ev): ev is NonNullable<typeof ev> => isIndependentProductionProbe(ev))
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
}

/** True when unit `u` has at least one unaided direct production pass and no active lapse or pending MCQ check. */
export function isSynthesisEligibleUnit(
  u: Unit,
  state: State,
  score: RwkvUnitScore | undefined,
): boolean {
  if (u.status !== "active" || u.observe_only) return false;
  if (!isScoreDue(score)) return false;
  if (hasPendingMcqProductionCheck(u, state)) return false;
  const prod = getDirectProductionProbes(u, state);
  if (prod.length === 0) return false;
  const hasUnaidedPass = prod.some((ev) => ev.grade !== "again" && (ev.hints ?? 0) === 0);
  if (!hasUnaidedPass) return false;
  if (prod.at(-1)?.grade === "again") return false;
  return true;
}

/**
 * Selects at most ONE eligible due companion unit to synthesize with `primary`.
 * Both units must already have independent unaided production passes and no active lapse/pending MCQ check.
 */
export function selectSynthesisCompanion(
  primary: Unit,
  candidates: readonly Unit[],
  state: State,
  scores: Map<string, RwkvUnitScore>,
  opts: {
    sittingIds?: readonly string[];
    excludeIds?: ReadonlySet<string>;
    clusters?: ReadonlyMap<string, string>;
  } = {},
): Unit | null {
  if (!isSynthesisEligibleUnit(primary, state, scores.get(primary.id))) return null;
  const clusters = opts.clusters ?? deriveTopicClusters(candidates);
  const primaryCluster = clusters.get(primary.id) ?? "";
  const sittingSet = new Set(opts.sittingIds ?? []);
  const primaryPrereqs = new Set(primary.rests_on);

  let best: { unit: Unit; score: number } | null = null;
  for (const cand of candidates) {
    if (cand.id === primary.id) continue;
    if (opts.excludeIds?.has(cand.id)) continue;
    if (!isSynthesisEligibleUnit(cand, state, scores.get(cand.id))) continue;

    const directGraphLink = primaryPrereqs.has(cand.id) || cand.rests_on.includes(primary.id);
    const sameCluster = Boolean(primaryCluster && clusters.get(cand.id) === primaryCluster);
    if (!directGraphLink && !sameCluster) continue;

    let rank = 0;
    if (sittingSet.has(cand.id)) rank += 40;
    if (directGraphLink) rank += 30;
    if (sameCluster) rank += 20;
    const pImm = scores.get(cand.id)?.p_imm ?? 0.5;
    // Prefer more urgent due companion slightly within the same structural tier.
    rank += Math.round((1 - Math.min(1, Math.max(0, pImm))) * 10);

    if (!best || rank > best.score || (rank === best.score && cand.found_at < best.unit.found_at)) {
      best = { unit: cand, score: rank };
    }
  }
  return best?.unit ?? null;
}

function isCanonicalArcCluster(cluster: string): boolean {
  return Boolean(cluster && !cluster.startsWith("auto:") && !cluster.startsWith("unit:"));
}

function formatArcTitle(cluster: string, units: readonly Unit[]): string {
  // Prefer the cleanest original casing from the cluster's units if available.
  const norm = cluster.trim().toLowerCase();
  for (const u of units) {
    const raw = (u.topic ?? "").trim();
    if (raw && raw.toLowerCase().replace(/\s+/g, " ") === norm) return raw;
  }
  return cluster
    .split(/\s+/)
    .map((w) => (w === "mup" ? "μP" : w.length <= 3 ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1)))
    .join(" ");
}

function isStructuredProductionModality(m: RepModality): boolean {
  return m === "fill_steps" || m === "spot_flaw" || m === "faded_skeleton" || m === "fix_bug";
}

function isFillLikeModality(m: RepModality): boolean {
  return m === "fill_steps" || m === "faded_skeleton";
}

function isOpenProductionModality(m: RepModality): boolean {
  return m === "direct" || m === "contrast";
}

/**
 * Upgrades eligible production slots with sitting-level format rhythm (`fill_steps` / `spot_flaw`)
 * AFTER due-unit and depth selection, while strictly protecting units that owe an independent
 * cold production check after an MCQ and keeping enough independent open-response slots.
 */
function assignSittingFormatRhythm(
  slots: PlannedSittingSlot[],
  unitById: ReadonlyMap<string, Unit>,
  state: State,
): void {
  const prodSlots = slots.filter((s) => s.planned_role !== "standalone");
  const totalProd = prodSlots.length;
  if (totalProd === 0) return;

  // Preserve at least 2 independent open-response cards when the sitting has >=4 production slots.
  const minOpen = totalProd >= 4 ? 2 : totalProd >= 2 ? 1 : 0;
  const maxStructured = Math.max(0, Math.min(totalProd >= 5 ? 2 : totalProd >= 3 ? 1 : 0, totalProd - minOpen));

  // Normalize any pre-existing scaffolded slots (`faded_skeleton` / `fix_bug`) so pending post-MCQ checks
  // always get independent open production and a code-heavy sitting never becomes all skeletons.
  let fillAssigned = 0;
  let structuredAssigned = 0;
  for (const slot of prodSlots) {
    const u = unitById.get(slot.unit_id);
    if (slot.modality === "faded_skeleton" && u && hasPendingMcqProductionCheck(u, state)) {
      slot.modality = "direct";
      continue;
    }
    if (isStructuredProductionModality(slot.modality)) {
      const wouldExceedFill = isFillLikeModality(slot.modality) && fillAssigned >= 1;
      const wouldExceedMax = structuredAssigned >= maxStructured;
      if (wouldExceedFill || wouldExceedMax) {
        slot.modality = "direct";
      } else {
        structuredAssigned++;
        if (isFillLikeModality(slot.modality)) fillAssigned++;
      }
    }
  }

  const candidates = prodSlots.filter((s) => s.planned_role === "none" && s.modality === "direct");
  if (candidates.length === 0 || maxStructured === 0) return;

  let spotFlawAssigned = prodSlots.filter((s) => s.modality === "spot_flaw" || s.modality === "fix_bug").length;
  let openCount = prodSlots.filter((s) => isOpenProductionModality(s.modality)).length;

  const canTakeScaffolded = (u: Unit, depth: Depth, modality: "fill_steps" | "spot_flaw"): boolean => {
    // Never satisfy a pending post-MCQ cold production check with a scaffolded card.
    if (hasPendingMcqProductionCheck(u, state)) {
      // Only `spot_flaw` at recall/explain counts as independent diagnostic production.
      if (modality === "fill_steps") return false;
      if (depth === "rebuild" || depth === "use") return false;
    }
    return true;
  };

  // Pass 1: assign up to 1 crisp `fill_steps` card on an eligible symbolic/code unit.
  for (const slot of candidates) {
    if (structuredAssigned >= maxStructured || fillAssigned >= 1 || openCount <= minOpen) break;
    const u = unitById.get(slot.unit_id);
    if (!u) continue;
    const elig = getFillStepsEligibility(u, slot.depth);
    if (elig.eligible && canTakeScaffolded(u, slot.depth, "fill_steps")) {
      slot.modality = "fill_steps";
      fillAssigned++;
      structuredAssigned++;
      openCount--;
    }
  }

  // Pass 2: assign `spot_flaw` on remaining eligible conceptual/mechanism/derivation/code slots.
  for (const slot of candidates) {
    if (structuredAssigned >= maxStructured || spotFlawAssigned >= 2 || openCount <= minOpen) break;
    if (slot.modality !== "direct") continue;
    const u = unitById.get(slot.unit_id);
    if (!u) continue;
    const elig = getSpotFlawEligibility(u, slot.depth);
    if (elig.eligible && canTakeScaffolded(u, slot.depth, "spot_flaw")) {
      slot.modality = "spot_flaw";
      spotFlawAssigned++;
      structuredAssigned++;
      openCount--;
    }
  }
}

/**
 * Forms at most ONE two-beat Connected Mini-Arc among prerequisite-ready, non-standalone,
 * non-preliminary production slots sharing a real canonical cluster (never `auto:*` or `unit:*`).
 * Ensures topological ordering (`rests_on` prereq first) and format contrast between Beat 0 and Beat 1.
 */
function formTwoBeatArc(
  productionSlots: PlannedSittingSlot[],
  unitById: ReadonlyMap<string, Unit>,
  state: State,
  scores: Map<string, RwkvUnitScore>,
): void {
  const eligible = productionSlots.filter((s) => s.planned_role === "none" && isCanonicalArcCluster(s.cluster));
  if (eligible.length < 2) return;

  const isWeak = (u: Unit): boolean => {
    const s = scores.get(u.id);
    return !s || s.reviews === 0 || s.p_imm < 0.85;
  };

  // Group eligible slots by canonical cluster.
  const byCluster = new Map<string, PlannedSittingSlot[]>();
  for (const s of eligible) {
    const arr = byCluster.get(s.cluster) ?? [];
    arr.push(s);
    byCluster.set(s.cluster, arr);
  }

  let chosenPair: [PlannedSittingSlot, PlannedSittingSlot] | null = null;
  let chosenCluster = "";
  let bestPairScore = -1;

  for (const [cluster, group] of byCluster) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        const ua = unitById.get(a.unit_id);
        const ub = unitById.get(b.unit_id);
        if (!ua || !ub) continue;
        const pairIds = new Set([ua.id, ub.id]);
        // Both units must be prerequisite-ready (no weak prereq outside the pair itself).
        const blockedExternal = (u: Unit) =>
          u.rests_on.some((pid) => {
            if (pairIds.has(pid)) return false;
            const p = state.units[pid];
            return Boolean(p && p.status === "active" && !p.observe_only && isWeak(p));
          });
        if (blockedExternal(ua) || blockedExternal(ub)) continue;

        // Topological order if one rests on the other.
        const bRestsOnA = ub.rests_on.includes(ua.id);
        const aRestsOnB = ua.rests_on.includes(ub.id);
        if (aRestsOnB && bRestsOnA) continue;
        const [first, second]: [PlannedSittingSlot, PlannedSittingSlot] = aRestsOnB
          ? [b, a]
          : bRestsOnA
            ? [a, b]
            : a.modality !== "direct" && b.modality === "direct"
              ? [a, b]
              : b.modality !== "direct" && a.modality === "direct"
                ? [b, a]
                : [a, b];

        let pairScore = 10;
        if (bRestsOnA || aRestsOnB) pairScore += 15;
        if (first.modality !== second.modality) pairScore += 12;
        if (first.modality === "spot_flaw" || first.modality === "fill_steps") pairScore += 8;
        if (group.length >= 2) pairScore += Math.min(4, group.length);

        if (pairScore > bestPairScore) {
          bestPairScore = pairScore;
          chosenPair = [first, second];
          chosenCluster = cluster;
        }
      }
    }
  }

  if (!chosenPair) return;
  const [beat0, beat1] = chosenPair;
  // Encourage format contrast across the 2 beats ONLY within sitting structured-format caps and open-slot floors.
  if (beat0.modality === "direct" && beat1.modality === "direct") {
    const totalProd = productionSlots.length;
    const minOpen = totalProd >= 4 ? 2 : totalProd >= 2 ? 1 : 0;
    const maxStructured = Math.max(0, Math.min(totalProd >= 5 ? 2 : totalProd >= 3 ? 1 : 0, totalProd - minOpen));
    const structuredCount = productionSlots.filter((s) => isStructuredProductionModality(s.modality)).length;
    const fillCount = productionSlots.filter((s) => isFillLikeModality(s.modality)).length;
    const openCount = productionSlots.filter((s) => isOpenProductionModality(s.modality)).length;
    const u0 = unitById.get(beat0.unit_id);
    if (u0 && structuredCount < maxStructured && openCount > minOpen) {
      const pending = hasPendingMcqProductionCheck(u0, state);
      const fillElig = getFillStepsEligibility(u0, beat0.depth);
      const flawElig = getSpotFlawEligibility(u0, beat0.depth);
      if (fillElig.eligible && !pending && fillCount < 1) {
        beat0.modality = "fill_steps";
      } else if (flawElig.eligible && (!pending || beat0.depth === "explain" || beat0.depth === "recall")) {
        beat0.modality = "spot_flaw";
      }
    }
  }

  const u0 = unitById.get(beat0.unit_id);
  const u1 = unitById.get(beat1.unit_id);
  const arcTitle = formatArcTitle(chosenCluster, [u0, u1].filter((u): u is Unit => Boolean(u)));
  // Include full unit IDs so same-timestamp UUIDv7 pairs in the same cluster can never collide.
  const arcId = `arc:${chosenCluster.replace(/[^a-z0-9]+/g, "-").slice(0, 24)}:${beat0.unit_id}_${beat1.unit_id}`;

  beat0.arc_id = arcId;
  beat0.arc_title = arcTitle;
  beat0.arc_beat_index = 0;
  beat0.arc_beat_count = 2;

  beat1.arc_id = arcId;
  beat1.arc_title = arcTitle;
  beat1.arc_beat_index = 1;
  beat1.arc_beat_count = 2;
}

/**
 * Orders a list of slots to alternate clusters (`A -> B -> A -> B`) while respecting
 * in-list `rests_on` prerequisites and keeping any planned arc beats strictly contiguous.
 */
function orderSlotsCoherently(
  slots: PlannedSittingSlot[],
  unitById: ReadonlyMap<string, Unit>,
): PlannedSittingSlot[] {
  if (slots.length <= 1) return slots;
  const inBatch = new Set(slots.map((s) => s.unit_id));

  // Group contiguous arc slots into macro-items so `A -> B -> A -> B` never splits a planned arc.
  type MacroItem = {
    slots: PlannedSittingSlot[];
    cluster: string;
    isArc: boolean;
    hasPreliminary: boolean;
  };
  const arcGroups = new Map<string, PlannedSittingSlot[]>();
  const macroItems: MacroItem[] = [];
  for (const s of slots) {
    if (s.arc_id) {
      const list = arcGroups.get(s.arc_id) ?? [];
      list.push(s);
      arcGroups.set(s.arc_id, list);
    } else {
      macroItems.push({
        slots: [s],
        cluster: s.cluster,
        isArc: false,
        hasPreliminary: s.planned_role === "preliminary",
      });
    }
  }
  for (const list of arcGroups.values()) {
    const sorted = [...list].sort((a, b) => (a.arc_beat_index ?? 0) - (b.arc_beat_index ?? 0));
    macroItems.push({
      slots: sorted,
      cluster: sorted[0]!.cluster,
      isArc: true,
      hasPreliminary: sorted.some((s) => s.planned_role === "preliminary"),
    });
  }

  // Count clusters to identify primary A / B anchor clusters for soft coherence.
  const clusterCounts = new Map<string, number>();
  for (const s of slots) {
    clusterCounts.set(s.cluster, (clusterCounts.get(s.cluster) ?? 0) + 1);
  }
  const topClusters = [...clusterCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([c]) => c);
  const anchorSet = new Set(topClusters);

  const remaining = [...macroItems];
  const out: PlannedSittingSlot[] = [];
  const placed = new Set<string>();
  let prevCluster = "";
  let prevModality: RepModality | "" = "";

  const hasUnplacedExternalPrereq = (item: MacroItem): boolean => {
    const ownIds = new Set(item.slots.map((s) => s.unit_id));
    for (const slot of item.slots) {
      const u = unitById.get(slot.unit_id);
      if (!u) continue;
      if (u.rests_on.some((pid) => inBatch.has(pid) && !ownIds.has(pid) && !placed.has(pid))) {
        return true;
      }
    }
    return false;
  };

  while (remaining.length > 0) {
    const unblocked = remaining.filter((item) => !hasUnplacedExternalPrereq(item));
    const pool = unblocked.length > 0 ? unblocked : remaining;

    let chosen: MacroItem | undefined;
    // Place preliminary gate ahead of arcs when unblocked so arcs run cleanly after Warm-up Deck & preliminary gates.
    if (out.length === 0) {
      chosen = pool.find((item) => item.hasPreliminary);
    }
    // Prefer alternating cluster AND avoiding identical consecutive heavy `direct` cards when possible.
    if (!chosen && prevCluster) {
      chosen = pool.find(
        (item) =>
          anchorSet.has(item.cluster) &&
          item.cluster !== prevCluster &&
          (prevModality !== "direct" || item.slots[0]!.modality !== "direct"),
      );
    }
    if (!chosen && prevCluster) {
      chosen = pool.find((item) => anchorSet.has(item.cluster) && item.cluster !== prevCluster);
    }
    if (!chosen && prevCluster) {
      chosen = pool.find((item) => item.cluster !== prevCluster);
    }
    if (!chosen && !prevCluster) {
      chosen = pool.find((item) => !item.isArc && anchorSet.has(item.cluster)) ?? pool.find((item) => anchorSet.has(item.cluster));
    }
    if (!chosen) chosen = pool[0]!;

    for (const s of chosen.slots) {
      out.push(s);
      placed.add(s.unit_id);
    }
    prevCluster = chosen.cluster;
    prevModality = chosen.slots[chosen.slots.length - 1]!.modality;
    const idx = remaining.indexOf(chosen);
    if (idx >= 0) remaining.splice(idx, 1);
  }

  return out;
}

/**
 * Unified server-side sitting planner:
 * - Operates on the full eligible due pool (before the 100-item display slice).
 * - Mixes urgency (5), stale-overdue coverage (2), and eligible untouched foundations (1)
 *   for an 8-card sitting (scaled cleanly for smaller caps, backfilling any empty bucket).
 * - Plans MCQ roles (`standalone` / `preliminary` / `none`) across the selected sitting
 *   before ordering so warm-up standalone MCQs are placed first and warmed reliably.
 */
export function planPracticeSitting(
  candidates: readonly Unit[],
  state: State,
  scores: Map<string, RwkvUnitScore>,
  dueIds: ReadonlySet<string>,
  opts: PlanSittingOptions,
): PlannedSittingSlot[] {
  const cap = Math.max(1, Math.min(12, Math.round(opts.cap ?? 8)));
  const unitById = new Map(candidates.map((u) => [u.id, u]));
  const clusters = deriveTopicClusters(candidates);

  let selected: { unit: Unit; bucket: SittingBucket }[] = [];

  if (opts.lockedSittingIds && opts.lockedSittingIds.length > 0) {
    for (const id of opts.lockedSittingIds) {
      const u = unitById.get(id);
      if (u) selected.push({ unit: u, bucket: "locked" });
    }
  } else {
    const eligible = candidates.filter((u) => dueIds.has(u.id) && !opts.excludeIds?.has(u.id));
    if (eligible.length === 0) return [];

    const ranked = rankDrillCandidates(eligible, state, scores);
    const rankIndex = new Map(ranked.map((u, idx) => [u.id, idx]));

    // Determine unblocked set using same DAG readiness criterion as rankDrillCandidates
    // (a due prerequisite with strong recall p_imm >= 0.85 is NOT weak, enabling compression credit).
    const isWeak = (u: Unit): boolean => {
      const s = scores.get(u.id);
      return !s || s.reviews === 0 || s.p_imm < 0.85;
    };
    const hasWeakPrereq = (u: Unit, seen = new Set<string>()): boolean => {
      if (seen.has(u.id)) return false;
      seen.add(u.id);
      for (const pid of u.rests_on) {
        const p = state.units[pid];
        if (!p || p.status !== "active" || p.observe_only) continue;
        if (isWeak(p) || hasWeakPrereq(p, seen)) return true;
      }
      return false;
    };

    const pickedIds = new Set<string>();
    const pick = (u: Unit, bucket: SittingBucket) => {
      if (pickedIds.has(u.id) || selected.length >= cap) return;
      pickedIds.add(u.id);
      selected.push({ unit: u, bucket });
    };

    // Pilot quotas for cap=8: 5 urgency + 2 stale-overdue coverage + 1 untouched foundation.
    const freshQuota = cap >= 4 ? 1 : 0;
    const coverageQuota = cap >= 6 ? 2 : cap >= 3 ? 1 : 0;
    const urgencyQuota = Math.max(1, cap - coverageQuota - freshQuota);

    const recentIds = opts.recentIds ?? new Set<string>();

    // 1. Urgency slots: prioritize reviewed urgent due units (unblocked first, lowest p_imm,
    //    gently deprioritizing recently-practiced units only when urgency is nearly tied).
    const reviewedPool = ranked.filter((u) => (scores.get(u.id)?.reviews ?? 0) > 0);
    const urgencySorted = [...reviewedPool].sort((a, b) => {
      const ba = hasWeakPrereq(a) ? 1 : 0;
      const bb = hasWeakPrereq(b) ? 1 : 0;
      if (ba !== bb) return ba - bb;
      const pa = (scores.get(a.id)?.p_imm ?? 0) + (recentIds.has(a.id) ? 0.08 : 0);
      const pb = (scores.get(b.id)?.p_imm ?? 0) + (recentIds.has(b.id) ? 0.08 : 0);
      if (pa !== pb) return pa - pb;
      return (rankIndex.get(a.id) ?? 0) - (rankIndex.get(b.id) ?? 0);
    });
    for (const u of urgencySorted) {
      if (selected.length >= urgencyQuota) break;
      pick(u, "urgency");
    }

    // 2. Stale-overdue coverage slots: overdue reviewed units waiting longest since last probe,
    //    strongly preferring units not seen in recent sittings and not blocked on weak prereqs.
    const coverageSorted = reviewedPool
      .filter((u) => !pickedIds.has(u.id))
      .sort((a, b) => {
        const ra = recentIds.has(a.id) ? 1 : 0;
        const rb = recentIds.has(b.id) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        const ba = hasWeakPrereq(a) ? 1 : 0;
        const bb = hasWeakPrereq(b) ? 1 : 0;
        if (ba !== bb) return ba - bb;
        const la = a.last_probed_at ?? 0;
        const lb = b.last_probed_at ?? 0;
        if (la !== lb) return la - lb;
        return a.found_at - b.found_at;
      });
    let coveragePicked = 0;
    for (const u of coverageSorted) {
      if (coveragePicked >= coverageQuota || selected.length >= cap) break;
      pick(u, "coverage");
      coveragePicked++;
    }

    // 3. Fresh foundation slot(s): untouched units (`reviews === 0`), unblocked foundations first,
    //    preferring units that unlock dependents or have waited longest.
    const dependentCount = new Map<string, number>();
    for (const u of candidates) {
      for (const pid of u.rests_on) {
        dependentCount.set(pid, (dependentCount.get(pid) ?? 0) + 1);
      }
    }
    const freshSorted = ranked
      .filter((u) => !pickedIds.has(u.id) && (scores.get(u.id)?.reviews ?? 0) === 0)
      .sort((a, b) => {
        const ba = hasWeakPrereq(a) ? 1 : 0;
        const bb = hasWeakPrereq(b) ? 1 : 0;
        if (ba !== bb) return ba - bb;
        const ra = recentIds.has(a.id) ? 1 : 0;
        const rb = recentIds.has(b.id) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        const da = dependentCount.get(a.id) ?? 0;
        const db = dependentCount.get(b.id) ?? 0;
        if (da !== db) return db - da;
        return a.found_at - b.found_at;
      });
    let freshPicked = 0;
    for (const u of freshSorted) {
      if (freshPicked >= freshQuota || selected.length >= cap) break;
      pick(u, "fresh");
      freshPicked++;
    }

    // 4. Backfill any unfilled slots from remaining ranked due pool (deprioritizing recentIds softly).
    const backfillPool = ranked
      .filter((u) => !pickedIds.has(u.id))
      .sort((a, b) => {
        const ra = recentIds.has(a.id) ? 1 : 0;
        const rb = recentIds.has(b.id) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        return (rankIndex.get(a.id) ?? 0) - (rankIndex.get(b.id) ?? 0);
      });
    for (const u of backfillPool) {
      if (selected.length >= cap) break;
      pick(u, "backfill");
    }
  }

  if (selected.length === 0) return [];

  // Plan MCQ roles across the selected sitting BEFORE ordering and warming.
  const sittingSize = selected.length;
  let standaloneUsed = Math.max(0, opts.standaloneUsed ?? 0);
  let preliminaryUsed = Math.max(0, opts.preliminaryUsed ?? 0);

  const meta = selected.map(({ unit, bucket }) => {
    const depth = pickDrillDepth(unit, state);
    const modality = pickRepModality(unit, state, depth);
    return {
      unit,
      bucket,
      cluster: clusters.get(unit.id) ?? `unit:${unit.id}`,
      depth,
      modality,
      planned_role: "none" as "standalone" | "preliminary" | "none",
    };
  });

  // Pass 1: assign standalone warm-up MCQs first using honest `preliminaryUsed` so costly coding/formula
  // units that genuinely prefer a preliminary gate are never misclassified as standalone!
  const standaloneClustersUsed = new Set<string>();
  const assignStandalonePass = (requireDistinctCluster: boolean) => {
    for (const item of meta) {
      if (item.planned_role !== "none") continue;
      if (!dueIds.has(item.unit.id)) continue;
      if (requireDistinctCluster && standaloneClustersUsed.has(item.cluster)) continue;
      const dec = decideMcqRole(item.unit, state, item.depth, item.modality, {
        sittingSize,
        compact: opts.compact,
        standaloneUsed,
        preliminaryUsed,
        now: opts.now,
      });
      if (dec.role === "standalone") {
        item.planned_role = "standalone";
        standaloneUsed++;
        standaloneClustersUsed.add(item.cluster);
      }
    }
  };
  assignStandalonePass(true);
  assignStandalonePass(false);

  // Pass 2: assign up to 1 preliminary 2-stage gate among remaining costly-production slots.
  for (const item of meta) {
    if (item.planned_role !== "none") continue;
    if (!dueIds.has(item.unit.id)) continue;
    const dec = decideMcqRole(item.unit, state, item.depth, item.modality, {
      sittingSize,
      compact: opts.compact,
      standaloneUsed: 99, // only consider preliminary role here
      preliminaryUsed,
      now: opts.now,
    });
    if (dec.role === "preliminary") {
      item.planned_role = "preliminary";
      preliminaryUsed++;
    }
  }

  const plannedSlots: PlannedSittingSlot[] = meta.map((m) => ({
    unit_id: m.unit.id,
    bucket: m.bucket,
    cluster: m.cluster,
    planned_role: m.planned_role,
    depth: m.depth,
    modality: m.modality,
  }));

  // Locked sittings keep their exact slot order; fresh sittings apply format rhythm + optional 2-beat arc,
  // then lead with warm-up MCQs followed by coherent A<->B production (keeping arc beats contiguous).
  if (opts.lockedSittingIds && opts.lockedSittingIds.length > 0) {
    return plannedSlots;
  }

  assignSittingFormatRhythm(plannedSlots, unitById, state);

  const warmups = plannedSlots.filter((s) => s.planned_role === "standalone");
  const production = plannedSlots.filter((s) => s.planned_role !== "standalone");
  if (production.length >= 3) {
    formTwoBeatArc(production, unitById, state, scores);
  }
  return [...orderSlotsCoherently(warmups, unitById), ...orderSlotsCoherently(production, unitById)];
}
