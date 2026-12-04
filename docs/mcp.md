# Ask an AI assistant (MCP)

Ambersight has a read-only [MCP](https://modelcontextprotocol.io) server. Connect Claude Code, Cursor or another assistant to it and ask about your Workers in plain words:

- *Which Worker needs attention, and why?*
- *The `checkout` Worker is failing. What changed before it started?*
- *Are we going to hit a free plan limit today?*
- *Which KV namespaces and databases look unused?*

The assistant can read what the dashboard shows. It cannot acknowledge a finding, start a scan or change a setting, and it never reaches the Cloudflare API: every answer comes from Ambersight's own D1 database.

## Connect

1. In **Settings › Security › Read-only API tokens**, create a token. Pick only the accounts the assistant needs, and leave **Include person-linked data** off unless it has to know who deployed something.
2. Give the assistant the address and the token.

**Claude Code.** Settings shows this command with your address and token filled in, once, right after you create the token:

```sh
claude mcp add --transport http ambersight https://ambersight.<you>.workers.dev/api/mcp \
  --header "Authorization: Bearer amb_..."
```

**Cursor and others that take a JSON file.** The exact name of the file and of the fields depends on the client:

```json
{
  "mcpServers": {
    "ambersight": {
      "type": "http",
      "url": "https://ambersight.<you>.workers.dev/api/mcp",
      "headers": { "Authorization": "Bearer amb_..." }
    }
  }
}
```

Do not commit a file with the token in it. Revoke the token in Settings to disconnect the assistant at once.

## Tools

| Tool | What it answers |
| --- | --- |
| `fleet_status` | How an account is doing now: Workers that need attention, the most serious findings, limits, storage, estimated bill |
| `list_findings` | Findings by status, severity or Worker, with the evidence and the fix |
| `get_worker` | One Worker: traffic, errors, CPU, deploys with the day before and after, findings, changes, bindings |
| `get_timeline` | What changed and when: deploys, audit log, Pages, Cloudflare notifications |
| `get_analytics` | Trends against the period before, the busiest and fastest growing Workers, cost, storage growth |
| `list_resources` | KV, D1, R2 and queues: who binds each one, its size, last use and status |
| `list_packages` | npm packages that are behind or vulnerable (with the Packages check on) |
| `list_accounts` | The accounts the token may read |

Each tool reads one route of the [read-only API](api.md) with the token's own permissions, and shortens the answer. A token limited to some accounts, or without person-linked data, gets exactly what it would get from that route. Lists return 25 entries by default and say how many were left out.

## Before you connect one

- **What the assistant reads goes to the company that runs it.** That is the one way your data leaves your Cloudflare account here, and it happens only when you connect an assistant and it calls a tool. Worker names, finding texts, metrics, costs and resource names are included. With person-linked data, so are the names and addresses of the people who deployed.
- **Text in the answers can come from other people.** Worker names, and with person-linked data also deploy messages and audit log entries, are written by whoever can deploy or change the account. Someone could put instructions to an assistant in them. Ambersight tells the assistant to treat them as data, which helps but does not guarantee it. These tools cannot change anything, but the assistant may have other tools that can, so let it ask before it runs commands.
- **It can be wrong.** Check a suggestion before you act on it, above all before you delete something.

## Limits

- The client has to be able to send an `Authorization` header. One that only signs in with OAuth, such as a connector added on claude.ai, cannot connect.
- If Ambersight is behind Cloudflare Access, Access stops the request first. Create a service token, allow it in the application's policy, and let the client send `CF-Access-Client-Id` and `CF-Access-Client-Secret` too.
- Each call is one Worker request and a few D1 reads, like a call to the API.

## For client authors

`POST /api/mcp`, Streamable HTTP, JSON answers only. The server is stateless: no session, no stream, `GET` and `DELETE` answer `405`. It speaks protocol `2026-07-28` (with `server/discover` and the `Mcp-Method` and `Mcp-Name` headers) and, for clients that start with `initialize`, `2025-11-25` and `2025-06-18`. One message per request, at most 64 KB. A request with an `Origin` other than its own gets `403`.
