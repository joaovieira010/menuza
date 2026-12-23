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

function extraGroups(extras) {
  const grouped = new Map();
  for (const extra of extras) {
    const group = extra.grupo_nome?.trim() || "Adicionais";
    if (!grouped.has(group)) grouped.set(group, []);
    const prefix = redundantPrefixes[group.toLowerCase()];
    const name =
      prefix instanceof RegExp ? extra.nome.replace(prefix, "") : extra.nome;
    grouped.get(group).push(name.trim() || extra.nome);
  }
  return Array.from(grouped, ([name, names]) => ({
    name,
    options: list.format(names),
  }));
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
    items: order.itens.map((item) => {
      const groups = extraGroups(item.extras);
      return {
        name: `${item.quantidade}× ${item.nome}`,
        amount: item.unit * item.quantidade,
        groups,
        extras: groups.map(({ name, options }) => `${name}: ${options}`),
        note: item.observacao || "",
      };
    }),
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

function ticketRows(ticket, whatsapp = false) {
  const plain = (texto) => ({ texto, negrito: false });
  const heading = (icon, text) => ({
    texto: whatsapp ? (icon ? icon + " " : "") + `*${text}*` : text,
    negrito: true,
  });
  const sections = [
    [heading("🔔", `${whatsapp ? "Novo pedido" : "Pedido"} #${ticket.number}`)],
    ...ticket.items.map(({ name, amount, groups, note }) => [
      heading("", `${name} — ${brl(amount)}`),
      ...(whatsapp
        ? groups.map(({ name, options }) => plain(`• *${name}:* ${options}`))
        : groups.flatMap(({ name, options }) => [
            heading("", name.toLocaleUpperCase("pt-BR")),
            plain("  " + options),
          ])),
      ...(note ? [plain(`Obs. do item: ${note}`)] : []),
    ]),
    [
      heading("💰", `Total: ${brl(ticket.total)} · ${ticket.payment}`),
      ...ticket.adjustments.map(plain),
      ...(ticket.change ? [plain(ticket.change)] : []),
    ],
    [
      heading("📍", ticket.fulfillment),
      ...ticket.fulfillmentDetails.map(plain),
    ],
    [
      plain((whatsapp ? "👤 " : "Cliente: ") + ticket.customer),
      ...(ticket.note
        ? [plain((whatsapp ? "📝 Observação: " : "Observação: ") + ticket.note)]
        : []),
    ],
  ];
  return sections.flatMap((rows, index) =>
    index ? [plain(""), ...rows] : rows,
  );
}

function ticketText(ticket, whatsapp = false) {
  return ticketRows(ticket, whatsapp)
    .map(({ texto }) => texto)
    .join("\n");
}

module.exports = { brl, orderTicket, savedTicket, ticketRows, ticketText };
