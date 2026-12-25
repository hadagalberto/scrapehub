# ScrapeHub

Gateway local para APIs de scraping e busca. O ScrapeHub escolhe um provider por
prioridade, acompanha o uso por API e tenta outro provider quando uma busca falha.
O dashboard permite configurar chaves, acompanhar resultados e testar buscas.

## Instalação e primeiro uso

Use Node.js 26, a versão usada no CI. Para instalar o pacote globalmente, use
`npm install -g scrapehub` e execute `scrapehub`. O comando inicia o dashboard
e abre o navegador em `http://127.0.0.1:4545` por padrão.

Em um checkout do projeto, instale as dependências com `npm ci` e inicie o
dashboard com `npm run dashboard`. Para iniciar o servidor HTTP sem abrir um
navegador, execute `node server.js` no checkout.

Na primeira execução do launcher, são criados `config.json` e `.env` no
diretório de dados. Abra **Configurações** e cadastre as chaves das APIs que
deseja usar. As buscas de exemplo abaixo precisam de um provider configurado
para o engine escolhido.

[Contribuição e testes](CONTRIBUTING.md) · [Arquitetura](docs/ARCHITECTURE.md)

## Dashboard

- **Overview** exibe o uso por provider e estatísticas das últimas 24 horas.
- **Playground** executa buscas. YouTube e Amazon usam busca por texto nessa tela.
- **Analytics** mostra o volume por hora e por engine e a proporção de sucessos.
- **Histórico** lista as últimas buscas e permite filtrar por engine.
- **Configurações** gerencia chaves, habilita ou desabilita providers, edita
  prioridade e quota e muda a ordem de fallback. Chaves salvas no dashboard
  são gravadas no `.env` e aplicadas imediatamente nesse processo.

## MCP por stdio

Em um cliente MCP que inicia comandos locais, configure o comando
`scrapehub-mcp` após instalar o pacote. O exemplo abaixo usa o formato de
`claude_desktop_config.json`. Se o cliente não encontrar o executável no
`PATH`, use o caminho absoluto do comando instalado.

```json
{
  "mcpServers": {
    "scrapehub": {
      "command": "scrapehub-mcp"
    }
  }
}
```

Também é possível iniciar o mesmo servidor com `scrapehub mcp`. O dashboard
pode ficar desligado. Use o mesmo `SCRAPEHUB_HOME` nos dois processos para
compartilhar os arquivos. Se alterar chaves pelo dashboard com o MCP já
em execução, reinicie o processo MCP para carregar os novos valores do `.env`.

- `scrapehub_search` aceita `engine` e os campos opcionais `q`, `url`,
  `location`, `handle`, `mode`, `v`, `channelId`, `asin` e `useCache`.
  Consulte a tabela para saber quais campos cada engine exige.
- `scrapehub_list_providers` lista nome, engine, API, estado e prioridade dos
  providers configurados.

## API HTTP

Com o dashboard rodando, salve este exemplo em um arquivo `.mjs` e execute-o
com Node.js. Ajuste a URL se estiver usando outra porta.

```js
const response = await fetch("http://127.0.0.1:4545/api/search", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ engine: "maps", q: "pizzaria", location: "Sao Paulo, BR" }),
});
const data = await response.json();
if (!response.ok) throw new Error(data.error);
console.log(data);
```

A resposta de sucesso tem `provider`, `cached` e `results`. Erros de busca
retornam um objeto com `error`.

## CLI de busca

Em um checkout, a CLI envia o argumento posicional como `q`. Use-a para
`maps`, `serp`, `web` ou buscas textuais no YouTube e na Amazon. Para os
engines e modos que exigem outros campos, use HTTP, MCP ou o client conforme
os parâmetros aceitos por cada interface.

```bash
node main.js maps "pizzaria" --location "Sao Paulo, BR"
node main.js serp "melhores agencias de marketing SP" --no-cache
node main.js web "python asyncio tutorial"
```

A CLI imprime o resultado em JSON. Em caso de falha, a mensagem vai para
stderr e o processo termina com código diferente de zero.

## Client JavaScript

Salve o exemplo em um arquivo `.mjs` na raiz do checkout e execute-o com Node.js.

```js
import { search } from "./gateway/client.js";

const result = await search("maps", { q: "pizzaria", location: "Sao Paulo, BR" });
for (const item of result.results) console.log(item.title, item.url);
```

## Engines e providers

A tabela mostra a cadeia de fallback do arquivo [config.default.json](config.default.json),
na ordem usada em uma nova instalação. A coluna de parâmetros descreve HTTP e
o client JavaScript. As chaves de entrada aceitas no MCP estão na seção anterior.

| Engine | Cadeia de fallback | Parâmetros principais |
| --- | --- | --- |
| maps | HasData → SerpApi → Outscraper | `q`, `location?` |
| serp | HasData → SerpApi → Brave → ScraperAPI → ScrapingBee → Bing → Google CSE | `q`, `location?`, `gl?`, `hl?` |
| web | Google CSE → Brave → SerpApi → Bing → ScraperAPI → ScrapingBee | `q`, `location?` |
| fetch | ScraperAPI → ScrapingBee | `url` HTTP(S), `render?`. O HTML vem em `results[0].extra.html`. |
| instagram | HasData → SerpApi → Outscraper | `handle` sem `@`. O conteúdo disponível depende do provider. |
| youtube | HasData → SerpApi | `mode` igual a `search` com `q`, `video` com `v`, ou `channel` com `channelId`. Sem modo explícito, `v` tem precedência sobre `channelId`. |
| amazon | HasData → SerpApi → ScraperAPI | `q` para busca ou `asin` para produto, com `domain?` como `www.amazon.com.br`. |
| shopify | HasData | `url` HTTP(S) da loja |

Parâmetros adicionais como `gl`, `hl` e `render` dependem do adapter.
A entrada do Bing é mantida por compatibilidade com configurações antigas. A
[auditoria](docs/AUDIT-2026-12.md#suspected-issues-and-known-limitations)
registra a desativação da API legada e as limitações de verificação ao vivo.

## Configuração e dados locais

Por padrão, os dados ficam em `~/.scrapehub/`, dentro do diretório pessoal.
Defina `SCRAPEHUB_HOME` no ambiente do processo para usar outro diretório.
Os arquivos são `config.json`, `.env` e `data/store.json`, que guarda uso,
cache e histórico.

- **Porta.** Defina `DASHBOARD_PORT` no ambiente ou no `.env` do ScrapeHub.
  Aceita um inteiro de 0 a 65535. O padrão é 4545. Com 0, use a URL impressa
  após o servidor escolher a porta. O dashboard escuta em `127.0.0.1` e
  responde `403` a requisições com `Host` que não seja `localhost`,
  `127.0.0.1` ou `[::1]`, ou vindas de outra origem.
- **Chaves.** As variáveis aceitas estão em [.env.example](.env.example).
  Google CSE precisa também de `GOOGLE_CSE_CX` e usa o primeiro ID configurado.
  Valores de chaves separados por vírgula são alternados por busca. Quando um
  provider sinaliza limite ou falta de crédito, o router tenta as demais
  chaves do provider antes de seguir para o próximo da lista.
- **Providers.** Em `config.json`, `providers` contém registros com `name`
  único, `engine` e `api`. Menor `priority` roda primeiro. Na ausência de
  prioridade, o router usa 100. `enabled: false` desabilita o registro.
  `dailyQuota` e `monthlyQuota` definem cotas locais em períodos do calendário
  local. Quando ambas existem, a cota diária tem precedência. O contador é
  compartilhado por API e período, inclusive entre engines e entre chaves.
  Ajuste a cota local se cadastrar chaves de várias contas.
- **Cache.** `cache.ttlSeconds` define a validade em segundos em `config.json`
  e vem com 21600 no template. Use 0 para desabilitar o cache. Use
  `--no-cache` na CLI, `useCache: false` via HTTP, MCP ou client, ou
  **ignorar cache** no Playground para fazer uma busca sem ler ou gravar cache.

Se houver um erro em `config.json`, corrija o arquivo no diretório de dados
usando [config.default.json](config.default.json) como referência. O dashboard
mantém o arquivo original para reparo. Após salvar a correção, atualize o painel.
