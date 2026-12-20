CREATE TABLE gastos_assinantes (
  id bigserial PRIMARY KEY,
  nome varchar(120) NOT NULL,
  telefone varchar(13) NOT NULL UNIQUE,
  valor_acesso integer NOT NULL CHECK (valor_acesso BETWEEN 0 AND 10000000),
  valido_ate date NOT NULL,
  ativo boolean NOT NULL DEFAULT true,
  convite_hash text,
  convite_expira_em timestamptz,
  vinculado_em timestamptz,
  criado_em timestamptz NOT NULL DEFAULT now(),
  atualizado_em timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gastos_pessoais (
  id bigserial PRIMARY KEY,
  assinante_id bigint NOT NULL REFERENCES gastos_assinantes(id) ON DELETE CASCADE,
  dia date NOT NULL,
  valor integer NOT NULL CHECK (valor BETWEEN 1 AND 100000000),
  descricao varchar(160) NOT NULL,
  categoria varchar(32) NOT NULL,
  cancelado_em timestamptz,
  criado_em timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gastos_pessoais_por_data ON gastos_pessoais(assinante_id,dia DESC,id DESC) WHERE cancelado_em IS NULL;

CREATE TABLE gastos_whatsapp_eventos (
  id bigserial PRIMARY KEY,
  meta_id varchar(255) NOT NULL UNIQUE,
  assinante_id bigint NOT NULL REFERENCES gastos_assinantes(id) ON DELETE CASCADE,
  resposta text,
  estado text NOT NULL DEFAULT 'queued' CHECK (estado IN ('queued','sending','sent','failed')),
  disponivel_em timestamptz NOT NULL DEFAULT now(),
  prazo timestamptz NOT NULL,
  criado_em timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gastos_whatsapp_fila ON gastos_whatsapp_eventos(disponivel_em) WHERE estado IN ('queued','sending');
CREATE INDEX gastos_whatsapp_limites ON gastos_whatsapp_eventos(assinante_id,criado_em DESC);
