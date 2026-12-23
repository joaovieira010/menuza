const currency = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
});
const brl = (cents) => currency.format(cents / 100);
const list = new Intl.ListFormat("pt-BR");
const payments = { dinheiro: "Dinheiro", pix: "Pix", cartao: "Cartão" };

const redundantPrefixes = {
  complementos: /^(?:comp\.?|complemento(?: de)?)\s+/i,
  caldas: /^calda(?: de)?\s+/i,
  adicionais: /^adicional(?: de)?\s+/i,
};

function extraLines(extras) {
  const grouped = new Map();
  for (const extra of extras) {
    const group = extra.grupo_nome?.trim() || "Adicionais";
    if (!grouped.has(group)) grouped.set(group, []);
    const prefix = redundantPrefixes[group.toLowerCase()];
    const name =
      prefix instanceof RegExp ? extra.nome.replace(prefix, "") : extra.nome;
    grouped.get(group).push(name.trim() || extra.nome);
  }
  return Array.from(
    grouped,
    ([group, names]) => `${group}: ${list.format(names)}`,
  );
}

function displayPhone(phone) {
  const mobile = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(phone);
  return mobile ? `(${mobile[1]}) ${mobile[2]}-${mobile[3]}` : phone;
}

function orderTicket(shop, data, order) {
  const address = data.endereco;
  const delivery = data.modalidade === "entrega";
  return {
    number: String(order.numero).padStart(6, "0"),
    items: order.itens.map((item) => ({
      name: `${item.quantidade}× ${item.nome}`,
      amount: item.unit * item.quantidade,
      extras: extraLines(item.extras),
      note: item.observacao || "",
    })),
    total: order.total,
    payment: payments[data.forma_pagamento],
    adjustments: order.cupom_codigo
      ? [
          `Subtotal: ${brl(order.subtotal)}`,
          `Cupom: ${order.cupom_codigo} · −${brl(order.desconto)}`,
        ]
      : [],
    change:
      data.troco_para == null
        ? ""
        : `Troco: ${brl(data.troco_para - order.total)} (para ${brl(data.troco_para)})`,
    fulfillment: !delivery
      ? "Retirada"
      : order.taxa_entrega > 0
        ? `Entrega · ${brl(order.taxa_entrega)}`
        : "Entrega grátis",
    fulfillmentDetails: !delivery
      ? [shop.nome]
      : [
          [
            [address.rua, address.numero].filter(Boolean).join(", "),
            address.bairro,
          ]
            .filter(Boolean)
            .join(" — "),
          [
            address.complemento,
            address.referencia && `Referência: ${address.referencia}`,
          ]
            .filter(Boolean)
            .join(" · "),
        ].filter(Boolean),
    customer: `${data.cliente.nome} · ${displayPhone(data.cliente.telefone)}`,
    note: data.observacoes || "",
  };
}

function savedTicket(shop, order) {
  return orderTicket(
    shop,
    {
      ...order,
      cliente: { nome: order.cliente_nome, telefone: order.cliente_telefone },
      endereco: { ...order, numero: order.numero_endereco },
    },
    {
      ...order,
      itens: order.itens.map((item) => ({
        ...item,
        extras: item.adicionais,
        unit:
          item.preco +
          item.adicionais.reduce((sum, extra) => sum + extra.preco, 0),
      })),
    },
  );
}

function ticketText(ticket, whatsapp = false) {
  const heading = (icon, text) => (whatsapp ? `${icon} *${text}*` : text);
  const itemText = ({ name, amount, extras, note }) =>
    [
      whatsapp ? `*${name} — ${brl(amount)}*` : `${name} — ${brl(amount)}`,
      ...extras.map((line) => (whatsapp ? "• " : "  ") + line),
      ...(note ? [`Obs. do item: ${note}`] : []),
    ].join("\n");
  return [
    heading("🔔", `${whatsapp ? "Novo pedido" : "Pedido"} #${ticket.number}`),
    ...ticket.items.map(itemText),
    [
      heading("💰", `Total: ${brl(ticket.total)} · ${ticket.payment}`),
      ...ticket.adjustments,
      ticket.change,
    ]
      .filter(Boolean)
      .join("\n"),
    [heading("📍", ticket.fulfillment), ...ticket.fulfillmentDetails].join(
      "\n",
    ),
    [
      (whatsapp ? "👤 " : "Cliente: ") + ticket.customer,
      ticket.note &&
        (whatsapp ? "📝 Observação: " : "Observação: ") + ticket.note,
    ]
      .filter(Boolean)
      .join("\n"),
  ].join("\n\n");
}

module.exports = { brl, orderTicket, savedTicket, ticketText };
