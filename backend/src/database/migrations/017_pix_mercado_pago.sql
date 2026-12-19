ALTER TABLE pedidos ADD COLUMN pix_online boolean NOT NULL DEFAULT false;

CREATE TABLE mercado_pago_lojas (
  estabelecimento_id bigint PRIMARY KEY REFERENCES estabelecimentos(id) ON DELETE CASCADE,
  vendedor_id text NOT NULL UNIQUE,
  credenciais text NOT NULL,
  expira_em timestamptz NOT NULL,
  producao boolean NOT NULL,
  ativo boolean NOT NULL DEFAULT false
);

CREATE TABLE mercado_pago_oauth (
  estabelecimento_id bigint PRIMARY KEY REFERENCES estabelecimentos(id) ON DELETE CASCADE,
  sessao_id uuid NOT NULL REFERENCES sessoes(id) ON DELETE CASCADE,
  estado_hash text NOT NULL UNIQUE,
  verificador text NOT NULL,
  expira_em timestamptz NOT NULL
);

CREATE TABLE pix_pagamentos (
  referencia uuid PRIMARY KEY,
  estabelecimento_id bigint NOT NULL,
  pedido_id bigint NOT NULL,
  vendedor_id text NOT NULL,
  producao boolean NOT NULL,
  valor integer NOT NULL CHECK(valor>0),
  comissao integer NOT NULL CHECK(comissao>=0 AND comissao<valor),
  provedor_id text UNIQUE,
  estado text NOT NULL DEFAULT 'pendente',
  qr_codigo text,
  qr_imagem text,
  expira_em timestamptz NOT NULL,
  atualizado_provedor_em timestamptz,
  pago_em timestamptz,
  UNIQUE(estabelecimento_id,pedido_id),
  FOREIGN KEY(estabelecimento_id,pedido_id) REFERENCES pedidos(estabelecimento_id,id) ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION enfileirar_impressao() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.pix_online THEN
    INSERT INTO impressao_fila(estabelecimento_id,pedido_id)
      SELECT NEW.estabelecimento_id,NEW.id
      WHERE EXISTS (SELECT 1 FROM impressao_estacoes WHERE estabelecimento_id=NEW.estabelecimento_id AND ativa);
  END IF;
  RETURN NEW;
END;
$$;
