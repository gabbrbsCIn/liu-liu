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
  process.env.PGLITE_DIR = "memory";
  type Tool = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }; handler: (a: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
  const tools = async () => {
    const { createMcpServer } = await import("../src/lib/mcp/server");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (createMcpServer() as any)._registeredTools as Record<string, Tool>;
  };
  const call = async (name: string, args: unknown) => {
    const r = await (await tools())[name].handler(args, {});
    return { ...r, data: JSON.parse(r.content[0].text) };
  };

  it("has read and edit tools, each marked as such", async () => {
    const t = await tools();
    for (const n of ["historico_mensal", "exportar_transacoes", "listar_categorias"]) expect(t[n].annotations?.readOnlyHint).toBe(true);
    for (const n of ["editar_transacao", "recategorizar", "registrar_gasto", "atualizar_meta"]) expect(t[n].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    for (const n of ["apagar_transacao", "apagar_meta", "apagar_categoria"]) expect(t[n].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(t.desfazer_registro).toBeUndefined();
  });

  it("MCP_READ_ONLY=1 leaves only the read tools", async () => {
    process.env.MCP_READ_ONLY = "1";
    try {
      const t = await tools();
      expect(t.editar_transacao).toBeUndefined();
      expect(t.registrar_gasto).toBeUndefined();
      expect(t.listar_categorias).toBeDefined();
      expect(Object.values(t).every((x) => x.annotations?.readOnlyHint)).toBe(true);
    } finally {
      delete process.env.MCP_READ_ONLY;
    }
  });

  it("edits a bank transaction and restores it", async () => {
    const db = await (await import("../src/lib/db")).getDb();
    await db.query(
      "INSERT INTO transactions (id, account_id, date, description, amount, direction, group_key, sub_label, excluded, source) VALUES ('b1','acc','2026-09-10','PIX JOAO',80,'out','outros','Pix e transferências',false,'pluggy')",
    );
    const r = await call("editar_transacao", { id: "b1", descricao: "Aula de violão", categoria: "saude", subcategoria: "Educação", observacao: "mensalidade" });
    expect(r.isError).toBeFalsy();
    const row = async () => (await db.query<Record<string, unknown>>("SELECT description_override, group_key, sub_label, note FROM transactions WHERE id = 'b1'"))[0];
    expect(await row()).toMatchObject({ description_override: "Aula de violão", group_key: "saude", sub_label: "Educação", note: "mensalidade" });
    await call("editar_transacao", { id: "b1", restaurar_original: true });
    expect((await row()).description_override).toBeNull();
    // Bank transactions can't be deleted, only hidden.
    expect((await call("apagar_transacao", { id: "b1" })).isError).toBe(true);
    expect((await call("editar_transacao", { id: "b1", categoria: "saude" })).isError).toBe(true);
  });

  it("registers, lists and deletes a manual transaction and edits goals", async () => {
    const created = (await call("registrar_gasto", { descricao: "Feira", valor: 35, data: "2026-09-11" })).data;
    const exported = (await call("exportar_transacoes", { de: "2026-09-01", ate: "2026-09-30" })).data;
    expect(exported.colunas[0]).toBe("id");
    expect(exported.linhas.some((l: unknown[]) => l[0] === created.id)).toBe(true);
    expect((await call("apagar_transacao", { id: created.id })).isError).toBeFalsy();

    const goal = (await call("criar_meta", { nome: "Viagem", valor_alvo: 5000 })).data;
    await call("atualizar_meta", { id: goal.id, nome: "Viagem para o Chile", guardado: 1200, prazo: "2027-06-30" });
    expect((await call("listar_metas", {})).data[0]).toMatchObject({ nome: "Viagem para o Chile", guardado: 1200, prazo: "2027-06-30" });
    await call("atualizar_meta", { id: goal.id, prazo: null });
    expect((await call("listar_metas", {})).data[0].prazo).toBeNull();
    await call("apagar_meta", { id: goal.id });
    expect((await call("listar_metas", {})).data).toEqual([]);
  });

  it("creates categories and manages rules", async () => {
    await call("criar_categoria", { categoria: "lazer", nome: "Violão" });
    const cats = (await call("listar_categorias", {})).data;
    expect(cats.grupos.find((g: { categoria: string }) => g.categoria === "lazer").subcategorias).toContainEqual({ nome: "Violão", criada_pela_pessoa: true });
    const db = await (await import("../src/lib/db")).getDb();
    await db.query(
      "INSERT INTO transactions (id, account_id, date, description, amount, direction, group_key, sub_label, excluded, source) VALUES ('b2','acc','2026-09-12','LOJA DO VIOLAO',200,'out','compras','Outros',false,'pluggy')",
    );
    await call("recategorizar", { id: "b2", categoria: "lazer", subcategoria: "Violão", aplicar_nas_parecidas: true });
    const rules = (await call("regras_de_categoria", {})).data;
    expect(rules).toContainEqual({ padrao: "loja do violao", categoria: "lazer", subcategoria: "Violão", direcao: "saida" });
    await call("remover_regra_de_categoria", { padrao: "loja do violao" });
    expect((await call("regras_de_categoria", {})).data).toEqual([]);
  });
});
