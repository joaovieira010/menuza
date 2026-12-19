CREATE TABLE impressao_estacoes (
  estabelecimento_id bigint PRIMARY KEY REFERENCES estabelecimentos(id) ON DELETE CASCADE,
  credencial_hash text NOT NULL UNIQUE,
  ativa boolean NOT NULL DEFAULT false,
  impressora varchar(250),
  ultimo_contato timestamptz
);

CREATE TABLE impressao_fila (
  estabelecimento_id bigint NOT NULL,
  pedido_id bigint NOT NULL,
  estado text NOT NULL DEFAULT 'pendente'
    CHECK (estado IN ('pendente', 'em_envio', 'enviado', 'incerto')),
  tentativa uuid,
  iniciada_em timestamptz,
  PRIMARY KEY (estabelecimento_id, pedido_id),
  FOREIGN KEY (estabelecimento_id, pedido_id)
    REFERENCES pedidos(estabelecimento_id, id) ON DELETE CASCADE
);

CREATE INDEX impressao_fila_aberta ON impressao_fila(estabelecimento_id, estado, pedido_id)
  WHERE estado IN ('pendente', 'em_envio', 'incerto');

CREATE FUNCTION enfileirar_impressao() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO impressao_fila(estabelecimento_id, pedido_id)
    SELECT NEW.estabelecimento_id, NEW.id
    WHERE EXISTS (SELECT 1 FROM impressao_estacoes WHERE estabelecimento_id=NEW.estabelecimento_id AND ativa);
  RETURN NEW;
END;
$$;

CREATE TRIGGER pedido_impressao_automatica AFTER INSERT ON pedidos
  FOR EACH ROW EXECUTE FUNCTION enfileirar_impressao();
