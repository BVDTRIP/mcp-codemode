import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const mode = process.env.MOCK_MCP_VARIANT || "v1";

const server = new Server(
  { name: "mock-stdio-mcp", version: mode === "v2" ? "2.0.0" : "1.0.0" },
  { capabilities: { tools: {}, resources: {}, prompts: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const baseTools = [
    {
      name: "echo_json",
      description: "Echoes a message and count as structured JSON text",
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          message: { type: "string", description: "Message to echo" },
          count: { type: "integer", minimum: 1 },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
    {
      name: "slow_op",
      description: "Simulates a slow operation for timeout testing",
      inputSchema: {
        type: "object",
        properties: { delayMs: { type: "integer" } },
        required: ["delayMs"],
      },
    },
    {
      name: "delete_record",
      description: "Destructive tool for policy confirmation testing",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  ];

  if (mode === "v2") {
    baseTools.push({
      name: "added_in_v2",
      description: "Dynamically added tool in v2 catalog refresh",
      inputSchema: {
        type: "object",
        properties: { tag: { type: "string" } },
      },
    });
  }

  return { tools: baseTools };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: "mock://status",
      name: "Mock Status",
      mimeType: "application/json",
    },
  ],
}));

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: "mock_prompt",
      description: "Sample prompt exposed by mock MCP",
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "echo_json") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            echoed: args.message,
            count: args.count ?? 1,
            pid: process.pid,
          }),
        },
      ],
    };
  }
  if (name === "slow_op") {
    const ms = Number(args.delayMs ?? 1000);
    await new Promise((r) => setTimeout(r, ms));
    return {
      content: [{ type: "text", text: JSON.stringify({ delayed: ms }) }],
    };
  }
  if (name === "delete_record") {
    return {
      content: [{ type: "text", text: JSON.stringify({ deleted: args.id }) }],
    };
  }
  if (name === "added_in_v2") {
    return {
      content: [{ type: "text", text: JSON.stringify({ v2: args.tag ?? "ok" }) }],
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: `Unknown tool: ${name}` }],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
