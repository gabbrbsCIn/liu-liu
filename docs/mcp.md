# Servidor MCP do liu liu

O liu liu tem um servidor [MCP](https://modelcontextprotocol.io) em `/api/mcp`. Com ele, uma IA (Claude, ChatGPT, Cursor…)
lê seus gastos, entradas, orçamentos, parcelamentos, contas, cartões e investimentos para analisar suas finanças,
e organiza o que o app deixa organizar: nomes e categorias de transações, observações, categorias próprias, metas e orçamentos.

**Nada movimenta dinheiro.** Os dados do banco vêm do Open Finance, que é só leitura. As edições em transações do banco ficam
guardadas ao lado do original (dá para voltar com `restaurar_original`), e só as transações criadas à mão podem ser apagadas.

Para deixar o servidor só de leitura, crie `MCP_READ_ONLY=1` na Vercel e faça um Redeploy: as ferramentas de edição somem.

## 1. Ligar o servidor

1. Gere um token longo e aleatório (mínimo 32 caracteres), por exemplo no terminal:
   ```sh
   openssl rand -hex 32
   ```
2. Na Vercel, em **Settings → Environment Variables**, crie `MCP_TOKEN` com esse valor (ambiente Production).
3. Faça um **Redeploy**.

Sem `MCP_TOKEN` (ou com menos de 32 caracteres), o servidor fica desligado.
O token é separado da senha do app: para cortar o acesso da IA, troque ou apague só o `MCP_TOKEN`.

## 2. Conectar a IA

Endereço: `https://liu-liu.vercel.app/api/mcp` (transporte *Streamable HTTP*).

O token vai no cabeçalho `Authorization: Bearer <token>`. Para apps que não deixam configurar cabeçalho,
dá para colocar o token no fim do endereço: `https://liu-liu.vercel.app/api/mcp/<token>`.
Prefira o cabeçalho quando possível: o endereço com token pode aparecer em logs, então trate-o como uma senha.

### Claude Code
```sh
claude mcp add --transport http liu-liu https://liu-liu.vercel.app/api/mcp --header "Authorization: Bearer SEU_TOKEN"
```

### Claude Desktop
Em **Settings → Developer → Edit Config** (`claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "liu-liu": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://liu-liu.vercel.app/api/mcp", "--header", "Authorization:${AUTH}"],
      "env": { "AUTH": "Bearer SEU_TOKEN" }
    }
  }
}
```

### claude.ai, ChatGPT e outros conectores na web
Adicione um conector personalizado com o endereço que tem o token no fim
(`https://liu-liu.vercel.app/api/mcp/SEU_TOKEN`) e sem autenticação.

### Cursor / VS Code
```json
{ "mcpServers": { "liu-liu": { "url": "https://liu-liu.vercel.app/api/mcp", "headers": { "Authorization": "Bearer SEU_TOKEN" } } } }
```

## Ferramentas

### Leitura

| Ferramenta | O que traz |
|---|---|
| `resumo_do_mes` | Gasto, entradas, comparação com o mês anterior, categorias, quanto pode gastar por dia, vencimentos |
| `historico_mensal` | Série mês a mês (até 36 meses): gasto, entradas, saldo e categorias |
| `buscar_transacoes` | Busca por texto, categoria, período e tipo, com total |
| `exportar_transacoes` | Transações de um período em tabela (até 2000 por chamada), para análises próprias |
| `orcamentos` | Orçado × gasto por categoria, ritmo e média dos últimos 3 meses |
| `parcelamentos` | Compras parceladas e quanto já está comprometido nos próximos meses |
| `contas_e_cartoes` | Saldos, limites, faturas, fechamento e vencimento |
| `investimentos` | Carteira: total, rendimento, classes, aplicações e vencimentos |
| `historico_investimentos` | Evolução do total investido e cada posição com taxa e vencimento |
| `listar_metas` | Metas de economia |
| `listar_categorias` | Grupos e subcategorias disponíveis, incluindo as criadas por você |
| `regras_de_categoria` | Regras de "aplicar às parecidas" |

### Edição

O cliente (claude.ai, Claude Desktop…) costuma pedir sua permissão antes de cada uma. As de apagar vêm marcadas como destrutivas.

| Ferramenta | O que faz |
|---|---|
| `editar_transacao` | Muda nome, valor, data, observação, categoria; oculta ou mostra; `restaurar_original` desfaz |
| `recategorizar` | Muda a categoria, opcionalmente aplicando às parecidas |
| `registrar_gasto` | Registra um gasto ou entrada que não passou pelo banco |
| `apagar_transacao` | Apaga uma transação criada à mão (as do banco só podem ser ocultadas) |
| `criar_categoria` / `apagar_categoria` | Subcategorias próprias |
| `remover_regra_de_categoria` | Desfaz uma regra de "aplicar às parecidas" |
| `criar_meta` / `atualizar_meta` / `apagar_meta` | Metas de economia (nome, valor, guardado, prazo) |
| `definir_orcamento` | Orçamento mensal de um grupo ou subcategoria |
| `definir_meta_de_poupanca` | Quanto guardar por mês |

## Testar
```sh
curl -s https://liu-liu.vercel.app/api/mcp -H "Authorization: Bearer SEU_TOKEN" \
  -H "content-type: application/json" -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
