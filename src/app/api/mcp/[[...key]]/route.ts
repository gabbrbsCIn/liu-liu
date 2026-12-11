import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { checkMcpAuth } from "@/lib/mcp/auth";
import { createMcpServer } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * MCP over Streamable HTTP, stateless: every request gets a fresh server, which fits serverless functions.
 * POST carries the JSON-RPC calls; GET (server-sent stream) and DELETE (end session) have nothing to do here.
 */
async function handle(req: Request, ctx: { params: Promise<{ key?: string[] }> }) {
  const { key } = await ctx.params;
  const auth = checkMcpAuth(req.headers, key?.[0]);
  if (!auth.ok) {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message: auth.error }, id: null },
      { status: auth.status, headers: auth.status === 401 ? { "www-authenticate": 'Bearer realm="liu-liu"' } : undefined },
    );
  }
  if (req.method !== "POST") {
    return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST." }, id: null }, { status: 405, headers: { allow: "POST" } });
  }
  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // The JSON reply is already built; close so nothing lingers between invocations.
    void transport.close().then(() => server.close());
  }
}

export { handle as GET, handle as POST, handle as DELETE };
