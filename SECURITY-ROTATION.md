# Security Rotation Procedures

This document describes how to rotate sensitive credentials used by the dsh-claude plugin.

## Jira API Token Rotation

The Jira integration stores the API token in the DSH credential provider (`@deepseek-ai/dsh-credentials`), not in the plugin's local storage. This allows rotation without modifying plugin configuration files.

### Current Architecture

- **Credential Reference**: `JIRA_API_TOKEN` (POSIX-style environment variable name)
- **Storage**: DSH credential provider (file-backed by default, OS keychain optional)
- **Resolution**: Per-request resolution ensures rotated tokens take effect immediately

### Rotation Procedure

#### 1. Generate a New Jira API Token

1. Log in to your Jira Cloud instance (or Data Center)
2. Navigate to **Account Settings** → **Security** → **API Tokens**
3. Click **Create API Token**
4. Copy the new token (it will not be shown again)

#### 2. Update the Credential in DSH

**Option A: Via DSH Settings UI (Recommended)**

1. Open DeepSeek Harness
2. Go to **Settings** → **Plugins** → **dsh-claude**
3. Find the **Jira** section
4. Click **Disconnect** (this removes the old token from the credential provider)
5. Click **Connect** and enter:
   - Site URL (e.g., `https://your-domain.atlassian.net`)
   - Email address
   - New API Token
6. Save — the new token is written to the credential provider

**Option B: Via DSH CLI**

```bash
# Remove the old credential
dsh plugin --profile <profile> exec dsh-claude jira-disconnect

# The CLI does not have a direct "set credential" command for Jira.
# Reconnect via the Settings UI or restart and reconnect.
```

**Option C: Direct Credential Provider Edit (Advanced)**

If using the default local credential provider (`dsh-credentials-local`), the credentials file is at:
- `~/.dsh/.credentials.yaml` (or `$DSH_HOME/.credentials.yaml`)

```yaml
refs:
  JIRA_API_TOKEN: "your-new-api-token-here"
```

After editing, the change takes effect immediately — no restart required.

#### 3. Verify the Rotation

1. Open DSH Settings → Plugins → dsh-claude → Jira
2. Confirm it shows **Connected** with your email and display name
3. Test a Jira search from the Claude Hero repository controls

### Automatic Rotation Handling

- The credential provider resolves the token **per request**
- No restart of DSH or the plugin is needed after rotation
- The next Jira API call automatically uses the new token
- If the token is invalid, Jira returns 401/403 and the plugin surfaces "Jira rejected the credentials"

### Revoking a Compromised Token

If a token is compromised:

1. **Immediately revoke** the token in Jira (Account Settings → Security → API Tokens → Revoke)
2. Follow the rotation procedure above to configure a new token
3. The old token becomes useless immediately upon revocation in Jira

## npm Registry Package Integrity

The plugin verifies the integrity of the npm registry response when checking for updates:

- Fetches the package manifest from `https://registry.npmjs.org/@norman-else%2Fdsh-claude`
- Validates the `dist.integrity` field (Subresource Integrity format: `sha512-...`)
- Rejects responses with missing or malformed integrity

This prevents supply-chain attacks where the registry response is tampered with.

## Claude Code Binary Validation

The plugin validates the resolved `claude` binary against known official locations:

- `~/.local/bin/claude`
- `/opt/homebrew/bin/claude` (macOS Homebrew)
- `/usr/local/bin/claude` (macOS/Linux)
- PATH directories (with warning if not in known locations)

Set `DSH_CLAUDE_CODE_EXECUTABLE` to pin an absolute path and bypass discovery.

## Credential Provider Configuration

The DSH credential provider supports multiple backends:

| Provider | Package | Use Case |
|----------|---------|----------|
| Local file | `@deepseek-ai/dsh-credentials-local` | Default, file in `$DSH_HOME/.credentials.yaml` |
| OS Keychain | `@deepseek-ai/dsh-credentials-keychain` | macOS Keychain, Windows Credential Manager, Linux Secret Service |
| 1Password | `@deepseek-ai/dsh-credentials-1password` | Team secrets in 1Password |
| HashiCorp Vault | `@deepseek-ai/dsh-credentials-vault` | Enterprise secret management |

Configure in your DSH profile's `cordis.yml`:

```yaml
packages:
  - name: '@deepseek-ai/dsh-credentials-local'
    config:
      path: ~/.dsh/.credentials.yaml
```

The plugin uses `ctx.credentials` abstract seam, so it works with any provider.

## Security Notes

- **Never commit credentials** to version control
- **Rotate tokens** periodically (recommended: every 90 days)
- **Monitor** Jira audit logs for unauthorized API access
- **Use least privilege**: Create dedicated Jira API tokens with minimal scopes
- **Credential provider** never exposes values via `describe()` — only masked previews