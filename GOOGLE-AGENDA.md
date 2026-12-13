# OrganizaApp · Google Agenda

Esta entrega implementa o primeiro item de Agenda e integração no roadmap de 10/12/2026. O comando `conectar google agenda` gera um link pessoal de uso único, válido por 10 minutos. O consentimento vincula a agenda ao usuário do WhatsApp. A criação de eventos vem na etapa seguinte.

## Configuração

1. No Supabase, execute `supabase/google_calendar_connections.sql`. A migration pressupõe `public.users.id` do tipo UUID. A tabela permite acesso pela role de serviço usada pela Lambda.
2. No Google Cloud, habilite a Google Calendar API. Configure a tela de consentimento do Google Auth Platform. Para o piloto com audiência externa em modo de teste, adicione a conta Google do piloto como usuária de teste.
3. No API Gateway HTTP API, crie a rota pública `GET /oauth/google/calendar/callback` apontando para a mesma Lambda do WhatsApp, com payload v2.0. Se o endpoint incluir um nome de estágio ou um mapeamento de base path, inclua-o na URL pública registrada no Google. Mantenha código e state da query string fora dos logs.
4. Em Google Auth Platform → Clients, crie um cliente OAuth do tipo Web application. Registre a URL pública completa da rota como URI de redirecionamento autorizada. O código solicita o escopo `https://www.googleapis.com/auth/calendar.events.owned`.
5. Acrescente as chaves abaixo ao mesmo segredo associado à variável `SECRET_ARN` na Lambda. Gere a chave de criptografia localmente com `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Guarde o valor somente no Secrets Manager, junto com o Client Secret.

| Chave | Valor |
| --- | --- |
| `GOOGLE_CALENDAR_CLIENT_ID` | Client ID do Google |
| `GOOGLE_CALENDAR_CLIENT_SECRET` | Client Secret do Google |
| `GOOGLE_CALENDAR_REDIRECT_URI` | A mesma URL HTTPS registrada no Google |
| `GOOGLE_CALENDAR_TOKEN_KEY` | Chave aleatória de 32 bytes em 64 caracteres hexadecimais |

6. Copie os dois arquivos de `src/` para os caminhos equivalentes no repositório, gere o bundle com o build atual e publique a Lambda. A Lambda deve conseguir acessar `oauth2.googleapis.com`.

## Teste de ponta a ponta

1. Envie apenas `conectar google agenda` no WhatsApp. Abra o link recebido e autorize o acesso com a conta de teste. O navegador deve exibir **Google Agenda conectado ao OrganizaApp**.
2. No SQL Editor, confira o vínculo sem consultar o conteúdo do token.

   ```sql
   select user_id, connected_at, encrypted_refresh_token is not null as token_salvo
   from public.google_calendar_connections
   where connected_at is not null;
   ```

3. Reabra o link e tente autorizar novamente. Um callback já consumido deve recusar o segundo uso. Em um novo pedido, recuse o consentimento e confirme que o vínculo anterior permanece.

A chave AES-256-GCM é necessária para ler os tokens armazenados. Preserve-a entre deploys. Para revogar o acesso no piloto, remova a autorização nas conexões da conta Google. A remoção do vínculo no aplicativo e a renovação do token de acesso ainda precisam de implementação. Para criar o primeiro evento, use o refresh token do usuário e a agenda `primary`.
