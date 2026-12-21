CREATE TABLE gastos_chat_acessos (
  assinante_id bigint PRIMARY KEY REFERENCES gastos_assinantes(id),
  link_hash varchar(64) NOT NULL UNIQUE,
  senha_hash text NOT NULL
);

CREATE TABLE gastos_chat_sessoes (
  id_hash varchar(64) PRIMARY KEY,
  assinante_id bigint NOT NULL REFERENCES gastos_chat_acessos(assinante_id),
  expira_em timestamptz NOT NULL
);

CREATE INDEX gastos_chat_sessoes_assinante
  ON gastos_chat_sessoes(assinante_id,expira_em);
