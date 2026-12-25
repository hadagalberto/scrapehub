# Changelog

## Unreleased

- **Mudança incompatível:** o dashboard e a API REST passam a escutar só em
  `127.0.0.1`. Antes o servidor aceitava conexões em todas as interfaces da
  máquina. Requisições com `Host` diferente de `localhost`, `127.0.0.1` ou
  `[::1]`, ou vindas de outra origem, recebem `403`. Para acessar de outra
  máquina, use um túnel SSH até a porta local.
- Corrige as instruções de instalação e configuração e verifica os exemplos
  de busca HTTP, CLI, client JavaScript e configuração MCP em testes.
- Exibe erros de requisição e configuração no dashboard e no MCP. Mantém a
  chave editável para nova tentativa quando o salvamento falha.
- Informa argumentos incorretos na CLI e falhas de inicialização do dashboard
  e do MCP com mensagens curtas e código de saída diferente de zero.
- Documenta como preparar, verificar e testar o projeto e amplia a cobertura
  de regressão para o launcher, adapters, renderer e armazenamento.
