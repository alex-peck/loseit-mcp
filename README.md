# Lose It MCP

Unofficial, read-only MCP server for Lose It calorie and nutrition history. It
uses the iOS app's protobuf sync API because the legacy GWT web API was retired.
The sync protocol is undocumented. The field mapping was cross-referenced with
[the-mace/loseit-mcp-local](https://github.com/the-mace/loseit-mcp-local).

| Tool | Returns |
| --- | --- |
| `loseit_get_daily_summary` | One day's calorie totals, latest weight within 30 days, and synced days in the same week for a current-week date. |
| `loseit_get_food_log` | A day's foods with meals, serving amounts, and per-food nutrition. |
| `loseit_get_daily_summaries` | Date-range calorie totals, exercise, weight, and aggregate statistics. |
| `loseit_get_nutrition_history` | Per-day nutrients, with optional food entries. |
| `loseit_get_weight_history` | Recorded weigh-ins, trend, and rolling average. |
| `loseit_get_top_foods` | Foods ranked by frequency or total calories. |

Single-day tools accept an optional `date` (`YYYY-MM-DD`, default today).
Range tools accept inclusive `startDate` and `endDate`, or `days` ending on
`endDate` (default today, default range 30 days). The first sync requests a
year of changes; if Lose It rejects that window (HTTP 409), it retries with
shorter windows down to one day. Dates older than the accepted coverage
return an error.
Days without synced records are not fabricated, and unavailable calorie
budgets and remaining calories are returned as `null`.

Food database search, food detail lookup, and food logging are not available
through this read-only integration. Refresh the MCP client's tool list after
upgrading so retired tools are removed.

## Setup

```bash
npm ci
npm test
npm run build
```

Shared optional settings:

- `LOSEIT_TIMEZONE` (IANA timezone, default `America/Chicago`)
- `LOSEIT_REQUEST_TIMEOUT_MS` (default `15000`; sync pulls allow at least two minutes)

### Local stdio

Set `LOSEIT_EMAIL` and `LOSEIT_PASSWORD` in the process environment or in a
local `.env` based on `.env.example`. `LOSEIT_SESSION_PATH` optionally overrides
the default `~/.loseit-mcp/session.json`. Mobile tokens replace the old web cookie
cache after successful sign-in and are saved with file mode `0600`.

Example client configuration for the built server:

```json
{
  "mcpServers": {
    "loseit": {
      "command": "node",
      "args": ["/absolute/path/to/loseit-mcp/dist/index.js"],
      "cwd": "/absolute/path/to/loseit-mcp"
    }
  }
}
```

### Multi-user HTTP

Set `MCP_TRANSPORT=http`, `MCP_PUBLIC_URL` (the HTTPS origin with no path),
and `MCP_ENCRYPTION_SECRET` (at least 32 random characters). Terminate TLS
at a trusted reverse proxy and forward to the application port. Configure the
client to use `<MCP_PUBLIC_URL>/mcp` with OAuth. `GET /healthz` checks the HTTP
process, not upstream Lose It connectivity.

Optional settings:

- `MCP_HTTP_HOST` (default `0.0.0.0`)
- `MCP_HTTP_PORT` (default `3000`)
- `MCP_DATA_PATH` (default `~/.loseit-mcp/server.enc.json`)
- `MCP_ALLOWED_HOSTS` (comma-separated, defaults to the public hostname)
- `MCP_ALLOWED_REDIRECT_HOSTS` (comma-separated OAuth redirect hostnames; defaults to ChatGPT/OpenAI plus localhost)
- `MCP_TRUST_PROXY` (`true` when behind one trusted reverse proxy; default `false`)

Each MCP session is bound to its authenticated account. OAuth clients and
grants, Lose It credentials, and mobile sessions are kept in an encrypted
store. Existing accounts with saved credentials switch to mobile sign-in on
their first data read. Keep the data file and encryption secret across deploys.

Food, daily totals, and weight records are mirrored in memory per account.
Subsequent requests pull overlapping changes at most once per minute and
apply updates and deletions by record ID. A server restart performs a fresh
bootstrap on the next data request.
