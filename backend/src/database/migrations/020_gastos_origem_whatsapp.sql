ALTER TABLE gastos_whatsapp_eventos ADD COLUMN phone_number_id varchar(32);

CREATE INDEX gastos_whatsapp_fila_origem
  ON gastos_whatsapp_eventos(phone_number_id,disponivel_em)
  WHERE estado IN ('queued','sending');
