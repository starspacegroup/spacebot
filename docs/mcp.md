# MCP server

SpaceBot has an MCP server. Connect an AI tool to it and ask about your Discord
server: its logs, statistics, commands, automations and settings. Each key
reaches one server only.

## Get a key

1. Open your server in the dashboard, then **API Keys**. You need full admin
   access to the server.
2. Select the permissions the tool needs. Select only read permissions if the
   tool must not change anything.
3. Copy the key. SpaceBot shows it once.

A key is a password for the permissions you gave it. Do not put it in a file
that you share or commit. If a key leaks, revoke it on the same page.

## Connect

The address is `https://spacebot.starspace.group/api/v1/mcp`. The transport is
HTTP, and the key goes in the `Authorization` header.

Claude Code:

```bash
claude mcp add --transport http spacebot https://spacebot.starspace.group/api/v1/mcp \
  --header "Authorization: Bearer sb_live_your_key_here"
```

Cursor and other tools that read an `mcpServers` block:

```json
{
	"mcpServers": {
		"spacebot": {
			"url": "https://spacebot.starspace.group/api/v1/mcp",
			"headers": { "Authorization": "Bearer sb_live_your_key_here" }
		}
	}
}
```

A tool that can only sign in with OAuth cannot connect yet.

## Check the connection

```bash
curl -s https://spacebot.starspace.group/api/v1/mcp \
  -H "Authorization: Bearer $SPACEBOT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The answer lists the tools your key can use. A `401` answer means the key is
missing, wrong, expired or revoked.

## Tools

A key sees only the tools its permissions allow. The
[docs site](https://spacebot.starspace.group/docs/dev/mcp) builds this table from
the list the server runs, so it matches the current version.

<!-- mcp-tools -->

## Changes and secrets

- Every change a key makes is written to the server's event log with the name
  of the key.
- `create_inbound_webhook` and `rotate_inbound_webhook_secret` return a secret
  once. The secret then stays in your AI tool's conversation history.

## Related

- [HTTP API](api.md): the same keys work there.
- [Incoming webhooks](inbound-webhooks.md)

## For people who run SpaceBot

`mcp-server/` in the repository is a second, local MCP server. It reads the
database directly and needs access to the Cloudflare account. Server owners do
not need it.
