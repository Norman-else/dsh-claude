/** Third-party Anthropic-compatible gateways.
 *
 *  When Claude Code is pointed at a non-Anthropic endpoint (through
 *  `ANTHROPIC_BASE_URL` in the environment or in `~/.claude/settings.json`),
 *  the CLI's own `/model` lineup describes models the gateway may not serve:
 *  dispatching an Anthropic alias there is billed as whatever the gateway
 *  maps it to, which on DeepSeek is the most expensive model. The selector
 *  therefore advertises the ids the gateway reports at its `/models`
 *  endpoint, and only when the endpoint is not Anthropic. Official Claude
 *  accounts keep the CLI's lineup untouched.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** One model a gateway reports. */
export interface ClaudeGatewayModel {
  readonly id: string
  readonly name?: string
  readonly description?: string
}

/** A configured Anthropic-compatible gateway. */
export interface ClaudeGateway {
  readonly baseUrl: string
  readonly authToken: string
  /** The model the CLI is configured to run when nothing is selected. */
  readonly defaultModel: string
  /** Test seam for the global fetch. */
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export const GATEWAY_MODEL_TIMEOUT_MS = 5_000
const MAX_SETTINGS_BYTES = 256 * 1024
const MAX_GATEWAY_MODELS = 200
const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
] as const

type Env = Readonly<Record<string, string | undefined>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read the subset of Claude Code settings this module needs, without ever
 *  surfacing the file's contents or its token. A missing or malformed file
 *  reads as empty. */
function readSettingsEnv(settingsFile: string): Readonly<Record<string, string>> {
  try {
    const text = readFileSync(settingsFile, 'utf8')
    if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) return {}
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return {}
    const merged = isRecord(parsed.env) ? { ...parsed, ...parsed.env } : parsed
    const values: Record<string, string> = {}
    for (const key of ENV_KEYS) {
      const value = merged[key]
      if (typeof value === 'string') values[key] = value
    }
    return values
  } catch {
    return {}
  }
}

/** Whether a base URL addresses Anthropic's own API. */
export function isOfficialAnthropicEndpoint(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl)
    return hostname === 'anthropic.com' || hostname.endsWith('.anthropic.com')
  } catch {
    return false
  }
}

/**
 * Detect a third-party gateway from the same environment Claude Code reads.
 * Environment variables win over `~/.claude/settings.json`, as they do for the
 * CLI. Returns undefined for an official Anthropic endpoint (or no endpoint
 * at all), which keeps the CLI-reported lineup in charge.
 */
export function detectClaudeGateway(
  env: Env = process.env,
  settingsFile: string = join(homedir(), '.claude', 'settings.json'),
): ClaudeGateway | undefined {
  const settings = readSettingsEnv(settingsFile)
  const pick = (key: typeof ENV_KEYS[number]): string => {
    const fromEnv = env[key]?.trim() ?? ''
    return fromEnv.length > 0 ? fromEnv : (settings[key] ?? '').trim()
  }
  const baseUrl = pick('ANTHROPIC_BASE_URL')
  if (baseUrl.length === 0 || isOfficialAnthropicEndpoint(baseUrl)) return undefined
  try {
    const { protocol } = new URL(baseUrl)
    if (protocol !== 'https:' && protocol !== 'http:') return undefined
  } catch {
    return undefined
  }
  const authToken = pick('ANTHROPIC_AUTH_TOKEN').length > 0
    ? pick('ANTHROPIC_AUTH_TOKEN')
    : pick('ANTHROPIC_API_KEY')
  return { baseUrl, authToken, defaultModel: pick('ANTHROPIC_MODEL') }
}

/** Candidate `/models` URLs for a gateway base URL, most specific first.
 *  Anthropic-compatible bases commonly end in `/anthropic` (DeepSeek) or
 *  `/api/v1`; the model list usually lives at the origin's `/models` or beside
 *  the versioned base. */
export function gatewayModelsUrls(baseUrl: string): readonly string[] {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return []
  }
  const path = url.pathname.replace(/\/+$/u, '').replace(/\/anthropic$/iu, '')
  const root = `${url.origin}/models`
  const candidates = path.length === 0
    ? [root, `${url.origin}/v1/models`]
    : path.endsWith('/v1')
      ? [`${url.origin}${path}/models`, root]
      : [root, `${url.origin}${path}/models`, `${url.origin}${path}/v1/models`]
  return [...new Set(candidates)]
}

function modelArray(body: unknown): readonly unknown[] {
  if (Array.isArray(body)) return body
  if (!isRecord(body)) return []
  if (Array.isArray(body.data)) return body.data
  if (Array.isArray(body.models)) return body.models
  return []
}

/** Parse the common `/models` response shapes: `{ data: [...] }` (OpenAI),
 *  `{ models: [...] }` or a bare array; entries are objects with `id` or
 *  strings. */
export function parseGatewayModels(body: unknown): readonly ClaudeGatewayModel[] {
  const seen = new Set<string>()
  const models: ClaudeGatewayModel[] = []
  for (const entry of modelArray(body)) {
    const raw = typeof entry === 'string' ? entry : isRecord(entry) && typeof entry.id === 'string' ? entry.id : undefined
    const id = raw?.trim() ?? ''
    if (id.length === 0 || id.length > 256 || seen.has(id)) continue
    seen.add(id)
    if (typeof entry === 'string') {
      models.push({ id })
    } else {
      const record = entry as Record<string, unknown>
      const display = typeof record.display_name === 'string' && record.display_name.trim().length > 0
        ? record.display_name.trim()
        : typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim() : undefined
      const description = typeof record.description === 'string' && record.description.length > 0 ? record.description : undefined
      models.push({ id, ...(display === undefined ? {} : { name: display }), ...(description === undefined ? {} : { description }) })
    }
    if (models.length >= MAX_GATEWAY_MODELS) break
  }
  return models
}

/** Ask the gateway which model ids it serves. Never rejects: an unreachable or
 *  non-model endpoint yields an empty list so the caller can fall back. */
export async function fetchGatewayModels(
  gateway: ClaudeGateway,
  timeoutMs: number = GATEWAY_MODEL_TIMEOUT_MS,
): Promise<readonly ClaudeGatewayModel[]> {
  const fetchImpl = gateway.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return []
  const signal = AbortSignal.timeout(timeoutMs)
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (gateway.authToken.length > 0) headers.Authorization = `Bearer ${gateway.authToken}`
  for (const url of gatewayModelsUrls(gateway.baseUrl)) {
    try {
      const response = await fetchImpl(url, { headers, signal })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        continue
      }
      const models = parseGatewayModels(await response.json())
      if (models.length > 0) return models
    } catch {
      // Try the next candidate; a timeout aborts the remaining ones too.
    }
  }
  return []
}
