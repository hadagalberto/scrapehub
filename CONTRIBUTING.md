# Contribuição

## Preparar o ambiente

Use Node.js 26 e o npm que vem com ele. Em um checkout do repositório, execute
`npm ci` na raiz para instalar as versões de `package-lock.json`. A instalação
precisa de acesso ao registry do npm ou de um cache já preenchido.

## Build e verificações

- `npm run build` valida a sintaxe do JavaScript distribuído com `node --check`.
  O pacote executa JavaScript ESM diretamente, sem compilação.
- `npm test` roda toda a suíte com o runner nativo do Node.js.
- O projeto ainda não tem comandos separados de lint, formatação ou análise de
  tipos. O build é a verificação estática disponível. O CI roda instalação,
  build e testes no Ubuntu e no Windows.

Depois de instalar as dependências, os testes funcionam sem internet, contas
ou chaves reais. Use respostas sintéticas para providers, HTTP em loopback e
transporte em memória para MCP. Os testes criam e removem diretórios temporários
dentro do checkout e isolam a configuração de usuário. Para mudanças no
dashboard, teste o renderer de forma headless. Quando acrescentar um exemplo
executável ao README, inclua-o em `test/docs.test.js`.

Para uso manual no checkout, `npm run dashboard` inicia o dashboard e abre
o navegador. `node server.js` inicia somente o servidor HTTP. O
[diretório de dados](README.md#configuração-e-dados-locais) pode ser isolado
com `SCRAPEHUB_HOME`.

## Estrutura do projeto

| Caminho | Responsabilidade |
| --- | --- |
| `bin/`, `main.js` | Launcher do dashboard, entrada MCP e CLI de busca. |
| `server.js`, `public/` | Rotas Express, dashboard e lógica do navegador. |
| `gateway/` | Client, roteamento, validação, cache, cotas, armazenamento JSON e MCP. |
| `gateway/adapters/` | Requisições e normalização por provider. |
| `config.js`, `config.default.json`, `.env.example` | Carregamento da configuração, valores iniciais e variáveis de ambiente. |
| `scripts/`, `test/`, `test-support/` | Checagem de sintaxe, suíte de regressão e fixtures. |
| `.github/workflows/test.yml` | Verificações de CI em Ubuntu e Windows. |

## Adicionar um provider

1. Implemente um adapter em `gateway/adapters/` que estenda `BaseAdapter`.
   Siga o contrato `search(engine, params, key, signal)`, use a chave e o
   sinal recebidos e retorne itens normalizados com `title`, `url`, `snippet`
   e `extra`.
2. Registre o adapter em `gateway/adapters/index.js`. Declare os campos de
   credenciais em `gateway/keyMap.js` e deixe os valores vazios em `.env.example`.
3. Acrescente as entradas em `config.default.json` com nome, engine, API e
   prioridade e atualize a tabela de engines do README. Instalações existentes
   precisam acrescentar as novas entradas ao próprio `config.json`.
4. Cubra a montagem da requisição, a normalização e as falhas esperadas com
   fixtures sintéticas.

[Arquitetura do projeto](docs/ARCHITECTURE.md)
