CREATE TABLE vendas_externas (
  id bigserial PRIMARY KEY,
  estabelecimento_id bigint NOT NULL REFERENCES estabelecimentos(id) ON DELETE CASCADE,
  idempotencia uuid NOT NULL,
  dia date NOT NULL,
  total integer NOT NULL CHECK (total BETWEEN 1 AND 100000000),
  forma_pagamento text NOT NULL CHECK (forma_pagamento IN ('pix','cartao','dinheiro','outro')),
  descricao varchar(1000) NOT NULL DEFAULT '',
  criado_em timestamptz NOT NULL DEFAULT now(),
  cancelado_em timestamptz,
  UNIQUE (estabelecimento_id,idempotencia)
);

CREATE INDEX vendas_externas_loja_dia ON vendas_externas(estabelecimento_id,dia DESC,id DESC);
