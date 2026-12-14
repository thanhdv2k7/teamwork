import { randomInt } from "node:crypto";

/**
 * Display-only character pool (never used as a routing address; Paseo UUIDs remain the sole
 * transport identity). Starts with the 12 Angels and 12 Gods of Destruction from Dragon Ball Super,
 * followed by iconic Dragon Ball characters. When all base names are taken (e.g. unarchived
 * agents), generation suffixes (`whis-2`, `beerus-2`, `goku-2`, ...) scale without bound and never
 * reuse a previously claimed alias.
 */
export const ANGELS = [
  "whis", "vados", "marcarita", "kusu", "korn", "mojito",
  "awamo", "sour", "camparri", "cognac", "cukatail", "martinu",
] as const;

export const DESTROYERS = [
  "beerus", "champa", "belmod", "quitela", "heles", "iwan",
  "mosco", "arak", "liquiir", "sidra", "rumsshi", "giin",
] as const;

export const ORCHESTRATOR_ALIAS = "zeno";

export const DRAGON_BALL_EXTRA = [
  "goku", "vegeta", "gohan", "piccolo", "trunks", "frieza",
  "broly", "hit", "jiren", "cell", "buu", "bulma",
  "krillin", "bardock", "daishinkan", "goten", "tien", "yamcha",
  "videl", "zamasu", "gogeta", "vegito", "toppo", "dyspo",
  "caulifla", "kale", "cabba", "android17", "android18", "roshi",
  "shenron", "dende", "cooler", "janemba", "ginyu", "pan", "gokublack",
] as const;

export const DRAGON_BALL_NAMES = [...ANGELS, ...DESTROYERS, ...DRAGON_BALL_EXTRA] as const;

const DRAGON_BALL_SET = new Set<string>(DRAGON_BALL_NAMES);

const TIERS: readonly (readonly string[])[] = [
  [...ANGELS, ...DESTROYERS],
  DRAGON_BALL_EXTRA,
];

export const NAME_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;

/** Picks a display alias from the Dragon Ball pool; `generation > 1` appends `-<generation>`. */
export function generateAlias(generation = 1, random: (max: number) => number = randomInt): string {
  const base = DRAGON_BALL_NAMES[random(DRAGON_BALL_NAMES.length)]!;
  return generation > 1 ? `${base}-${generation}` : base;
}

/** Normalizes a requested alias (`@Whis` → `whis`), or null when it is not a valid alias. */
export function normalizeAlias(requested: string | null | undefined): string | null {
  const alias = requested?.trim().replace(/^@/, "").toLowerCase();
  return alias && NAME_PATTERN.test(alias) ? alias : null;
}

function shuffled(items: readonly string[], random: (max: number) => number): string[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = random(i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Finds a free display alias `claim` accepts. A valid requested alias is tried first; then the 12
 * Angels + 12 Destroyers, then the wider Dragon Ball cast. Once every base name is held (including
 * unarchived agents), numbered generations (`whis-2`, `beerus-2`, `whis-3`, ...) continue without
 * ever reusing an old alias or running out. `claim` must be atomic.
 */
export function assignAlias(claim: (alias: string) => boolean, requested?: string | null, random: (max: number) => number = randomInt): string {
  const wanted = normalizeAlias(requested);
  if (wanted) return assignSeriesAlias(claim, wanted);
  for (let generation = 1; ; generation++) {
    const suffix = generation === 1 ? "" : `-${generation}`;
    for (const tier of TIERS) {
      for (const base of shuffled(tier, random)) {
        const candidate = `${base}${suffix}`;
        if (NAME_PATTERN.test(candidate) && claim(candidate)) return candidate;
      }
    }
    if (generation > 10_000) throw new Error("teamwork: could not find a free alias");
  }
}

/** Extracts an explicit leading Dragon Ball alias from a title (`@daishinkan · U6 & U7` or `Daishinkan · U6 & U7` → `daishinkan`). */
export function requestedAliasFromTitle(title: string | null | undefined): string | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^@?([a-z][a-z0-9-]{1,23})(?: · |:\s*|$)/i);
  const alias = match ? normalizeAlias(match[1]) : null;
  return alias && DRAGON_BALL_SET.has(alias) ? alias : null;
}

/** Claims `base`, then `base-2`, `base-3`, ... for reserved role identities like `Zeno`. */
export function assignSeriesAlias(claim: (alias: string) => boolean, base: string): string {
  const root = normalizeAlias(base) ?? ORCHESTRATOR_ALIAS;
  if (claim(root)) return root;
  for (let generation = 2; generation <= 10_000; generation++) {
    const candidate = `${root}-${generation}`;
    if (NAME_PATTERN.test(candidate) && claim(candidate)) return candidate;
  }
  throw new Error(`teamwork: could not claim series alias for ${root}`);
}

/** Display name for tab titles without `@` (`whis` → `Whis`, `zeno-2` → `Zeno-2`). */
export function displayName(name: string): string {
  return name ? `${name[0]!.toUpperCase()}${name.slice(1)}` : name;
}

/** Mention tag used when agents address or reference each other (`@whis`, `@whis implementer`). */
export function tag(name: string, role?: string | null): string {
  return role ? `@${name} ${role}` : `@${name}`;
}

const AT_TAGGED = /^@[a-z][a-z0-9-]*( [a-z][\w-]*)?(?: · |:\s*|$)/i;
const PLAIN_TAGGED = /^([a-z][a-z0-9-]*?)(?:-\d+)?(?: [a-z][\w-]*)?(?: · |:\s*)/i;
const PLAIN_EXACT = /^([a-z][a-z0-9-]*?)(?:-\d+)?$/i;

function isKnownAliasBase(word: string): boolean {
  const lower = word.toLowerCase();
  return DRAGON_BALL_SET.has(lower) || lower === ORCHESTRATOR_ALIAS;
}

function stripLeadingTag(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return "";
  if (AT_TAGGED.test(trimmed)) return trimmed.replace(AT_TAGGED, "").trim();
  const plain = trimmed.match(PLAIN_TAGGED);
  if (plain && isKnownAliasBase(plain[1]!)) return trimmed.slice(plain[0].length).trim();
  const exact = trimmed.match(PLAIN_EXACT);
  if (exact && isKnownAliasBase(exact[1]!)) return "";
  return trimmed;
}

/** `Whis implementer · Fix login` (clean tab title without `@`; agents still mention each other as `@whis`). */
export function taggedTitle(name: string, role: string | null | undefined, title: string | null | undefined): string {
  const label = role ? `${displayName(name)} ${role}` : displayName(name);
  const rest = stripLeadingTag(title ?? "");
  return rest ? `${label} · ${rest}` : label;
}
