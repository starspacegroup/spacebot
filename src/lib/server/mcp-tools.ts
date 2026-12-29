/**
 * The tools of the MCP endpoint (`/api/v1/mcp`).
 *
 * This list is also the tool reference in the developer docs (`/docs/dev/mcp`
 * builds its table from it), so a tool's description and inputs here are what
 * people read. Run each new tool in `executeTool` in the endpoint.
 */
export interface McpTool {
	name: string;
	description: string;
	inputSchema: {
		type: 'object';
		properties: Record<string, { type: string; description?: string; default?: unknown }>;
		required?: string[];
	};
	requiredScope: string;
}

export const MCP_TOOLS: McpTool[] = [
	{
		name: 'get_event_logs',
		description:
			'Get event logs for the server. Returns recent events like message edits, member joins/leaves, role changes, etc.',
		inputSchema: {
			type: 'object',
			properties: {
				limit: {
					type: 'number',
					description: 'Max results (1-100, default 50)',
					default: 50,
				},
				offset: { type: 'number', description: 'Offset for pagination', default: 0 },
				event_type: {
					type: 'string',
					description: 'Filter by event type (e.g., MESSAGE_CREATE, MEMBER_JOIN)',
				},
				search: { type: 'string', description: 'Search in log details' },
			},
		},
		requiredScope: 'logs:read',
	},
	{
		name: 'get_log_stats',
		description:
			'Get aggregated statistics about event logs (counts by type, recent activity summary).',
		inputSchema: {
			type: 'object',
			properties: {},
		},
		requiredScope: 'logs:read',
	},
	{
		name: 'get_automations',
		description:
			'List automations configured for the server. Automations execute actions when events occur.',
		inputSchema: {
			type: 'object',
			properties: {
				limit: {
					type: 'number',
					description: 'Max results (1-100, default 50)',
					default: 50,
				},
				offset: { type: 'number', description: 'Offset for pagination', default: 0 },
				enabled: { type: 'boolean', description: 'Filter by enabled/disabled status' },
			},
		},
		requiredScope: 'automations:read',
	},
	{
		name: 'get_automation',
		description: 'Get details of a specific automation by ID.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'number', description: 'The automation ID' },
			},
			required: ['id'],
		},
		requiredScope: 'automations:read',
	},
	{
		name: 'get_commands',
		description: 'List custom slash commands configured for the server.',
		inputSchema: {
			type: 'object',
			properties: {
				limit: {
					type: 'number',
					description: 'Max results (1-100, default 50)',
					default: 50,
				},
				offset: { type: 'number', description: 'Offset for pagination', default: 0 },
			},
		},
		requiredScope: 'commands:read',
	},
	{
		name: 'get_command',
		description: 'Get details of a specific command by ID.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'number', description: 'The command ID' },
			},
			required: ['id'],
		},
		requiredScope: 'commands:read',
	},
	{
		name: 'get_server_stats',
		description:
			'Get server statistics including member counts, message activity, and daily trends.',
		inputSchema: {
			type: 'object',
			properties: {
				days: {
					type: 'number',
					description: 'Number of days of history (1-90, default 30)',
					default: 30,
				},
			},
		},
		requiredScope: 'stats:read',
	},
	{
		name: 'get_server_settings',
		description: 'Get current server settings including logging and permissions.',
		inputSchema: {
			type: 'object',
			properties: {},
		},
		requiredScope: 'settings:read',
	},
	{
		name: 'set_automation_enabled',
		description: 'Enable or disable one automation on this server.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The automation ID (numeric id or public id)' },
				enabled: { type: 'boolean', description: 'true to enable, false to disable' },
			},
			required: ['id', 'enabled'],
		},
		requiredScope: 'automations:write',
	},
	{
		name: 'set_command_enabled',
		description:
			'Enable or disable one slash command on this server. A built-in command is toggled for this server only.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'number', description: 'The command ID' },
				enabled: { type: 'boolean', description: 'true to enable, false to disable' },
			},
			required: ['id', 'enabled'],
		},
		requiredScope: 'commands:write',
	},
	{
		name: 'schedule_message',
		description: 'Schedule a plain text message to a channel on this server at a future time.',
		inputSchema: {
			type: 'object',
			properties: {
				channel_id: { type: 'string', description: 'Discord channel ID on this server' },
				content: { type: 'string', description: 'Message text (1-2000 characters)' },
				send_at: {
					type: 'string',
					description: 'When to send, ISO 8601 (e.g. 2026-11-01T15:00:00Z)',
				},
			},
			required: ['channel_id', 'content', 'send_at'],
		},
		requiredScope: 'messages:write',
	},
	{
		name: 'list_inbound_webhooks',
		description:
			"List this server's incoming webhooks (URLs an outside service POSTs to in order to fire automations). Never includes secrets.",
		inputSchema: { type: 'object', properties: {} },
		requiredScope: 'webhooks:read',
	},
	{
		name: 'get_inbound_webhook',
		description:
			'Get one incoming webhook: URL, enabled, last received, call count. Never includes the secret.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The webhook id (numeric id or public id)' },
			},
			required: ['id'],
		},
		requiredScope: 'webhooks:read',
	},
	{
		name: 'create_inbound_webhook',
		description:
			"Create an incoming webhook. The secret is returned ONCE in this result and so enters this conversation's history; tell the owner to store it. Subject to the server's plan limit.",
		inputSchema: {
			type: 'object',
			properties: {
				name: {
					type: 'string',
					description: 'Unique name on this server (1-64 characters)',
				},
				description: {
					type: 'string',
					description: 'Optional note (up to 300 characters)',
				},
			},
			required: ['name'],
		},
		requiredScope: 'webhooks:write',
	},
	{
		name: 'rotate_inbound_webhook_secret',
		description:
			"Replace an incoming webhook's secret. The old secret stops working at once. The new secret is returned ONCE in this result and so enters this conversation's history.",
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The webhook id (numeric id or public id)' },
			},
			required: ['id'],
		},
		requiredScope: 'webhooks:write',
	},
	{
		name: 'set_inbound_webhook_enabled',
		description:
			'Enable or disable one incoming webhook. A disabled webhook refuses every call.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The webhook id (numeric id or public id)' },
				enabled: { type: 'boolean', description: 'true to enable, false to disable' },
			},
			required: ['id', 'enabled'],
		},
		requiredScope: 'webhooks:write',
	},
];
