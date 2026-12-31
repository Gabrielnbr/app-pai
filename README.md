# app-pai

App web simples de registro de cuidados domiciliares (uso familiar).

- **Telas:** `index.html`, `app.js`, `estilo.css` — publicadas pelo GitHub Pages.
- **Telas:** `cuidados.js` — orientações médicas e documentos/exames (links do Google Drive); `corpo.js` — registro do corpo;
  `eventos.js` — eventos de saúde (gripe, herpes zoster), que juntam registros, remédios e consultas.
- **Servidor:** `apps_script/Codigo.gs` — Apps Script ligado a uma Planilha Google privada; faz o login
  (usuário e senha), confere as permissões e lê/grava os dados. `apps_script/Cuidados.gs` — orientações médicas e
  documentos; `apps_script/Corpo.gs` — registro do corpo; `apps_script/Eventos.gs` — eventos de saúde (mesmo projeto do Apps Script, em arquivos à parte).

Este repositório tem **só código**. Nenhum dado de saúde, planilha, e-mail ou senha é guardado aqui.

## Publicar
1. Na planilha: Extensões → Apps Script → colar `apps_script/Codigo.gs` (e, em arquivos criados com
   **+ → Script** chamados `Cuidados`, `Corpo` e `Eventos`, colar o arquivo de mesmo nome da pasta `apps_script`) → Implantar → Nova implantação →
   App da Web (executar como: eu; acesso: qualquer pessoa). Copiar a URL `/exec` para `API_URL` em `app.js`.
2. Recarregar a planilha → menu **App Saúde → Cadastrar usuário ou trocar senha**.
3. GitHub: Settings → Pages → branch `main`, pasta `/ (root)`.

Mudou algum arquivo `.gs`? Implantar → Gerenciar implantações → editar → **Nova versão**.

Mudou `app.js` ou `estilo.css`? Aumente o `?v=` deles no `index.html` (senão o navegador usa a cópia antiga por até 10 min).
