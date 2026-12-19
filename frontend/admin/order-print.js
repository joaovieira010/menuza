import { el, money, statuses } from "/assets/shared.js";

const dialog = document.querySelector("#order-print-dialog");
const paper = document.querySelector("#order-print-paper");
const preview = document.querySelector("#order-print-preview");
const output = document.querySelector("#order-print-output");
const preference = "menuza:order-paper-width";
const paymentLabels = { pix: "Pix", cartao: "Cartão", dinheiro: "Dinheiro" };
const dateFormat = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Sao_Paulo",
});

try {
  if (localStorage.getItem(preference) === "58") paper.value = "58";
} catch {
  // A impressão também funciona em navegadores que bloqueiam o armazenamento.
}

paper.addEventListener("change", () => {
  preview.dataset.paper = output.dataset.paper = paper.value;
  try {
    localStorage.setItem(preference, paper.value);
  } catch {
    // A largura continua selecionada para esta página.
  }
});
document
  .querySelector("#order-print-close")
  .addEventListener("click", () => dialog.close());
document
  .querySelector("#order-print-confirm")
  .addEventListener("click", () => window.print());
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  preview.replaceChildren();
  output.replaceChildren();
});

function amountRow(label, cents, emphasis = false) {
  const line = el("p", null, emphasis ? "comanda-total" : "comanda-amount");
  line.append(el("span", label), el("span", money(cents)));
  return line;
}

function receipt(order, shop) {
  const root = el("article", null, "comanda");
  const heading = el("header", null, "comanda-header");
  const delivery = order.modalidade === "entrega";
  heading.append(
    el("p", shop, "comanda-shop"),
    el("h3", "Pedido #" + String(order.numero).padStart(6, "0")),
    el(
      "p",
      `${delivery ? "ENTREGA" : "RETIRADA"} · ${statuses[order.status]}`,
      "comanda-status",
    ),
    el("p", dateFormat.format(new Date(order.criado_em))),
  );

  const items = el("ul", null, "comanda-items");
  for (const item of order.itens) {
    const line = el("li");
    const value =
      (item.preco +
        item.adicionais.reduce((sum, extra) => sum + extra.preco, 0)) *
      item.quantidade;
    line.append(amountRow(`${item.quantidade} × ${item.nome}`, value));
    for (const extra of item.adicionais)
      line.append(el("p", `+ ${extra.nome}`));
    if (item.observacao)
      line.append(el("p", `Obs. do item: ${item.observacao}`, "comanda-note"));
    items.append(line);
  }

  const details = el("div", null, "comanda-details");
  if (order.observacoes)
    details.append(
      el("p", `Obs. do pedido: ${order.observacoes}`, "comanda-note"),
    );
  details.append(
    el("p", `Cliente: ${order.cliente_nome}`),
    el("p", order.cliente_telefone),
  );
  if (delivery) {
    const address = [
      order.rua,
      order.numero_endereco,
      order.bairro,
      order.complemento,
    ]
      .filter(Boolean)
      .join(", ");
    details.append(el("p", address));
    if (order.referencia)
      details.append(el("p", `Referência: ${order.referencia}`));
  }

  const totals = el("div", null, "comanda-payment");
  totals.append(amountRow("Subtotal", order.subtotal));
  if (delivery) totals.append(amountRow("Taxa de entrega", order.taxa_entrega));
  if (order.cupom_codigo)
    totals.append(amountRow(`Cupom ${order.cupom_codigo}`, -order.desconto));
  totals.append(
    amountRow("Total", order.total, true),
    el("p", `Pagamento: ${paymentLabels[order.forma_pagamento]}`),
  );
  if (order.troco_para != null)
    totals.append(el("p", `Troco para: ${money(order.troco_para)}`));
  root.append(heading, items, details, totals);
  return root;
}

export function previewOrder(order, shop) {
  const printable = receipt(order, shop);
  preview.dataset.paper = output.dataset.paper = paper.value;
  preview.replaceChildren(printable);
  output.replaceChildren(printable.cloneNode(true));
  dialog.showModal();
}
