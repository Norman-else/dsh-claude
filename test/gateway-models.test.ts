import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeCodeAdapter } from '../src/adapter.ts'
import { detectClaudeGateway, fetchGatewayModels, gatewayModelsUrls, isOfficialAnthropicEndpoint, parseGatewayModels, type ClaudeGateway } from '../src/gateway-models.ts'
import {
  canonicalClaudeModelId,
  claudeLineupKnown,
  claudeModelValue,
  configureClaudeGateway,
  ensureClaudeModels,
  gatewaySafeClaudeModel,
  latestClaudeModels,
  recordClaudeModels,
  resetClaudeModels,
} from '../src/model-catalog.ts'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function gateway(fetch: ClaudeGateway['fetch'], defaultModel = 'deepseek-flash'): ClaudeGateway {
  return { baseUrl: 'https://api.deepseek.com/anthropic', authToken: 'test-token', defaultModel, ...(fetch === undefined ? {} : { fetch }) }
}

function adapter(): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(
    { contextWindow: () => undefined } as never,
    { currentInitiator: () => ({ id: 'session-1' }), get: () => ({ id: 'session-1' }) } as never,
    {} as never,
    () => 'claude',
  )
}

describe('gateway detection', () => {
  afterEach(() => { resetClaudeModels() })

  it('recognizes only non-Anthropic base URLs as gateways', () => {
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com')).toBe(true)
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com/v1')).toBe(true)
    expect(isOfficialAnthropicEndpoint('https://api.deepseek.com/anthropic')).toBe(false)
    expect(isOfficialAnthropicEndpoint('not a url')).toBe(false)
    expect(detectClaudeGateway({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, '')).toBeUndefined()
    expect(detectClaudeGateway({ ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_MODEL: 'deepseek-flash' }, '')).toEqual({
      baseUrl: 'https://api.deepseek.com/anthropic',
      authToken: 't',
      defaultModel: 'deepseek-flash',
    })
  })

  it('reads Claude Code settings and lets environment variables win', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-claude-gateway-'))
    try {
      const settingsFile = join(dir, 'settings.json')
      writeFileSync(settingsFile, JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'from-settings',
          ANTHROPIC_MODEL: 'settings-model',
        },
      }))
      expect(detectClaudeGateway({}, settingsFile)).toEqual({
        baseUrl: 'https://gateway.example/anthropic',
        authToken: 'from-settings',
        defaultModel: 'settings-model',
      })
      expect(detectClaudeGateway({ ANTHROPIC_BASE_URL: 'https://env.example', ANTHROPIC_MODEL: 'env-model' }, settingsFile)).toEqual({
        baseUrl: 'https://env.example',
        authToken: 'from-settings',
        defaultModel: 'env-model',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('derives candidate model-list URLs from the base URL', () => {
    expect(gatewayModelsUrls('https://api.deepseek.com/anthropic')).toEqual([
      'https://api.deepseek.com/models',
      'https://api.deepseek.com/v1/models',
    ])
    expect(gatewayModelsUrls('https://example.com/api/v1')).toEqual([
      'https://example.com/api/v1/models',
      'https://example.com/models',
    ])
    expect(gatewayModelsUrls('https://example.com/custom/')).toEqual([
      'https://example.com/models',
      'https://example.com/custom/models',
      'https://example.com/custom/v1/models',
    ])
  })
})

describe('gateway model-list responses', () => {
  it('reads OpenAI-style, models-style and bare arrays, de-duplicating ids', () => {
    expect(parseGatewayModels({
      data: [
        { id: ' deepseek-flash ', display_name: 'DeepSeek Flash' },
        { id: 'deepseek-flash' },
        { id: '' },
        { name: 'missing id' },
        'deepseek-v4-pro',
      ],
    })).toEqual([
      { id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { id: 'deepseek-v4-pro' },
    ])
    expect(parseGatewayModels({ models: [{ id: 'm1', name: 'Model One', description: 'desc' }] })).toEqual([
      { id: 'm1', name: 'Model One', description: 'desc' },
    ])
    expect(parseGatewayModels(['a'])).toEqual([{ id: 'a' }])
    expect(parseGatewayModels({ unexpected: true })).toEqual([])
  })

  it('tries each candidate URL with the gateway token until one answers', async () => {
    const calls: Array<{ url: string; authorization: string | undefined }> = []
    const models = await fetchGatewayModels(gateway(async (url, init) => {
      calls.push({ url, authorization: new Headers(init?.headers).get('authorization') ?? undefined })
      return url.endsWith('/models') && calls.length === 1
        ? json({ error: 'not here' }, 404)
        : json({ data: [{ id: 'deepseek-flash' }] })
    }))
    expect(calls).toEqual([
      { url: 'https://api.deepseek.com/models', authorization: 'Bearer test-token' },
      { url: 'https://api.deepseek.com/v1/models', authorization: 'Bearer test-token' },
    ])
    expect(models).toEqual([{ id: 'deepseek-flash' }])
  })
})

describe('gateway model catalog', () => {
  afterEach(() => { resetClaudeModels() })

  it('advertises the gateway models instead of the CLI lineup, and normalizes stale ids', async () => {
    configureClaudeGateway(gateway(async () => json({
      data: [
        { id: 'deepseek-flash', display_name: 'DeepSeek Flash' },
        { id: 'deepseek-v4-pro', display_name: 'DeepSeek Pro' },
      ],
    })))
    const probe = vi.fn(async () => [{ value: 'opus', displayName: 'Opus', description: '' }])
    const rows = await ensureClaudeModels(probe)
    expect(probe).not.toHaveBeenCalled()
    expect(rows.map(row => ({ id: row.id, value: row.value, name: row.name }))).toEqual([
      { id: 'deepseek-flash', value: 'deepseek-flash', name: 'DeepSeek Flash' },
      { id: 'deepseek-v4-pro', value: 'deepseek-v4-pro', name: 'DeepSeek Pro' },
    ])
    // A CLI session reporting Anthropic's lineup must not overwrite the gateway's.
    recordClaudeModels([{ value: 'opus', displayName: 'Opus', description: '' }])
    expect(latestClaudeModels().map(row => row.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(canonicalClaudeModelId('default')).toBe('deepseek-flash')
    expect(canonicalClaudeModelId('opus')).toBe('deepseek-flash')
    expect(canonicalClaudeModelId('deepseek-v4-pro')).toBe('deepseek-v4-pro')
    expect(claudeModelValue('opus')).toBe('deepseek-flash')
    expect(claudeModelValue('default')).toBe('deepseek-flash')
    expect(claudeModelValue('deepseek-v4-pro')).toBe('deepseek-v4-pro')
    expect(gatewaySafeClaudeModel('haiku')).toBe('deepseek-flash')
    expect(gatewaySafeClaudeModel('sonnet')).toBe('deepseek-flash')
    const resolved = await adapter().resolveModel('claude', 'deepseek-v4-pro')
    expect(resolved.name).toBe('DeepSeek Pro')
    expect(resolved.reasoning?.efforts).toHaveLength(7)
  })

  it('adds the configured default model when the gateway does not list it', async () => {
    configureClaudeGateway(gateway(async () => json({ data: [{ id: 'deepseek-flash' }] }), 'deepseek-v4-pro'))
    const rows = await ensureClaudeModels(async () => [])
    expect(rows.map(row => row.id)).toEqual(['deepseek-v4-pro', 'deepseek-flash'])
  })

  it('falls back to the configured default while a gateway is unreachable, then retries', async () => {
    let attempts = 0
    let reachable = false
    configureClaudeGateway(gateway(async () => {
      attempts += 1
      if (!reachable) throw new Error('unreachable')
      return json({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] })
    }))
    const first = await ensureClaudeModels(async () => [])
    expect(first.map(row => row.id)).toEqual(['deepseek-flash'])
    expect(claudeLineupKnown()).toBe(false)
    expect(attempts).toBeGreaterThan(0)
    reachable = true
    const second = await ensureClaudeModels(async () => [])
    expect(second.map(row => row.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(claudeLineupKnown()).toBe(true)
  })

  it('returns to the official Claude lineup when the gateway is cleared', async () => {
    configureClaudeGateway(gateway(async () => json({ data: [{ id: 'deepseek-flash' }] })))
    await ensureClaudeModels(async () => [])
    resetClaudeModels()
    expect(latestClaudeModels().map(row => row.id)).toEqual(['default', 'opus[1m]', 'opus', 'fable', 'sonnet', 'haiku'])
    expect(canonicalClaudeModelId('opus')).toBe('opus')
    expect(gatewaySafeClaudeModel('haiku')).toBe('haiku')
  })
})
