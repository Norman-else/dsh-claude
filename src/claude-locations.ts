import { homedir } from 'node:os'
import { join, resolve, relative } from 'node:path'

/** Known official installation locations for the Claude Code CLI. */
export const OFFICIAL_CLAUDE_LOCATIONS = [
  join(homedir(), '.local', 'bin', 'claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
  // Windows: npm global prefix (e.g., %APPDATA%\npm\claude.cmd)
  ...(process.platform === 'win32'
    ? [join(process.env.APPDATA ?? '', 'npm', 'claude.cmd'), join(process.env.APPDATA ?? '', 'npm', 'claude')]
    : []),
] as const

/** Check if a path is within a known official location. */
export function isOfficialClaudeLocation(candidate: string): boolean {
  const normalized = resolve(candidate)
  return OFFICIAL_CLAUDE_LOCATIONS.some(official => resolve(official) === normalized)
}

/** Validate the resolved Claude binary location.
 *  Returns an object with validation result and warning message if not in official location. */
export function validateClaudeLocation(path: string): { valid: boolean; warning?: string } {
  if (isOfficialClaudeLocation(path)) {
    return { valid: true }
  }
  // If not in official location, check if it's a symlink to an official location
  try {
    const realPath = require('node:fs').realpathSync(path)
    if (isOfficialClaudeLocation(realPath)) {
      return { valid: true }
    }
  } catch {
    // Ignore resolution errors
  }
  return {
    valid: false,
    warning: `Claude binary at "${path}" is not in a known official location (${OFFICIAL_CLAUDE_LOCATIONS.map(p => p.replace(homedir(), '~')).join(', ')}). Set DSH_CLAUDE_CODE_EXECUTABLE to pin an absolute path.`,
  }
}