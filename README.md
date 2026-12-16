# app-pai

App web simples de registro de cuidados domiciliares (uso familiar).

- **Telas:** `index.html`, `app.js`, `estilo.css` — publicadas pelo GitHub Pages.
- **Telas:** `cuidados.js` — orientações médicas e documentos/exames (links do Google Drive).
- **Servidor:** `apps_script/Codigo.gs` — Apps Script ligado a uma Planilha Google privada; faz o login
  (usuário e senha), confere as permissões e lê/grava os dados. `apps_script/Cuidados.gs` — orientações médicas e
  documentos (mesmo projeto do Apps Script, em um arquivo à parte).

Este repositório tem **só código**. Nenhum dado de saúde, planilha, e-mail ou senha é guardado aqui.

## Publicar
1. Na planilha: Extensões → Apps Script → colar `apps_script/Codigo.gs` (e, num segundo arquivo criado com
   **+ → Script** chamado `Cuidados`, colar `apps_script/Cuidados.gs`) → Implantar → Nova implantação →
   App da Web (executar como: eu; acesso: qualquer pessoa). Copiar a URL `/exec` para `API_URL` em `app.js`.
2. Recarregar a planilha → menu **App Saúde → Cadastrar usuário ou trocar senha**.
3. GitHub: Settings → Pages → branch `main`, pasta `/ (root)`.

Mudou o `Codigo.gs` ou o `Cuidados.gs`? Implantar → Gerenciar implantações → editar → **Nova versão**.

Mudou `app.js` ou `estilo.css`? Aumente o `?v=` deles no `index.html` (senão o navegador usa a cópia antiga por até 10 min).
