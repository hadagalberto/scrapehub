# Arquitetura

O ScrapeHub é um gateway local para APIs de scraping e busca. Uma consulta
seleciona um engine (`maps`, `serp`, `web`, `fetch`, `instagram`, `youtube`,
`amazon` ou `shopify`) e recebe resultados normalizados de um provider.

## Entradas

| Entrada | Caminho |
| --- | --- |
| Dashboard e API REST | `scrapehub` (`bin/scrapehub.js`) prepara os arquivos locais, inicia `server.js` em `127.0.0.1` e abre o navegador após o bind. O Express serve `public/` e os endpoints `/api/*`, incluindo `POST /api/search`. |
| CLI de busca | `node main.js <engine> "query"` passa o texto como `q`, processa `--location` e `--no-cache` e imprime JSON. Em caso de falha, escreve em stderr e encerra com código 1. |
| Uso em código | `gateway/client.js` oferece `search(engine, options)` e cria o router no primeiro uso. |
| MCP por stdio | `scrapehub-mcp` (`bin/mcp.js`) ou `scrapehub mcp` inicia as tools de busca e listagem de providers de `gateway/mcpServer.js`. |

## Fluxo de busca e estado

1. `gateway/router.js` relê a configuração, ordena os providers habilitados do
   engine por prioridade e verifica cache e quota para cada candidato.
2. `gateway/adapters/` monta as requisições de cada API e normaliza os resultados
   em `{ title, url, snippet, extra }`. O adapter base cuida da rotação de chaves,
   dos limites de corpo e tempo HTTP e da classificação de erros. O router tenta outra chave em
   caso de limite, ou segue para o próximo provider quando a tentativa falha.
3. `gateway/store.js` reserva quota em um arquivo auxiliar e grava de forma
   atômica em `data/store.json` o cache com TTL, o uso por API e
   período e o histórico de buscas. Apenas buscas bem-sucedidas enviadas ao
   provider incrementam o uso. Resultados em cache podem ser servidos mesmo com a
   quota esgotada.

`gateway/paths.js` define o diretório de dados (`SCRAPEHUB_HOME` ou
`~/.scrapehub/`). `config.js` inicializa `config.json` a partir de
`config.default.json` e o relê a cada consulta. A API relata JSON inválido ou
uma lista de providers inválida sem substituir o arquivo. O dashboard usa `gateway/keyMap.js`
e `gateway/envFile.js` para exibir e atualizar as chaves salvas em `.env`.

## Build e execução

O pacote usa JavaScript ESM executado diretamente pelo Node.js.
[CONTRIBUTING.md](../CONTRIBUTING.md) descreve a instalação, o build, os testes
e a execução local.
