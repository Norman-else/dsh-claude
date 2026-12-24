/** The Claude Code model lineup, read from the running CLI instead of pinned
 *  here.
 *
 *  Anthropic ships models between releases of this plugin -- Fable arrived in a
 *  CLI update, not in one of ours -- so a table maintained here is stale the day
 *  it is written, and a model the user can already pick in `/model` is missing
 *  from the DSH selector until someone edits an array. The CLI answers the same
 *  question itself: every session's initialize response carries the lineup it
 *  would show in `/model`, already narrowed to the logged-in account's plan and
 *  to any `availableModels` restriction the settings cascade imposes.
 *
 *  What DSH persists on a session, though, must NOT be a CLI model id. DSH
 *  stores the selector row's id verbatim and matches it back by string
 *  equality, so a concrete id (`claude-fable-5-1[1m]`) turns into a dangling
 *  reference the moment Anthropic bumps the version -- the session keeps
 *  pointing at a row nothing advertises any more, and the composer falls back
 *  to printing the raw id. The selector therefore advertises an alias this
 *  plugin owns (`fable[1m]`), derived from the row rather than tabulated, and
 *  the CLI id it stands for is kept beside it and used only at dispatch.
 */
import {
  query as claudeQuery,
  type ModelInfo,
  type Options as ClaudeOptions,
  type Query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { fetchGatewayModels, type ClaudeGateway, type ClaudeGatewayModel } from './gateway-models.ts'

/** One selectable model, in the shape the adapter advertises to DSH. */
export interface ClaudeModelRow {
  /** Stable selector id, persisted by DSH on the session. An alias this plugin
   *  owns -- never a CLI model id, which changes under it. */
  readonly id: string
  /** The spelling the CLI is actually given for this row. */
  readonly value: string
  readonly name: string
  readonly description: string
  readonly contextWindow?: number
  /** Whether the CLI says this model can run the `auto` permission mode. */
  readonly supportsAutoMode?: boolean
}

/** A 1M-context route spells it in the id (`opus[1m]`, `claude-fable-5-1[1m]`). */
const WIDE_ROUTE = /\[1m\]$/u

/** What the selector shows before the lineup is known -- the probe below failed
 *  or has not answered yet. `default` is the only id that is valid on every
 *  release and plan; the rest are the stable `/model` spellings Claude Code has
 *  kept across releases, and every one of them is a spelling the CLI accepts,
 *  so a session that persists one still dispatches. */
const SEED: readonly ClaudeModelRow[] = [
  { id: 'default', value: 'default', name: 'Default (recommended)', description: '' },
  { id: 'opus[1m]', value: 'opus[1m]', name: 'Opus (1M context)', description: '', contextWindow: 1_000_000 },
  { id: 'opus', value: 'opus', name: 'Opus', description: '' },
  { id: 'fable', value: 'fable', name: 'Fable', description: '' },
  { id: 'sonnet', value: 'sonnet', name: 'Sonnet', description: '' },
  { id: 'haiku', value: 'haiku', name: 'Haiku', description: '' },
]

/** A 1M-context route spells it in the id, so this needs no capacity table
 *  either. It is only a floor: the supervisor overrides it with the window the
 *  CLI reports once a turn has run. */
function declaredContextWindow(row: ModelInfo): number | undefined {
  return WIDE_ROUTE.test(row.resolvedModel ?? row.value) ? 1_000_000 : undefined
}

/**
 * The selector id for one CLI row: the model's family, plus the `[1m]` marker
 * when the route carries one.
 *
 * Derived, never tabulated -- a family this plugin has never heard of gets its
 * id the same way, so a model Anthropic ships tomorrow lands in the selector
 * without an edit here, and a version bump (`claude-fable-5-1` ->
 * `claude-fable-5-2`) leaves an already-persisted selection pointing at the
 * same row. The family is the first non-numeric segment, which covers both
 * spellings Anthropic has used (`claude-fable-5-1`, `claude-3-5-sonnet-…`).
 *
 * Read off `value` alone, never the id it resolves to: `default` names a route
 * whose resolution moves with the account and the release, so folding the
 * resolved `[1m]` in would flip an already-persisted `default` to `default[1m]`
 * the day Anthropic repoints it.
 * @param value - the CLI's own id for the row.
 * @returns the alias to advertise.
 */
export function claudeModelAlias(value: string): string {
  const wide = WIDE_ROUTE.test(value)
  const bare = value.replace(WIDE_ROUTE, '').replace(/^claude-/u, '')
  const family = bare.split('-').find(segment => !/^\d+$/u.test(segment)) ?? bare
  return wide ? `${family}[1m]` : family
}

function projectModel(row: ModelInfo, id: string): ClaudeModelRow {
  const contextWindow = declaredContextWindow(row)
  return {
    id,
    value: row.value,
    name: row.displayName,
    description: row.description,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(row.supportsAutoMode === undefined ? {} : { supportsAutoMode: row.supportsAutoMode }),
  }
}

// ponytail: a module-level latest-value cache, mirroring plan usage. The plugin
// runs one supervisor per Host process and the lineup is account-wide, so
// per-session state would buy nothing.
let latest: readonly ClaudeModelRow[] | undefined
let inflight: Promise<readonly ClaudeModelRow[]> | undefined

/** A third-party gateway, when one is configured. Undefined keeps the
 *  official Claude Code path byte-for-byte. */
let gateway: ClaudeGateway | undefined
let gatewayRows: readonly ClaudeModelRow[] | undefined
let gatewayInflight: Promise<readonly ClaudeModelRow[]> | undefined
let gatewayGeneration = 0

function gatewayDefaultId(current: ClaudeGateway): string {
  if (current.defaultModel.length > 0) return current.defaultModel
  return gatewayRows?.[0]?.id ?? 'default'
}

function gatewayFallbackRows(current: ClaudeGateway): readonly ClaudeModelRow[] {
  const id = current.defaultModel.length > 0 ? current.defaultModel : 'default'
  return [{ id, value: id, name: id === 'default' ? 'Default (recommended)' : id, description: '' }]
}

function gatewayModelRows(models: readonly ClaudeGatewayModel[], current: ClaudeGateway): readonly ClaudeModelRow[] {
  // The gateway's own ids are both the selector id and the dispatch value:
  // unlike Anthropic's lineup there is no alias vocabulary to keep stable.
  const rows: ClaudeModelRow[] = models.map(model => ({
    id: model.id,
    value: model.id,
    name: model.name ?? model.id,
    description: model.description ?? '',
  }))
  if (current.defaultModel.length > 0 && !rows.some(row => row.id === current.defaultModel)) {
    rows.unshift({ id: current.defaultModel, value: current.defaultModel, name: current.defaultModel, description: '' })
  }
  return rows.length === 0 ? gatewayFallbackRows(current) : rows
}

/**
 * Point the catalog at a third-party gateway, or back at Anthropic with
 * `undefined`. Called once at Host start before the catalog is read.
 */
export function configureClaudeGateway(next: ClaudeGateway | undefined): void {
  gatewayGeneration += 1
  gateway = next
  gatewayRows = undefined
  gatewayInflight = undefined
  latest = undefined
  inflight = undefined
}

function ensureGatewayModels(current: ClaudeGateway): Promise<readonly ClaudeModelRow[]> {
  if (gatewayRows !== undefined) return Promise.resolve(gatewayRows)
  if (gatewayInflight !== undefined) return gatewayInflight
  const generation = gatewayGeneration
  gatewayInflight = fetchGatewayModels(current)
    .then(models => {
      const rows = gatewayModelRows(models, current)
      // An empty answer means the endpoint did not serve a model list; keep
      // the fallback ad hoc so the next catalog load asks again.
      if (generation === gatewayGeneration && models.length > 0) gatewayRows = rows
      return rows
    })
    .catch(() => gatewayFallbackRows(current))
    .finally(() => {
      if (generation === gatewayGeneration) gatewayInflight = undefined
    })
  return gatewayInflight
}

/**
 * Learn the lineup from one session's initialize response.
 * @param models - the CLI's own `/model` rows; an empty list is ignored so a
 *   CLI that answers without a catalog cannot blank the selector.
 */
/**
 * The stable aliases, kept in the selector whatever this CLI release lists.
 *
 * The `/model` lineup is not stable across releases: 2.1.280 named Opus only
 * as `opus[1m]`, 2.1.283 only as `opus`. DSH persists a selection as a row id
 * and prints the raw `claude/<id>` for one no row carries, so a lineup that
 * drops an alias strands every session and profile default that picked it.
 * The seed aliases are spellings every release accepts, so they stay
 * selectable -- after the lineup's own rows, under the seed's names.
 * ponytail: the seed is the whole memory; an alias a future release adds and
 * a later one drops would need remembered history.
 */
function withStableAliases(rows: readonly ClaudeModelRow[]): readonly ClaudeModelRow[] {
  const listed = new Set(rows.map(row => row.id))
  return [...rows, ...SEED.filter(row => !listed.has(row.id))]
}

/** Ids a concrete CLI id must not claim: the lineup's own alias rows and the
 *  stable aliases, whose meaning a persisted selection depends on. */
function reservedAliases(models: readonly ModelInfo[]): Set<string> {
  const reserved = new Set(SEED.map(row => row.id))
  for (const row of models) if (claudeModelAlias(row.value) === row.value) reserved.add(row.value)
  return reserved
}

export function recordClaudeModels(models: readonly ModelInfo[]): void {
  if (gateway !== undefined || models.length === 0) return
  const taken = new Set<string>()
  const reserved = reservedAliases(models)
  latest = withStableAliases(models.map(row => {
    const alias = claudeModelAlias(row.value)
    // Two rows of one family in the same lineup (a previous generation kept
    // alongside the current one) cannot share an id; the later row keeps the
    // CLI's own spelling rather than silently shadowing the first.
    // A concrete id (`claude-fable-5`) never takes an alias another row or a
    // persisted selection already means (`fable`): it keeps its own spelling.
    const concrete = alias !== row.value
    const id = taken.has(alias) || (concrete && reserved.has(alias)) ? row.value : alias
    taken.add(id)
    return projectModel(row, id)
  }))
}

/** The lineup to advertise: whatever the CLI last reported, else the seed. */
/** Whether the catalog is the CLI's reported lineup rather than the seed. */
export function claudeLineupKnown(): boolean {
  if (gateway !== undefined) return gatewayRows !== undefined
  return latest !== undefined
}

export function latestClaudeModels(): readonly ClaudeModelRow[] {
  if (gateway !== undefined) return gatewayRows ?? gatewayFallbackRows(gateway)
  return latest ?? SEED
}

/** A throwaway probe should not outlive a wedged CLI. */
export const CLAUDE_MODEL_PROBE_TIMEOUT_MS = 20_000

/**
 * Read the lineup from a throwaway CLI process.
 *
 * Waiting for a session to start is too late: DSH loads the model catalog once
 * per Host generation, at connect, and does not reload it when this plugin
 * later learns the real lineup. A selector left on the seed until then hands
 * out seed ids, which is exactly how a session ends up persisting an id the
 * next launch cannot resolve. This query carries no tools, no permission
 * bridge and no session binding: it starts, reports what `/model` would show,
 * and is killed -- no prompt is ever sent, so it costs no tokens.
 * @param executablePath - the resolved CLI, or '' to let the SDK find it.
 * @param factory - test seam for the SDK query.
 * @returns the CLI's own `/model` rows.
 */
export async function probeClaudeModels(
  executablePath: string,
  factory: (params: { prompt: AsyncIterable<SDKUserMessage>; options: ClaudeOptions }) => Query = claudeQuery,
): Promise<readonly ModelInfo[]> {
  const lifetime = new AbortController()
  const timer = setTimeout(() => lifetime.abort(), CLAUDE_MODEL_PROBE_TIMEOUT_MS)
  timer.unref?.()
  // The SDK ends a query as soon as its prompt stream closes, so hold the
  // stream open and let the abort below tear the process down instead.
  const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<never>(() => {})
  })()
  const query = factory({
    prompt,
    options: {
      cwd: process.cwd(),
      abortController: lifetime,
      ...(executablePath.length === 0 ? {} : { pathToClaudeCodeExecutable: executablePath }),
    },
  })
  try {
    void (async () => { for await (const _ of query) { /* drain */ } })().catch(() => undefined)
    // Aborting tears the probe process down, but the SDK's pending
    // initialization is not documented to settle with it, and an unsettled one
    // would hang the catalog load (and the browser connection serving it) for
    // the life of the Host. The deadline is therefore enforced here too.
    const initialization = await Promise.race([
      query.initializationResult(),
      new Promise<never>((_resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error('dsh-claude: the model lineup probe did not answer in time')),
          CLAUDE_MODEL_PROBE_TIMEOUT_MS,
        )
        deadline.unref?.()
      }),
    ])
    return initialization.models
  } finally {
    clearTimeout(timer)
    lifetime.abort()
  }
}

/**
 * The lineup, learning it from the CLI the first time DSH asks for the catalog.
 * @param probe - reads the CLI's rows; a failure leaves the seed in place and
 *   is retried on the next catalog load.
 * @returns the rows to advertise, never rejecting.
 */
export function ensureClaudeModels(probe: () => Promise<readonly ModelInfo[]>): Promise<readonly ClaudeModelRow[]> {
  if (gateway !== undefined) return ensureGatewayModels(gateway)
  if (latest !== undefined) return Promise.resolve(latest)
  inflight ??= probe()
    .then(models => { recordClaudeModels(models) })
    .catch(() => undefined)
    .then(() => {
      inflight = undefined
      return latestClaudeModels()
    })
  return inflight
}

/**
 * Look one id up in the current lineup.
 * @param id - the id DSH persisted on the session, which may be an alias, a
 *   concrete CLI id persisted before this plugin aliased anything, or a row the
 *   running CLI no longer lists.
 * @returns the row, or undefined when the lineup does not cover the id.
 */
export function claudeModelRow(id: string): ClaudeModelRow | undefined {
  const rows = latestClaudeModels()
  return rows.find(row => row.id === id)
    ?? rows.find(row => row.value === id)
    ?? rows.find(row => row.id === claudeModelAlias(id))
}

/**
 * The selector id DSH should persist for a model it is about to record.
 *
 * DSH matches a persisted selection to a catalog row by exact id and prints
 * the raw `provider/model` for one no row carries. Whatever the lineup can map
 * -- a concrete CLI id (`claude-fable-5-1[1m]`), a version-bumped one, a row's
 * own id -- is written back as that row's id, so the next header and the
 * profile default carry a spelling the selector can show. An id the lineup
 * does not cover is returned unchanged: it still dispatches, and a guess would
 * change which model runs.
 */
export function canonicalClaudeModelId(id: string): string {
  const row = claudeModelRow(id)
  if (row !== undefined) return row.id
  if (gateway !== undefined) return gatewayDefaultId(gateway)
  return id
}

/**
 * The spelling to hand the CLI for one selector id.
 * @param id - the id DSH persisted on the session.
 * @returns the CLI's own id, or the selector id itself when the lineup does not
 *   cover it -- the seed vocabulary is made of spellings the CLI accepts, and a
 *   session persisted before this plugin aliased anything already holds one.
 */
export function claudeModelValue(id: string): string {
  const row = claudeModelRow(id)
  if (row !== undefined) return row.value
  if (gateway !== undefined) return gatewayDefaultId(gateway)
  return id
}

/**
 * The model to hand the CLI for an auxiliary call that asks for an Anthropic
 * shorthand (title, branch name, prompt assist). A gateway does not serve
 * those aliases, so use its configured default model instead.
 */
export function gatewaySafeClaudeModel(alias: string): string {
  return gateway === undefined ? alias : gatewayDefaultId(gateway)
}

/** Test seam: drop the learned lineup. */
export function resetClaudeModels(): void {
  latest = undefined
  inflight = undefined
  gatewayGeneration += 1
  gateway = undefined
  gatewayRows = undefined
  gatewayInflight = undefined
}
