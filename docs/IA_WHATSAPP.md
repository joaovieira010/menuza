# IA no WhatsApp

Cada loja conecta um número da WhatsApp Cloud API e ativa a assistente no painel **IA no WhatsApp**. A configuração começa desligada. A caixa de entrada mostra as conversas que aguardam atendimento, o histórico recente e o estado dos envios. Quem assume uma conversa pode responder pelo número da loja dentro da janela de atendimento. Devolver a conversa à IA permite responder a novas mensagens.

A Groq classifica o assunto e identifica produtos no catálogo público da loja. O Menuza monta o texto com os dados cadastrados e direciona compras ao cardápio. A assistente usa a abertura configurada, horários informativos, entrega, taxa e retirada. Consultas incertas, alergias, exceções e confirmações de pedidos ou pagamentos são encaminhadas à equipe. Na tela da loja, **Quando chamar a equipe** aceita critérios adicionais de encaminhamento. As respostas têm textos em português, inglês e espanhol. Fotos, áudio e outros formatos são sinalizados como mensagens sem texto e encaminhados à equipe.

## Ambiente de homologação

1. Prepare uma instância e um PostgreSQL exclusivos de homologação. A migration aditiva `014_ia_whatsapp.sql` cria conexões, conversas e mensagens. Execute `npm run migrate` com a conexão desse ambiente. O código da integração usa as tabelas novas no painel, no webhook e no processo de fila.
2. No painel da Meta, configure um app com WhatsApp e Facebook Login for Business. Crie uma configuração de **Embedded Signup v4** para o fluxo **WhatsApp Cloud API**. Cadastre o domínio HTTPS de homologação nas origens/domínios permitidos da Meta.
3. Configure o objeto `whatsapp_business_account` com callback `https://DOMINIO/api/webhooks/whatsapp` e o mesmo token de verificação do servidor. Assine os campos `messages` e `account_update`. A Menuza assina a conta do cliente após confirmar que o token concedido pertence ao app e dá acesso à WABA selecionada e ao número.
4. Faça o teste inicial com pessoas autorizadas pelo app da Meta. Para conectar contas de clientes, confirme o enquadramento da Menuza como Tech Provider, conclua as verificações solicitadas pela Meta e obtenha App Review e acesso avançado para as permissões do fluxo, incluindo `business_management`, `whatsapp_business_management` e `whatsapp_business_messaging`. O fluxo usa um token de integração empresarial por conta. O painel pede um PIN de seis dígitos para registro se a Meta ainda não mostrar o número como conectado.
5. Abra o painel da primeira loja, conecte o número e confirme o final exibido. Ative a IA, envie uma mensagem a partir de um telefone de teste e confira resposta, catálogo, abertura da loja e registro do evento no painel. Teste pausa, retomada, encaminhamento, resposta manual e devolução à IA.
6. Repita com outra WABA e outro número em uma segunda loja. Confirme que nenhuma conversa aparece na loja errada e que cada resposta sai pelo número e pelo catálogo corretos. Teste também desconexão, revogação, encerramento da janela de 24 horas e o pedido para parar de receber mensagens.

Para homologar o webhook antes da aprovação do Embedded Signup, pode-se vincular um número já registrado no app de teste da Meta. Preencha as quatro variáveis `WHATSAPP_TEST_*`, entre na loja indicada e use **Conectar número de teste**. A opção fica indisponível em `NODE_ENV=production`. Use destinatários de teste autorizados pela Meta.

## Variáveis do backend

| Variável                                                                                                    | Configuração                                                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `META_APP_ID`                                                                                               | ID do app Meta.                                                                                                    |
| `META_APP_SECRET`                                                                                           | Segredo do app usado na verificação do webhook e nas chamadas Graph.                                               |
| `META_WEBHOOK_VERIFY_TOKEN`                                                                                 | Valor aleatório escolhido para confirmar o callback no painel Meta.                                                |
| `META_CONFIG_ID`                                                                                            | ID da configuração Embedded Signup v4.                                                                             |
| `META_GRAPH_API_VERSION`                                                                                    | Versão da Graph API. Padrão `v27.0`.                                                                               |
| `WHATSAPP_ENCRYPTION_KEY`                                                                                   | Chave AES-256 de 32 bytes, em 64 caracteres hexadecimais. Guarde em secret manager junto com o backup operacional. |
| `GROQ_API_KEY`                                                                                              | Credencial da Groq.                                                                                                |
| `GROQ_MODEL`                                                                                                | ID de modelo habilitado na conta que suporte Chat Completions em JSON.                                             |
| `WHATSAPP_TEST_STORE_SLUG`, `WHATSAPP_TEST_WABA_ID`, `WHATSAPP_TEST_PHONE_ID`, `WHATSAPP_TEST_ACCESS_TOKEN` | Somente homologação fora de produção, para vincular um único ativo de teste a uma loja designada.                  |

O token de cada número é cifrado no banco e vinculado ao estabelecimento, WABA, número e versão da conexão. A troca da chave exige recifrar ou reconectar as lojas. **Desconectar** apaga a credencial local e interrompe novos envios. Para remover também o acesso concedido ao app, desvincule a integração no gerenciador da Meta. A associação vigente limita cada loja a uma WABA e a um número. O fluxo web implementado é o padrão Cloud API. Coexistência com o app WhatsApp Business e sincronização de histórico exigem fluxos próprios da Meta.

## Fila e operação

- O webhook autentica o corpo bruto e só confirma o recebimento após a persistência. O processamento usa o PostgreSQL existente e começa junto com o servidor. Os envios são enfileirados por ordem de gravação dentro da conversa. A fila acorda após receber eventos ou respostas manuais, agenda os retries e faz uma verificação periódica quando ociosa. Sem componentes pagos adicionais.
- Os limites padrão de IA são 100 mensagens por loja e 12 por conversa em uma hora. Um limite atingido encaminha a conversa à equipe. O worker tenta até três vezes. A Meta pode impor limites próprios.
- Envios confirmados por HTTP aparecem como **Aceito pela Meta**. Os webhooks de status atualizam a entrega. A fila repete rejeições explícitas por limite e preserva um resultado incerto se houver timeout ou interrupção após iniciar o envio. O painel mostra esse estado. Antes de responder de novo, confira a entrega para evitar duplicidade.
- O atendimento só envia texto quando o cliente abre a janela de 24 horas. A integração respeita pedidos de parar e permite retomada explícita com **Voltar a receber mensagens**. A equipe deve acompanhar as conversas aguardando atendimento na caixa de entrada. Os textos recentes podem ser enviados à Groq para classificar a solicitação. Informe esse processamento na política de privacidade e limite o acesso à caixa de entrada. O worker apaga o texto armazenado após 30 dias quando está ativo. Metadados de contato e entrega ficam no PostgreSQL para operação e deduplicação.
- No Render Free, o serviço suspende após inatividade. A primeira entrega pode sofrer atraso por inicialização a frio e a fila só trabalha com o serviço ativo. A latência e o consumo do PostgreSQL e da Groq devem ser medidos durante a homologação. A persistência fica no PostgreSQL, inclusive após reinício do processo.
- Para recuar, pause ou desconecte a loja no painel. Se precisar reverter o aplicativo, preserve as tabelas para manter os registros e faça a reversão de esquema separadamente se houver necessidade. A remoção da migration eliminaria as conexões e os registros da integração.

## Referências

- [Meta Embedded Signup v4](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-4) e [onboarding de clientes para Tech Providers](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider)
- [Política de mensagens do WhatsApp Business](https://business.whatsapp.com/policy) e [referência de eventos de conta](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/account_update/)
- [Render Free](https://render.com/docs/free) e [Groq JSON Object Mode](https://console.groq.com/docs/structured-outputs)
