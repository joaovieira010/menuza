const { Router } = require("express");
const { z } = require("zod");
const pool = require("../database/pool");
const { parse } = require("../middlewares/validation");

const router = Router();
const period = z
  .object({ inicio: z.iso.date(), fim: z.iso.date() })
  .refine(
    ({ inicio, fim }) =>
      inicio >= "2000-01-01" &&
      inicio <= fim &&
      Date.parse(fim) - Date.parse(inicio) <= 365 * 86400000,
    "Selecione um período válido de até 366 dias.",
  );

router.get("/", async (req, res) => {
  const { inicio, fim } = parse(period, req.query);
  const {
    rows: [report],
  } = await pool.query(
    `WITH vendas AS MATERIALIZED (
      SELECT id, total, forma_pagamento, (criado_em AT TIME ZONE 'America/Sao_Paulo')::date AS dia, 'cardapio' AS origem
      FROM pedidos p WHERE estabelecimento_id=$1 AND status<>'cancelado'
        AND (NOT p.pix_online OR EXISTS (SELECT 1 FROM pix_pagamentos px WHERE px.estabelecimento_id=p.estabelecimento_id AND px.pedido_id=p.id AND px.producao AND px.estado='approved'))
        AND criado_em >= ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
        AND criado_em < (($3::date+1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
      UNION ALL
      SELECT NULL, total, forma_pagamento, dia, 'externa'
      FROM vendas_externas WHERE estabelecimento_id=$1 AND cancelado_em IS NULL AND dia BETWEEN $2 AND $3
    )
    SELECT count(*)::int AS pedidos, COALESCE(sum(total),0)::text AS total,
      COALESCE(round(avg(total)),0)::int AS ticket_medio,
      COALESCE((SELECT jsonb_agg(o ORDER BY o.origem) FROM (
        SELECT origem,count(*)::int AS pedidos,sum(total)::text AS total FROM vendas GROUP BY origem
      ) o),'[]') AS origens,
      COALESCE((SELECT jsonb_agg(d ORDER BY d.dia) FROM (
        SELECT dia,count(*)::int AS pedidos,sum(total)::text AS total FROM vendas GROUP BY dia
      ) d),'[]') AS dias,
      COALESCE((SELECT jsonb_agg(m ORDER BY m.forma_pagamento) FROM (
        SELECT forma_pagamento,count(*)::int AS pedidos,sum(total)::text AS total FROM vendas GROUP BY forma_pagamento
      ) m),'[]') AS meios,
      COALESCE((SELECT jsonb_agg(t ORDER BY t.quantidade DESC,t.nome) FROM (
        SELECT i.nome,sum(i.quantidade)::int AS quantidade FROM itens_pedido i
          JOIN vendas v ON v.id=i.pedido_id WHERE i.estabelecimento_id=$1
          GROUP BY i.nome ORDER BY quantidade DESC,i.nome LIMIT 10
      ) t),'[]') AS produtos
    FROM vendas`,
    [req.user.estabelecimento_id, inicio, fim],
  );
  res.json(report);
});

module.exports = router;
