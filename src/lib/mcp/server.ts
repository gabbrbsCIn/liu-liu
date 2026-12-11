import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MUTATING, TOOL_DEFS } from "../ai/tools";
import { categoryOptions, categoryRules, createCategory, deleteCategory, deleteCategoryRule, deleteGoal, deleteTransaction, updateGoal, updateTransaction, type TxPatch } from "../actions";
import { group } from "../categories";
import { addMonths, monthEnd, monthStart, today, ymOf } from "../dates";
import { isIncome, isSpend } from "../finance";
import { investmentsView, txsBetween } from "../queries";

/**
 * MCP server over your liu liu data, for an outside AI (Claude, ChatGPT…) to analyse and organize your money:
 * read everything, and edit what the app lets you edit (categories, names, notes, goals, budgets).
 * Nothing here moves money: bank data comes from Open Finance, read-only. MCP_READ_ONLY=1 turns editing off.
 */

const INSTRUCTIONS = `Dados financeiros pessoais de uma pessoa no Brasil, vindos do Open Finance (Pluggy) e organizados pelo app liu liu.
Valores em reais (BRL). Datas no formato AAAA-MM-DD, fuso de São Paulo. Hoje é ${"{today}"}.

Como os dados estão organizados:
- Toda transação tem direção (saida/entrada), uma categoria (grupo) e uma subcategoria.
- Grupos de gasto: moradia, alim (Alimentação), compras, saude (Saúde e educação), lazer (Lazer e assinaturas), transp (Transporte), outros.
- "entrada" é renda (salário, Pix recebido, rendimentos…). "transfer" é dinheiro entre as próprias contas (pagamento de fatura, transferência de mesma titularidade, aplicação): não é gasto nem renda.
- Gastos no cartão contam na data da compra; o pagamento da fatura é "transfer", para não contar duas vezes.
- Parcelas aparecem como uma transação por mês, com "parcela" no formato 3/10.

Por onde começar: resumo_do_mes para o mês atual, historico_mensal para tendências, exportar_transacoes para análises detalhadas,
investimentos e historico_investimentos para a carteira, orcamentos para os limites por categoria.
{writes}`;

const WRITES_ON = `Edição: dá para renomear, recategorizar, anotar, ocultar e mudar valor ou data de transações (editar_transacao, recategorizar),
registrar gastos que não passaram pelo banco (registrar_gasto), criar e apagar categorias, cuidar de metas e orçamentos.
Edições de transações do banco ficam guardadas ao lado do dado original e podem ser desfeitas com restaurar_original; só as criadas à mão podem ser apagadas.
Nada aqui movimenta dinheiro. Antes de mudar várias transações de uma vez, de aplicar às parecidas ou de apagar algo, confirme com a pessoa.`;
const WRITES_OFF = "Este servidor está em modo só leitura: não registra nem altera nada.";

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const r2 = (v: number) => Math.round(v * 100) / 100;

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

/** The app's public address, so links in results open from outside the app. */
const appBase = () => (process.env.APP_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "")).replace(/\/$/, "");
const absoluteLinks = (data: unknown) =>
  data && typeof data === "object" && typeof (data as { link?: unknown }).link === "string" && (data as { link: string }).link.startsWith("/") && appBase()
    ? { ...data, link: appBase() + (data as { link: string }).link }
    : data;

const GROUP_KEYS = ["moradia", "alim", "compras", "saude", "lazer", "transp", "outros"] as const;

/** Analysis tools that only make sense for an outside AI (bigger exports, long time series). */
const EXTRA = [
  {
    name: "historico_mensal",
    description:
      "Série mês a mês: total gasto, entradas, saldo do mês e gasto por categoria (grupo e as principais subcategorias). Use para tendências, sazonalidade e comparação entre meses.",
    schema: z.object({ meses: z.number().int().min(1).max(36).optional().describe("Quantos meses até o atual, contando ele. Padrão: 12.") }),
    run: async ({ meses = 12 }: { meses?: number }) => {
      const now = ymOf(today());
      const first = addMonths(now, 1 - meses);
      const txs = await txsBetween(monthStart(first), monthEnd(now));
      const out = Array.from({ length: meses }, (_, i) => {
        const ym = addMonths(first, i);
        const list = txs.filter((t) => ymOf(t.date) === ym);
        const spend = list.filter(isSpend);
        const byGroup = new Map<string, { total: number; subs: Map<string, number> }>();
        for (const t of spend) {
          const g = byGroup.get(t.group_key) ?? { total: 0, subs: new Map() };
          g.total += t.amount;
          g.subs.set(t.sub_label, (g.subs.get(t.sub_label) ?? 0) + t.amount);
          byGroup.set(t.group_key, g);
        }
        const gasto = r2(spend.reduce((s, t) => s + t.amount, 0));
        const entradas = r2(list.filter(isIncome).reduce((s, t) => s + t.amount, 0));
        return {
          mes: ym,
          parcial: ym === now,
          gasto,
          entradas,
          saldo: r2(entradas - gasto),
          categorias: [...byGroup.entries()]
            .sort((a, b) => b[1].total - a[1].total)
            .map(([k, g]) => ({
              categoria: k,
              nome: group(k).name,
              total: r2(g.total),
              subcategorias: [...g.subs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([s, v]) => ({ nome: s, total: r2(v) })),
            })),
        };
      });
      return { meses: out, observacao: "O mês atual (parcial: true) ainda não terminou." };
    },
  },
  {
    name: "exportar_transacoes",
    description:
      "Lista detalhada de transações de um período, para análises próprias (agrupar, somar, achar padrões). Inclui entradas e, se pedido, transferências entre contas. Até 2000 linhas por chamada; para períodos maiores, divida em partes.",
    schema: z.object({
      de: daySchema.describe("Data inicial AAAA-MM-DD."),
      ate: daySchema.optional().describe("Data final AAAA-MM-DD. Padrão: hoje."),
      categoria: z.string().optional().describe("Grupo (ex.: 'alim', 'entrada', 'transfer') para filtrar."),
      incluir_transferencias: z.boolean().optional().describe("Inclui movimentações entre as próprias contas. Padrão: false."),
      incluir_ocultas: z.boolean().optional().describe("Inclui as transações que a pessoa ocultou. Padrão: false."),
      limite: z.number().int().min(1).max(2000).optional().describe("Padrão: 1000."),
    }),
    run: async (i: { de: string; ate?: string; categoria?: string; incluir_transferencias?: boolean; incluir_ocultas?: boolean; limite?: number }) => {
      const all = (await txsBetween(i.de, i.ate ?? today())).filter(
        (t) => (i.incluir_ocultas || !t.hidden) && (i.incluir_transferencias || !t.excluded || t.hidden) && (!i.categoria || t.group_key === i.categoria),
      );
      const lim = i.limite ?? 1000;
      return {
        periodo: { de: i.de, ate: i.ate ?? today() },
        total_de_linhas: all.length,
        truncado: all.length > lim,
        colunas: ["id", "data", "descricao", "valor", "direcao", "categoria", "subcategoria", "conta", "parcela", "transferencia", "observacao", "oculta", "editada"],
        linhas: all.slice(0, lim).map((t) => [
          t.id,
          t.date,
          t.description,
          t.amount,
          t.direction === "in" ? "entrada" : "saida",
          t.group_key,
          t.sub_label,
          t.account_type === "CREDIT" ? "cartao" : t.account_type === "BANK" ? "conta" : "manual",
          t.total_installments && t.total_installments > 1 ? `${t.installment_number}/${t.total_installments}` : null,
          t.excluded && !t.hidden,
          t.note ?? null,
          !!t.hidden,
          !!t.edited,
        ]),
      };
    },
  },
  {
    name: "historico_investimentos",
    description: "Evolução do total investido, um ponto por dia de sincronização (até 1 ano), mais a posição de cada aplicação com taxa, valor aplicado, valor hoje e vencimento.",
    schema: z.object({}),
    run: async () => {
      const v = await investmentsView();
      return {
        evolucao: v.history.map((h) => ({ dia: h.day, total: h.total })),
        posicoes: v.groups.flatMap((g) =>
          g.items.map((i) => ({
            produto: g.label,
            classe: g.cls.name,
            emissor: i.issuer,
            taxa: g.rate,
            aplicado: i.invested,
            hoje: i.balance,
            bruto: i.gross,
            compra: i.purchase_date,
            vencimento: i.due_date,
          })),
        ),
      };
    },
  },
];

/** Editing tools: everything the app's screens let you change. */
const WRITE = [
  {
    name: "editar_transacao",
    kind: "edit",
    description:
      "Edita uma transação (id vem de buscar_transacoes ou exportar_transacoes): descrição (nome), valor, data, observação, ocultar/mostrar e categoria. " +
      "Só os campos enviados mudam. Em transações do banco, a edição fica guardada ao lado do original e sobrevive às sincronizações; restaurar_original volta nome, valor e data ao que o banco mandou. " +
      "Entradas só aceitam categoria 'entrada' ou 'transfer'; saídas, uma categoria de gasto ou 'transfer'. Com aplicar_nas_parecidas, a categoria vale também para as transações com a mesma descrição e no mesmo sentido, passadas e futuras.",
    schema: z.object({
      id: z.string(),
      descricao: z.string().min(1).max(120).optional(),
      valor: z.number().positive().optional(),
      data: daySchema.optional(),
      observacao: z.string().max(500).optional().describe("Texto livre; string vazia apaga a observação."),
      oculta: z.boolean().optional().describe("true some da lista e das contas; false mostra de novo."),
      categoria: z.enum([...GROUP_KEYS, "entrada", "transfer"]).optional(),
      subcategoria: z.string().min(1).max(60).optional().describe("Obrigatória junto com categoria."),
      aplicar_nas_parecidas: z.boolean().optional(),
      restaurar_original: z.boolean().optional().describe("Volta descrição, valor e data ao que veio do banco."),
    }),
    run: async (i: {
      id: string; descricao?: string; valor?: number; data?: string; observacao?: string; oculta?: boolean;
      categoria?: string; subcategoria?: string; aplicar_nas_parecidas?: boolean; restaurar_original?: boolean;
    }) => {
      if (i.categoria && !i.subcategoria) throw new Error("Informe a subcategoria junto com a categoria.");
      const patch: TxPatch = {};
      if (i.restaurar_original) Object.assign(patch, { description: null, amount: null, date: null });
      if (i.descricao !== undefined) patch.description = i.descricao;
      if (i.valor !== undefined) patch.amount = i.valor;
      if (i.data !== undefined) patch.date = i.data;
      if (i.observacao !== undefined) patch.note = i.observacao;
      if (i.oculta !== undefined) patch.hidden = i.oculta;
      if (i.categoria) Object.assign(patch, { group_key: i.categoria, sub_label: i.subcategoria, rule: !!i.aplicar_nas_parecidas });
      if (!Object.keys(patch).length) throw new Error("Nada para mudar.");
      const r = await updateTransaction(i.id, patch);
      return { ok: true, transacoes_alteradas: r.updated };
    },
  },
  {
    name: "apagar_transacao",
    kind: "delete",
    description: "Apaga uma transação criada à mão (registrar_gasto ou no app). As do banco não podem ser apagadas: oculte-as com editar_transacao.",
    schema: z.object({ id: z.string() }),
    run: async (i: { id: string }) => deleteTransaction(i.id),
  },
  {
    name: "listar_categorias",
    kind: "read",
    description: "Categorias que podem ser usadas: os grupos e as subcategorias de cada um (as criadas pela pessoa vêm marcadas), mais as de entrada.",
    schema: z.object({}),
    run: async () => {
      const opts = await categoryOptions();
      return {
        grupos: [...GROUP_KEYS, "entrada"].map((g) => ({
          categoria: g,
          nome: g === "entrada" ? "Entradas" : group(g).name,
          subcategorias: opts.filter((o) => o.group_key === g).map((o) => (o.custom ? { nome: o.label, criada_pela_pessoa: true } : { nome: o.label })),
        })),
        fora_dos_gastos: { categoria: "transfer", nome: "Entre suas contas" },
      };
    },
  },
  {
    name: "criar_categoria",
    kind: "edit",
    description: "Cria uma subcategoria nova dentro de um grupo (ou em 'entrada'). Depois ela pode ser usada em editar_transacao.",
    schema: z.object({ categoria: z.enum([...GROUP_KEYS, "entrada"]), nome: z.string().min(2).max(40) }),
    run: async (i: { categoria: string; nome: string }) => createCategory(i.categoria, i.nome),
  },
  {
    name: "apagar_categoria",
    kind: "delete",
    description: "Apaga uma subcategoria criada pela pessoa da lista de opções. As transações que já usam o nome continuam com ele.",
    schema: z.object({ categoria: z.enum([...GROUP_KEYS, "entrada"]), nome: z.string().min(1).max(60) }),
    run: async (i: { categoria: string; nome: string }) => deleteCategory(i.categoria, i.nome),
  },
  {
    name: "regras_de_categoria",
    kind: "read",
    description: "Regras criadas por 'aplicar às parecidas': trecho da descrição, categoria aplicada e o sentido (entrada/saída).",
    schema: z.object({}),
    run: async () =>
      (await categoryRules()).map((r) => ({ padrao: r.pattern, categoria: r.group_key, subcategoria: r.sub_label, direcao: r.direction === "in" ? "entrada" : r.direction === "out" ? "saida" : "ambas" })),
  },
  {
    name: "remover_regra_de_categoria",
    kind: "delete",
    description: "Remove uma regra de categoria, para que transações novas com aquela descrição voltem a ser categorizadas automaticamente. As já categorizadas não mudam.",
    schema: z.object({ padrao: z.string().min(1), direcao: z.enum(["entrada", "saida"]).optional() }),
    run: async (i: { padrao: string; direcao?: "entrada" | "saida" }) => deleteCategoryRule(i.padrao, i.direcao === "entrada" ? "in" : i.direcao === "saida" ? "out" : undefined),
  },
  {
    name: "atualizar_meta",
    kind: "edit",
    description: "Atualiza uma meta de economia (id vem de listar_metas): nome, valor alvo, quanto já foi guardado e prazo. Só os campos enviados mudam; prazo null remove o prazo.",
    schema: z.object({
      id: z.number().int(),
      nome: z.string().min(1).max(80).optional(),
      valor_alvo: z.number().positive().optional(),
      guardado: z.number().min(0).optional(),
      prazo: daySchema.nullable().optional(),
    }),
    run: async (i: { id: number; nome?: string; valor_alvo?: number; guardado?: number; prazo?: string | null }) =>
      updateGoal(i.id, { name: i.nome, target: i.valor_alvo, saved: i.guardado, deadline: i.prazo }),
  },
  {
    name: "apagar_meta",
    kind: "delete",
    description: "Apaga uma meta de economia (id vem de listar_metas).",
    schema: z.object({ id: z.number().int() }),
    run: async (i: { id: number }) => deleteGoal(i.id),
  },
];

/** The chat's own editing tools that also fit here; "desfazer_registro" is covered by apagar_transacao and "atualizar_meta" by the fuller one above. */
const CHAT_WRITES = new Set(["registrar_gasto", "recategorizar", "criar_meta", "definir_orcamento", "definir_meta_de_poupanca"]);

export const writesEnabled = () => process.env.MCP_READ_ONLY !== "1" && process.env.MCP_READ_ONLY?.toLowerCase() !== "true";

export function createMcpServer() {
  const writes = writesEnabled();
  const server = new McpServer(
    { name: "liu-liu", version: "1.1.0" },
    { instructions: INSTRUCTIONS.replace("{today}", today()).replace("{writes}", writes ? WRITES_ON : WRITES_OFF) },
  );

  type Kind = "read" | "edit" | "delete";
  const tools: { name: string; description: string; schema: z.ZodType; run: (i: never) => Promise<unknown>; kind: Kind }[] = [
    ...TOOL_DEFS.filter((t) => !MUTATING.has(t.name)).map((t) => ({ ...t, kind: "read" as Kind })),
    ...EXTRA.map((t) => ({ ...t, kind: "read" as Kind })),
    ...WRITE.filter((t) => t.kind === "read").map((t) => ({ ...t, kind: "read" as Kind })),
    ...(writes
      ? [...TOOL_DEFS.filter((t) => CHAT_WRITES.has(t.name)).map((t) => ({ ...t, kind: "edit" as Kind })), ...WRITE.filter((t) => t.kind !== "read").map((t) => ({ ...t, kind: t.kind as Kind }))]
      : []),
  ];

  for (const t of tools) {
    const schema = t.schema as z.ZodObject;
    const annotations =
      t.kind === "read"
        ? { readOnlyHint: true, openWorldHint: false }
        : { readOnlyHint: false, destructiveHint: t.kind === "delete", idempotentHint: false, openWorldHint: false };
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: schema.shape, annotations },
      async (input: unknown) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return json(absoluteLinks(await (t.run as (i: any) => Promise<unknown>)(input ?? {})));
        } catch (e) {
          return { ...json({ erro: (e as Error).message }), isError: true };
        }
      },
    );
  }
  return server;
}
