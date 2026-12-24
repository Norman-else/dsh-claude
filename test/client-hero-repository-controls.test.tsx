// @vitest-environment jsdom
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement } = await import('react')
  return {
    IconBranchOutlineRegular: () => <svg data-icon="branch" />,
    IconCheckOutlineRegular: () => <svg data-icon="check" />,
    IconChevronDownOutlineRegular: () => <svg data-icon="chevron-down" />,
    IconRefreshOutlineRegular: () => <svg data-icon="refresh" />,
    IconSearchOutlineRegular: () => <svg data-icon="search" />,
    // The real primitive clones its anchor; mirror that so the markup shows
    // which element carries the bubble.
    Tooltip: ({ label, children }: { label: string; children: React.ReactElement }) =>
      cloneElement(children, { 'data-tooltip': label } as Record<string, unknown>),
  }
})

import {
  branchMenuNavigationIndex,
  ClaudeHeroRepositoryCapsule,
  filterRepositoryBranches,
  refreshedBranchSelection,
  repositoryBranchOptions,
  selectedBranchFirst,
  toggleTicketSelection,
  WorktreeProgressCard,
} from '../src/client/ClaudeHeroRepositoryControls.tsx'
import { retainsClaudeHeroPortal } from '../src/client/hero-dom-bridge.ts'
import type { JiraTicket } from '../src/client/jira-api.ts'
import { en, type ClaudeCodeSettingsKey } from '../src/client/locales.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true
// jsdom has no layout, so the menu's scroll-into-view of the active row throws.
Element.prototype.scrollIntoView = vi.fn()

let mountedRoot: Root | undefined

function mountCapsule(props: Partial<Parameters<typeof ClaudeHeroRepositoryCapsule>[0]> = {}): { container: HTMLElement; menu: HTMLElement } {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  mountedRoot = root
  act(() => {
    root.render(<ClaudeHeroRepositoryCapsule
      branches={['main', 'feature/payments']}
      selected="main"
      worktree={false}
      busy={false}
      menuOpen
      worktreeLabel="Worktree"
      searchPlaceholder="Search branches"
      emptySearchLabel="No matching branches"
      refreshLabel="Refresh remote branches"
      refreshing={false}
      onRefresh={vi.fn()}
      onMenuOpenChange={vi.fn()}
      onSelect={vi.fn()}
      onWorktreeChange={vi.fn()}
      {...props}
    />)
  })
  const menu = document.querySelector<HTMLElement>('[role="menu"]')
  if (menu === null) throw new Error('the branch menu is missing')
  return { container, menu }
}

afterEach(() => {
  if (mountedRoot !== undefined) {
    act(() => { mountedRoot?.unmount() })
    mountedRoot = undefined
  }
  document.body.innerHTML = ''
})

describe('Claude hero repository capsule', () => {
  it('uses DSH menu and custom checkbox semantics without native form controls', () => {
    const markup = renderToStaticMarkup(<ClaudeHeroRepositoryCapsule
      branches={['main', 'feature/payments']}
      selected="feature/payments"
      worktree
      busy={false}
      menuOpen={false}
      worktreeLabel="Worktree"
      searchPlaceholder="Search branches"
      emptySearchLabel="No matching branches"
      refreshLabel="Refresh remote branches"
      refreshing={false}
      onRefresh={vi.fn()}
      onMenuOpenChange={vi.fn()}
      onSelect={vi.fn()}
      onWorktreeChange={vi.fn()}
    />)

    expect(markup).toContain('aria-haspopup="menu"')
    expect(markup).toContain('feature/payments')
    expect(markup).toContain('role="checkbox"')
    expect(markup).toContain('aria-checked="true"')
    expect(markup).toContain('Worktree')
    expect(markup).toContain('width:15px')
    expect(markup).toContain('background:var(--dsw-static-blue-450)')
    expect(markup).toContain('viewBox="0 0 12 12"')
    expect(markup).not.toContain('<select')
    expect(markup).not.toContain('<input')
    expect(markup).not.toContain('>Branch<')
    expect(markup).not.toContain('>分支<')
  })

  it('renders a searchable menu portalled to body with its own scrolling viewport', () => {
    const { container, menu } = mountCapsule({
      branches: ['main', 'feature/a', 'feature/b', 'feature/c', 'feature/d', 'feature/e'],
    })

    // The hero's scrollport and stacking ancestors must not clip the card.
    expect(menu.parentElement).toBe(document.body)
    expect(container.contains(menu)).toBe(false)
    expect(menu.style.position).toBe('fixed')
    expect(menu.style.zIndex).toBe('1200')
    expect(menu.querySelector('input[type="search"]')?.getAttribute('aria-label')).toBe('Search branches')
    const list = menu.lastElementChild as HTMLElement
    expect(list.style.overflowY).toBe('auto')
    expect(parseInt(list.style.maxHeight, 10)).toBeLessThanOrEqual(320)
  })

  it('offers a refresh control that reports failure without dropping the loaded branches', () => {
    const { menu } = mountCapsule({
      branches: ['main', 'origin/feature/a'],
      refreshNotice: { tone: 'error', text: 'Git could not refresh remote references.' },
    })

    const refresh = menu.querySelector<HTMLButtonElement>('button[aria-label="Refresh remote branches"]')
    expect(refresh).not.toBeNull()
    // The design system's bubble, not the browser's unstyled native one.
    expect(refresh?.getAttribute('data-tooltip')).toBe('Refresh remote branches')
    expect(refresh?.hasAttribute('title')).toBe(false)
    expect(menu.querySelector('[role="alert"]')?.textContent).toBe('Git could not refresh remote references.')
    // A failed fetch must leave the already-loaded branches selectable.
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map(item => item.textContent)).toContain('origin/feature/a')
    expect(refresh?.disabled).toBe(false)
  })

  it('says a refresh happened even when it changed nothing', () => {
    const { menu } = mountCapsule({
      branches: ['main'],
      refreshNotice: { tone: 'done', text: 'Refreshed · 1 branch' },
    })

    // An unchanged list is the common case; without this the click reads as dead.
    expect(menu.querySelector('[role="status"]')?.textContent).toBe('Refreshed · 1 branch')
  })

  it('disables the refresh control while the host is fetching', () => {
    const { menu } = mountCapsule({
      branches: ['main'],
      refreshing: true,
      refreshNotice: { tone: 'busy', text: 'Refreshing remote branches…' },
    })

    const refresh = menu.querySelector<HTMLButtonElement>('button[aria-label="Refresh remote branches"]')
    expect(refresh?.disabled).toBe(true)
    expect(refresh?.getAttribute('aria-busy')).toBe('true')
    expect(menu.querySelector('[role="status"]')?.textContent).toBe('Refreshing remote branches…')
  })

  it('keeps the chosen branch across a refresh unless the prune removed it', () => {
    const list = { root: '/repo', current: 'main', dirty: false, branches: ['main'], remoteBranches: ['origin/psos-5697'] }
    expect(refreshedBranchSelection(list, 'origin/psos-5697')).toBe('origin/psos-5697')
    expect(refreshedBranchSelection(list, 'origin/deleted')).toBe('main')
    // Detached HEAD has no current branch to fall back to.
    expect(refreshedBranchSelection({ root: '/repo', dirty: false, branches: ['main'], remoteBranches: [] }, 'origin/deleted')).toBe('main')
  })

  it('always combines local and remote-tracking branches with local precedence', () => {
    expect(repositoryBranchOptions({
      root: '/repo', current: 'main', dirty: false,
      branches: ['main', 'origin/local-name'],
      remoteBranches: ['origin/feature/a', 'origin/local-name'],
    })).toEqual(['main', 'origin/local-name', 'origin/feature/a'])
  })

  it('puts the selected branch first and supports wrapping keyboard navigation', () => {
    expect(selectedBranchFirst(['feature/a', 'main', 'origin/main'], 'main')).toEqual(['main', 'feature/a', 'origin/main'])
    expect(branchMenuNavigationIndex(0, 3, 'ArrowDown')).toBe(1)
    expect(branchMenuNavigationIndex(0, 3, 'ArrowUp')).toBe(2)
    expect(branchMenuNavigationIndex(1, 3, 'Home')).toBe(0)
    expect(branchMenuNavigationIndex(1, 3, 'End')).toBe(2)
  })

  it('renders staged Worktree progress independently from the branch controls', () => {
    const t = (key: ClaudeCodeSettingsKey): string => en[key]
    const markup = renderToStaticMarkup(<WorktreeProgressCard
      stage="creating-workspace"
      t={t}
      onDismiss={vi.fn()}
    />)

    expect(markup).toContain('role="status"')
    expect(markup).toContain('Creating Worktree')
    expect(markup).toContain('Creating DSH Workspace')
    expect(markup).toContain('Checking repository and branch')
    expect(markup).toContain('Saving Worktree state')
    expect(markup).not.toContain('Dismiss Worktree progress')
    expect(markup).not.toContain('Preparing repository')
  })

  it('renders a persistent dismissible Worktree failure', () => {
    const t = (key: ClaudeCodeSettingsKey): string => en[key]
    const markup = renderToStaticMarkup(<WorktreeProgressCard
      stage="fetching"
      error="Git could not refresh remote references."
      t={t}
      onDismiss={vi.fn()}
    />)

    expect(markup).toContain('role="alert"')
    expect(markup).toContain('Worktree creation failed')
    expect(markup).toContain('Git could not refresh remote references.')
    expect(markup).toContain('aria-label="Dismiss Worktree progress"')
  })

  it('toggles ticket selection by key and preserves order', () => {
    const first: JiraTicket = { key: 'PSOS-1', summary: 'One', url: 'https://x/browse/PSOS-1' }
    const second: JiraTicket = { key: 'PSOS-2', summary: 'Two', url: 'https://x/browse/PSOS-2' }
    const one = toggleTicketSelection([], first)
    const two = toggleTicketSelection(one, second)
    expect(two.map(ticket => ticket.key)).toEqual(['PSOS-1', 'PSOS-2'])
    expect(toggleTicketSelection(two, first).map(ticket => ticket.key)).toEqual(['PSOS-2'])
  })

  it('locks the Worktree toggle checked during a multi-ticket kickoff', () => {
    const markup = renderToStaticMarkup(<ClaudeHeroRepositoryCapsule
      branches={['main']}
      selected="main"
      worktree={false}
      busy={false}
      menuOpen={false}
      worktreeLabel="Worktree"
      searchPlaceholder="Search branches"
      emptySearchLabel="No matching branches"
      refreshLabel="Refresh remote branches"
      refreshing={false}
      onRefresh={vi.fn()}
      worktreeLocked
      onMenuOpenChange={vi.fn()}
      onSelect={vi.fn()}
      onWorktreeChange={vi.fn()}
    />)
    expect(markup).toContain('aria-checked="true"')
    expect(markup).toMatch(/role="checkbox"[^>]*disabled/)
  })

  it('annotates batch progress with the active ticket', () => {
    const t = (key: ClaudeCodeSettingsKey): string => en[key]
    const markup = renderToStaticMarkup(<WorktreeProgressCard
      stage="creating-worktree"
      context="PSOS-1 · 1/3"
      t={t}
      onDismiss={vi.fn()}
    />)
    expect(markup).toContain('PSOS-1 · 1/3')
  })

  it('hangs every hint on the design system bubble, never the browser one', async () => {
    // A native `title` renders as unstyled OS chrome next to the themed menu.
    const source = await readFile(join(import.meta.dirname, '..', 'src', 'client', 'ClaudeHeroRepositoryControls.tsx'), 'utf8')
    expect(source).not.toMatch(/^\s*title=\{/mu)
  })

  it('filters branches case-insensitively with trimmed input', () => {
    expect(filterRepositoryBranches(
      ['main', 'feature/Payments', 'fix/payments-timeout'],
      ' PAYMENTS ',
    )).toEqual(['feature/Payments', 'fix/payments-timeout'])
    expect(filterRepositoryBranches(['main'], 'missing')).toEqual([])
  })
})

describe('hero portal retention', () => {
  it('keeps a portal whose hero is still mounted and drops one that left it', () => {
    // A host re-render hides the seat for a beat; recreating the portal there
    // restarts the branch load, which is what wedges the "Loading branches" copy.
    expect(retainsClaudeHeroPortal({ closest: (selector: string) => (selector === '[data-phase="hero"]' ? {} : null) })).toBe(true)
    // Phase flip or unmount: the portal is no longer inside a hero.
    expect(retainsClaudeHeroPortal({ closest: () => null })).toBe(false)
    expect(retainsClaudeHeroPortal(undefined)).toBe(false)
  })
})
