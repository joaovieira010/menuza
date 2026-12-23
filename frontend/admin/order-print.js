import { el, money, statuses } from "/assets/shared.js";

const dialog = document.querySelector("#order-print-dialog");
const paper = document.querySelector("#order-print-paper");
const preview = document.querySelector("#order-print-preview");
const output = document.querySelector("#order-print-output");
const preference = "menuza:order-paper-width";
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
  const ticket = order.comanda;
  const root = el("article", null, "comanda");
  const heading = el("header", null, "comanda-header");
  heading.append(
    el("p", shop, "comanda-shop"),
    el("h3", "Pedido #" + ticket.number),
    el("p", statuses[order.status], "comanda-status"),
    el("p", dateFormat.format(new Date(order.criado_em))),
  );

  const items = el("ul", null, "comanda-items");
  for (const item of ticket.items) {
    const line = el("li");
    line.append(amountRow(item.name, item.amount));
    for (const { name, options } of item.groups || []) {
      const group = el("div", null, "comanda-extra");
      group.append(
        el("p", name, "comanda-extra-label"),
        el("p", options, "comanda-extra-options"),
      );
      line.append(group);
    }
    if (!item.groups)
      for (const detail of item.extras)
        line.append(el("p", detail, "comanda-extra"));
    if (item.note)
      line.append(el("p", `Obs. do item: ${item.note}`, "comanda-note"));
    items.append(line);
  }

  const totals = el("div", null, "comanda-payment");
  totals.append(
    amountRow(`Total · ${ticket.payment}`, ticket.total, true),
    ...ticket.adjustments.map((line) => el("p", line)),
  );
  if (ticket.change) totals.append(el("p", ticket.change));
  const delivery = el("div", null, "comanda-details");
  delivery.append(
    el("p", ticket.fulfillment, "comanda-status"),
    ...ticket.fulfillmentDetails.map((line) => el("p", line)),
  );
  const customer = el("div", null, "comanda-details");
  customer.append(el("p", `Cliente: ${ticket.customer}`));
  if (ticket.note)
    customer.append(el("p", `Observação: ${ticket.note}`, "comanda-note"));
  root.append(heading, items, totals, delivery, customer);
  return root;
}

export function previewOrder(order, shop) {
  const printable = receipt(order, shop);
  preview.dataset.paper = output.dataset.paper = paper.value;
  preview.replaceChildren(printable);
  output.replaceChildren(printable.cloneNode(true));
  dialog.showModal();
}
