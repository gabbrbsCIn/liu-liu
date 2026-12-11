import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MUTATING, TOOL_DEFS } from "../ai/tools";
import { group } from "../categories";
import { addMonths, monthEnd, monthStart, today, ymOf } from "../dates";
import { isIncome, isSpend } from "../finance";
import { investmentsView, txsBetween } from "../queries";

/**
 * MCP server over your liu liu data, for an outside AI (Claude, ChatGPT…) to analyse your money.
 * Read-only by design: it can look at everything and change nothing.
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
Este servidor só lê dados; não registra nem altera nada.`;

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const r2 = (v: number) => Math.round(v * 100) / 100;

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

/** The app's public address, so links in results open from outside the app. */
const appBase = () => (process.env.APP_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "")).replace(/\/$/, "");
const absoluteLinks = (data: unknown) =>
  data && typeof data === "object" && typeof (data as { link?: unknown }).link === "string" && (data as { link: string }).link.startsWith("/") && appBase()
    ? { ...data, link: appBase() + (data as { link: string }).link }
    : data;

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
      limite: z.number().int().min(1).max(2000).optional().describe("Padrão: 1000."),
    }),
    run: async (i: { de: string; ate?: string; categoria?: string; incluir_transferencias?: boolean; limite?: number }) => {
      const all = (await txsBetween(i.de, i.ate ?? today())).filter(
        (t) => !t.hidden && (i.incluir_transferencias || !t.excluded) && (!i.categoria || t.group_key === i.categoria),
      );
      const lim = i.limite ?? 1000;
      return {
        periodo: { de: i.de, ate: i.ate ?? today() },
        total_de_linhas: all.length,
        truncado: all.length > lim,
        colunas: ["data", "descricao", "valor", "direcao", "categoria", "subcategoria", "conta", "parcela", "transferencia", "observacao"],
        linhas: all.slice(0, lim).map((t) => [
          t.date,
          t.description,
          t.amount,
          t.direction === "in" ? "entrada" : "saida",
          t.group_key,
          t.sub_label,
          t.account_type === "CREDIT" ? "cartao" : t.account_type === "BANK" ? "conta" : "manual",
          t.total_installments && t.total_installments > 1 ? `${t.installment_number}/${t.total_installments}` : null,
          t.excluded,
          t.note ?? null,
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

export function createMcpServer() {
  const server = new McpServer({ name: "liu-liu", version: "1.0.0" }, { instructions: INSTRUCTIONS.replace("{today}", today()) });

  const readOnly = TOOL_DEFS.filter((t) => !MUTATING.has(t.name));
  for (const t of [...readOnly, ...EXTRA]) {
    const schema = t.schema as z.ZodObject;
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: schema.shape, annotations: { readOnlyHint: true, openWorldHint: false } },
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
