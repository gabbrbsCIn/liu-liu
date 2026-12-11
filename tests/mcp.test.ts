import { afterEach, describe, expect, it } from "vitest";
import { checkMcpAuth } from "../src/lib/mcp/auth";

const TOKEN = "a".repeat(40);

describe("MCP auth", () => {
  afterEach(() => {
    delete process.env.MCP_TOKEN;
  });

  it("stays off without a long enough MCP_TOKEN", () => {
    expect(checkMcpAuth(new Headers({ authorization: "Bearer x" }), undefined)).toMatchObject({ ok: false, status: 503 });
    process.env.MCP_TOKEN = "curto";
    expect(checkMcpAuth(new Headers({ authorization: "Bearer curto" }), undefined)).toMatchObject({ ok: false, status: 503 });
  });

  it("accepts the token as a bearer header or in the URL", () => {
    process.env.MCP_TOKEN = TOKEN;
    expect(checkMcpAuth(new Headers({ authorization: `Bearer ${TOKEN}` }), undefined).ok).toBe(true);
    expect(checkMcpAuth(new Headers(), TOKEN).ok).toBe(true);
  });

  it("refuses a wrong or missing token", () => {
    process.env.MCP_TOKEN = TOKEN;
    expect(checkMcpAuth(new Headers(), undefined)).toMatchObject({ ok: false, status: 401 });
    expect(checkMcpAuth(new Headers({ authorization: `Bearer ${TOKEN}x` }), undefined)).toMatchObject({ ok: false, status: 401 });
    // The app's session token is not an MCP token.
    expect(checkMcpAuth(new Headers({ authorization: "Bearer " + "b".repeat(40) }), undefined)).toMatchObject({ ok: false, status: 401 });
  });
});

describe("MCP server", () => {
  it("exposes only read-only tools", async () => {
    process.env.PGLITE_DIR = "memory";
    const { createMcpServer } = await import("../src/lib/mcp/server");
    const s = createMcpServer();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools = Object.entries((s as any)._registeredTools as Record<string, { annotations?: { readOnlyHint?: boolean } }>);
    const names = tools.map(([n]) => n);
    expect(names).toContain("historico_mensal");
    expect(names).toContain("exportar_transacoes");
    for (const w of ["registrar_gasto", "recategorizar", "definir_orcamento", "criar_meta"]) expect(names).not.toContain(w);
    expect(tools.every(([, t]) => t.annotations?.readOnlyHint)).toBe(true);
  });
});
