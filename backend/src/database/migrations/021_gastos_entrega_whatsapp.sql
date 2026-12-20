ALTER TABLE gastos_whatsapp_eventos
  ADD COLUMN saida_meta_id varchar(255),
  ADD COLUMN entrega text CHECK (entrega IN ('sent','delivered','read','failed')),
  ADD COLUMN codigo_falha_meta integer;

CREATE INDEX gastos_whatsapp_saida_origem
  ON gastos_whatsapp_eventos(phone_number_id,saida_meta_id)
  WHERE saida_meta_id IS NOT NULL;
