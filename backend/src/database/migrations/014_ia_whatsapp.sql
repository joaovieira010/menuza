CREATE TABLE whatsapp_conexoes (
 estabelecimento_id bigint PRIMARY KEY REFERENCES estabelecimentos(id),
 waba_id varchar(32) NOT NULL UNIQUE,
 phone_number_id varchar(32) NOT NULL UNIQUE,
 numero varchar(32) NOT NULL,
 credencial text,
 versao uuid NOT NULL,
 conectado_em timestamptz NOT NULL DEFAULT now(),
 ultimo_webhook_em timestamptz,
 orientacoes varchar(1000) NOT NULL DEFAULT '',
 revisao_ia integer NOT NULL DEFAULT 0,
 estado text NOT NULL CHECK (estado IN ('connected','disconnected','error')),
 modo text NOT NULL DEFAULT 'off' CHECK (modo IN ('off','on','paused')),
 CHECK (estado <> 'connected' OR credencial IS NOT NULL)
);

CREATE TABLE whatsapp_conversas (
 id bigserial PRIMARY KEY,
 estabelecimento_id bigint NOT NULL REFERENCES whatsapp_conexoes(estabelecimento_id),
 versao uuid NOT NULL,
 contato varchar(32) NOT NULL,
 estado text NOT NULL DEFAULT 'ai_active'
   CHECK (estado IN ('ai_active','waiting_human','human_takeover','opted_out')),
 revisao integer NOT NULL DEFAULT 0,
 ultima_entrada timestamptz NOT NULL,
 UNIQUE (estabelecimento_id, id),
 UNIQUE (estabelecimento_id, versao, contato)
);

CREATE TABLE whatsapp_mensagens (
 id bigserial PRIMARY KEY,
 estabelecimento_id bigint NOT NULL,
 conversa_id bigint NOT NULL,
 meta_id varchar(255),
 tipo text NOT NULL CHECK (tipo IN ('text','unsupported','human')),
 entrada varchar(2000),
 resposta varchar(2000),
 encaminhar boolean NOT NULL DEFAULT false,
 saida_meta_id varchar(255),
 entrega text CHECK (entrega IN ('sent','delivered','read','failed')),
 estado text NOT NULL CHECK (
   estado IN ('queued','preparing','sending','sent','skipped','failed','uncertain')
 ),
 revisao integer NOT NULL,
 revisao_ia integer NOT NULL DEFAULT 0,
 tentativas integer NOT NULL DEFAULT 0,
 disponivel_em timestamptz NOT NULL DEFAULT now(),
 prazo timestamptz NOT NULL,
 criado_em timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (estabelecimento_id, conversa_id)
   REFERENCES whatsapp_conversas(estabelecimento_id, id),
 UNIQUE (estabelecimento_id, meta_id),
 UNIQUE (estabelecimento_id, saida_meta_id)
);

CREATE INDEX whatsapp_mensagens_fila ON whatsapp_mensagens (disponivel_em, id)
 WHERE estado IN ('queued','preparing','sending');
CREATE INDEX whatsapp_mensagens_conversa ON whatsapp_mensagens (conversa_id, id DESC);
CREATE INDEX whatsapp_mensagens_limites ON whatsapp_mensagens (estabelecimento_id, criado_em DESC)
 WHERE estado <> 'skipped';
CREATE INDEX whatsapp_conversas_painel ON whatsapp_conversas
 (estabelecimento_id, versao, ultima_entrada DESC);
