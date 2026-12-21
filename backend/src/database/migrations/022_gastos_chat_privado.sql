CREATE TABLE gastos_chat_mensagens (
  assinante_id bigint NOT NULL REFERENCES gastos_assinantes(id),
  id uuid NOT NULL,
  mensagem varchar(500) NOT NULL,
  resposta text NOT NULL,
  criado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assinante_id,id)
);

CREATE INDEX gastos_chat_historico
  ON gastos_chat_mensagens(assinante_id,criado_em DESC,id DESC);
