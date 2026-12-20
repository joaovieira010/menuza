const { whatsappUrl } = require("./whatsapp");
const catalog = require("./catalog");
const { findCoupon, couponDiscount } = require("./coupons");
const brl = (v) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(
    v / 100,
  );
function fail(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  throw e;
}
function calculateBase(data, menu) {
  let subtotal = 0;
  const itens = data.itens.map((item) => {
    const product = menu.produtos.find(
      (p) => String(p.id) === String(item.produto_id),
    );
    if (!product) fail("Produto indisponível neste estabelecimento.");
    const categoryId = String(item.categoria_id ?? product.categoria_id);
    if (
      item.categoria_id !== undefined &&
      !(product.categoria_ids ?? [product.categoria_id]).some(
        (id) => String(id) === categoryId,
      )
    )
      fail("Produto indisponível nesta categoria.");
    const groups = product.grupos_por_categoria?.[categoryId] ?? product.grupos;
    if (new Set(item.adicionais.map(String)).size !== item.adicionais.length)
      fail("Adicional repetido.");
    const extras = item.adicionais.map((id) => {
      const a = groups
        .flatMap((g) => g.adicionais)
        .find((a) => String(a.id) === String(id));
      if (!a) fail("Adicional indisponível para este produto.");
      return a;
    });
    for (const g of groups) {
      const count = extras.filter(
        (a) => String(a.grupo_id) === String(g.id),
      ).length;
      if (count < g.minimo || count > g.maximo)
        fail(`Selecione de ${g.minimo} a ${g.maximo} adicionais em ${g.nome}.`);
    }
    const unit = product.preco + extras.reduce((n, a) => n + a.preco, 0);
    subtotal += unit * item.quantidade;
    return { ...item, nome: product.nome, preco: product.preco, extras, unit };
  });
  const taxa_entrega =
    data.modalidade === "entrega" ? menu.loja.taxa_entrega : 0;
  const total = subtotal + taxa_entrega;
  if (!Number.isSafeInteger(total) || total > 10000000)
    fail("Pedido excede o limite permitido.");
  return { itens, subtotal, taxa_entrega, total };
}
function checkChange(data, total) {
  if (data.troco_para != null && data.troco_para < total)
    fail("O valor para troco deve ser maior ou igual ao total.");
}
function calculate(data, menu) {
  const result = calculateBase(data, menu);
  checkChange(data, result.total);
  return result;
}
function checkOrderAvailability(loja, subscription, data) {
  if (!subscription.adicionais && data.itens.some((i) => i.adicionais.length))
    fail("Adicionais não disponíveis no plano atual.");
  if (!loja.aberto) fail("Este estabelecimento está fechado.");
  if (loja[`${data.modalidade}_ativa`] === false)
    fail(
      data.modalidade === "entrega"
        ? "Este estabelecimento não está recebendo pedidos de entrega."
        : "Este estabelecimento não está recebendo pedidos de retirada.",
    );
}
async function priceWithCoupon(db, loja, data, menu, lock) {
  const base = calculateBase(data, menu);
  const coupon = await findCoupon(db, loja.id, data.cupom_codigo, lock);
  const desconto = await couponDiscount(db, coupon, base.subtotal, brl);
  return {
    ...base,
    cupom_id: coupon.id,
    cupom_codigo: coupon.codigo,
    total_original: base.total,
    desconto,
    total: base.total - desconto,
  };
}
async function quoteCoupon(db, slug, data) {
  const {
    rows: [loja],
  } = await db.query("SELECT * FROM estabelecimentos WHERE slug=$1", [slug]);
  if (!loja || loja.excluido_em) fail("Estabelecimento não encontrado.", 404);
  const subscription = await require("./billing").assertAccess(db, loja.id);
  checkOrderAvailability(loja, subscription, data);
  const {
    cupom_codigo,
    subtotal,
    taxa_entrega,
    total_original,
    desconto,
    total,
  } = await priceWithCoupon(db, loja, data, await catalog(db, loja), false);
  return {
    cupom_codigo,
    subtotal,
    taxa_entrega,
    total_original,
    desconto,
    total,
  };
}
function message(loja, data, order) {
  const e = data.endereco;
  return [
    `🔔 NOVO PEDIDO #${String(order.numero).padStart(6, "0")}`,
    "",
    `Cliente: ${data.cliente.nome} - ${data.cliente.telefone}`,
    "",
    "Itens:",
    ...order.itens.map(
      (i) =>
        `${i.quantidade}x ${i.nome}${i.extras.length ? " (" + i.extras.map((a) => a.nome).join(", ") + ")" : ""} — ${brl(i.unit * i.quantidade)}${i.observacao ? " / Obs.: " + i.observacao : ""}`,
    ),
    "",
    `Subtotal: ${brl(order.subtotal)}`,
    ...(data.modalidade === "entrega"
      ? [`Taxa de Entrega: ${brl(order.taxa_entrega)}`]
      : []),
    ...(order.cupom_codigo
      ? [`Cupom: ${order.cupom_codigo}`, `Desconto: - ${brl(order.desconto)}`]
      : []),
    `Total: ${brl(order.total)}`,
    "",
    `Tipo de Entrega: ${data.modalidade === "entrega" ? "Entrega em domicílio" : "Retirada no estabelecimento"}`,
    "",
    data.modalidade === "entrega"
      ? `Endereço: ${[e.rua, e.numero, e.bairro, e.complemento, e.referencia].filter(Boolean).join(", ")}`
      : `Retirada: No estabelecimento ${loja.nome}`,
    "",
    `Forma de Pagamento: ${{ dinheiro: "Dinheiro", pix: "Pix", cartao: "Cartão" }[data.forma_pagamento]}`,
    ...(data.troco_para != null
      ? [
          `Troco: ${brl(data.troco_para - order.total)} (para ${brl(data.troco_para)})`,
        ]
      : []),
    "",
    `Observações: ${data.observacoes || "Nenhuma"}`,
  ].join("\n");
}
async function createOrder(pool, slug, data) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // Serializa pedidos da mesma loja e mantém contador e pedido na mesma transação.
    const {
      rows: [loja],
    } = await c.query(
      "SELECT * FROM estabelecimentos WHERE slug=$1 FOR UPDATE",
      [slug],
    );
    if (!loja) fail("Estabelecimento não encontrado.", 404);
    const subscription = await require("./billing").assertAccess(c, loja.id);
    const fingerprint = require("node:crypto")
      .createHash("sha256")
      .update(JSON.stringify(data))
      .digest("hex");
    if (data.idempotencia) {
      const {
        rows: [previous],
      } = await c.query(
        "SELECT requisicao_hash,resposta FROM pedidos WHERE estabelecimento_id=$1 AND idempotencia=$2",
        [loja.id, data.idempotencia],
      );
      if (previous) {
        if (previous.requisicao_hash !== fingerprint)
          fail(
            "A tentativa anterior tem outros dados. Confira o pedido antes de reenviar.",
            409,
          );
        await c.query("COMMIT");
        return previous.resposta;
      }
    }
    if (subscription.limite_pedidos_mes) {
      const {
        rows: [count],
      } = await c.query(
        `SELECT count(*)::int AS n FROM pedidos p WHERE estabelecimento_id=$1 AND date_trunc('month',criado_em AT TIME ZONE 'America/Sao_Paulo')=date_trunc('month',now() AT TIME ZONE 'America/Sao_Paulo')
          AND (NOT p.pix_online OR EXISTS (SELECT 1 FROM pix_pagamentos x WHERE x.estabelecimento_id=p.estabelecimento_id AND x.pedido_id=p.id AND x.producao AND x.pago_em IS NOT NULL))`,
        [loja.id],
      );
      if (count.n >= subscription.limite_pedidos_mes)
        fail(
          "Limite mensal de pedidos atingido. Contate o estabelecimento.",
          409,
        );
    }
    checkOrderAvailability(loja, subscription, data);
    const menu = await catalog(c, loja);
    const result = data.cupom_codigo
      ? await priceWithCoupon(c, loja, data, menu, true)
      : calculate(data, menu);
    if (data.cupom_codigo) checkChange(data, result.total);
    let seller, pixConfig;
    if (data.pix_online) {
      const mercadoPago = require("./mercado-pago");
      pixConfig = mercadoPago.config();
      if (mercadoPago.availableForStore(pixConfig, loja.slug)) {
        seller = (
          await c.query(
            "SELECT vendedor_id FROM mercado_pago_lojas WHERE estabelecimento_id=$1 AND ativo AND producao=$2",
            [loja.id, pixConfig.live],
          )
        ).rows[0];
      }
      if (!seller || result.total <= 0)
        fail("Pix online indisponível para este pedido.", 409);
    }
    const {
      rows: [cliente],
    } = await c.query(
      "INSERT INTO clientes(estabelecimento_id,nome,telefone) VALUES($1,$2,$3) ON CONFLICT(estabelecimento_id,telefone) DO UPDATE SET nome=EXCLUDED.nome RETURNING id",
      [loja.id, data.cliente.nome, data.cliente.telefone],
    );
    const numero = loja.proximo_numero;
    await c.query(
      "UPDATE estabelecimentos SET proximo_numero=proximo_numero+1 WHERE id=$1",
      [loja.id],
    );
    const e = data.endereco;
    const couponValues = result.cupom_id
      ? [
          result.cupom_id,
          result.cupom_codigo,
          result.total_original,
          result.desconto,
        ]
      : [];
    const {
      rows: [pedido],
    } = await c.query(
      `INSERT INTO pedidos(estabelecimento_id,cliente_id,numero,modalidade,forma_pagamento,troco_para,subtotal,taxa_entrega,total,cliente_nome,cliente_telefone,observacoes,rua,numero_endereco,bairro,complemento,referencia${seller ? ",pix_online" : ""}${couponValues.length ? ",cupom_id,cupom_codigo,total_original,desconto" : ""})
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17${seller ? ",true" : ""}${couponValues.length ? ",$18,$19,$20,$21" : ""}) RETURNING id`,
      [
        loja.id,
        cliente.id,
        numero,
        data.modalidade,
        data.forma_pagamento,
        data.troco_para,
        result.subtotal,
        result.taxa_entrega,
        result.total,
        data.cliente.nome,
        data.cliente.telefone,
        data.observacoes,
        e.rua,
        e.numero,
        e.bairro,
        e.complemento,
        e.referencia,
        ...couponValues,
      ],
    );
    for (const i of result.itens) {
      const {
        rows: [saved],
      } = await c.query(
        "INSERT INTO itens_pedido(estabelecimento_id,pedido_id,produto_id,nome,preco,quantidade,observacao) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",
        [
          loja.id,
          pedido.id,
          i.produto_id,
          i.nome,
          i.preco,
          i.quantidade,
          i.observacao,
        ],
      );
      for (const a of i.extras)
        await c.query(
          "INSERT INTO itens_pedido_adicionais(estabelecimento_id,item_pedido_id,adicional_id,nome,preco) VALUES($1,$2,$3,$4,$5)",
          [loja.id, saved.id, a.id, a.nome, a.preco],
        );
    }
    await c.query(
      "INSERT INTO historico_pedidos(estabelecimento_id,pedido_id,status) VALUES($1,$2,$3)",
      [loja.id, pedido.id, "pendente"],
    );
    if (seller) {
      const comissao = pixConfig.live
        ? Math.min(
            result.total - 1,
            Math.round((result.total * pixConfig.fee) / 10000),
          )
        : 0;
      await c.query(
        `INSERT INTO pix_pagamentos(referencia,estabelecimento_id,pedido_id,vendedor_id,producao,valor,comissao,expira_em)
         VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '45 minutes')`,
        [
          data.idempotencia,
          loja.id,
          pedido.id,
          seller.vendedor_id,
          pixConfig.live,
          result.total,
          comissao,
        ],
      );
    }
    const mensagem = message(loja, data, { ...result, numero });
    const response = {
      id: pedido.id,
      numero,
      total: result.total,
      ...(result.cupom_codigo && {
        cupom_codigo: result.cupom_codigo,
        total_original: result.total_original,
        desconto: result.desconto,
      }),
      ...(seller
        ? { pix_referencia: data.idempotencia }
        : { mensagem, whatsapp_url: whatsappUrl(loja.whatsapp, mensagem) }),
    };
    if (data.idempotencia)
      await c.query(
        "UPDATE pedidos SET idempotencia=$2,requisicao_hash=$3,resposta=$4 WHERE id=$1",
        [pedido.id, data.idempotencia, fingerprint, JSON.stringify(response)],
      );
    await c.query("COMMIT");
    return response;
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
}
async function loadOrderItems(db, tenant, ids) {
  const { rows: items } = await db.query(
    "SELECT * FROM itens_pedido WHERE estabelecimento_id=$1 AND pedido_id=ANY($2::bigint[]) ORDER BY id",
    [tenant, ids],
  );
  const { rows: extras } = await db.query(
    "SELECT a.* FROM itens_pedido_adicionais a JOIN itens_pedido i ON i.id=a.item_pedido_id AND i.estabelecimento_id=a.estabelecimento_id WHERE a.estabelecimento_id=$1 AND i.pedido_id=ANY($2::bigint[]) ORDER BY a.id",
    [tenant, ids],
  );
  for (const item of items)
    item.adicionais = extras.filter(
      (extra) => extra.item_pedido_id === item.id,
    );
  return items;
}

function savedMessage(loja, p) {
  return message(
    loja,
    {
      ...p,
      cliente: { nome: p.cliente_nome, telefone: p.cliente_telefone },
      endereco: { ...p, numero: p.numero_endereco },
    },
    {
      ...p,
      itens: p.itens.map((i) => ({
        ...i,
        extras: i.adicionais,
        unit: i.preco + i.adicionais.reduce((sum, a) => sum + a.preco, 0),
      })),
    },
  );
}
module.exports = {
  calculate,
  createOrder,
  quoteCoupon,
  message,
  savedMessage,
  loadOrderItems,
  fail,
};
