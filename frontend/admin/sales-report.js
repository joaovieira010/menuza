import { api, el, money } from "/assets/shared.js";
import { field } from "/assets/admin/fields.js";

const date = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "America/Sao_Paulo",
});
const labels = { pix: "Pix", cartao: "Cartão", dinheiro: "Dinheiro" };

function table(title, headers, rows) {
  const box = el("section", null, "box");
  box.append(el("h2", title));
  if (!rows.length) {
    box.append(el("p", "Nenhum dado no período.", "muted"));
    return box;
  }
  const content = el("table", null, "sales-table");
  const head = el("thead");
  const header = el("tr");
  for (const value of headers) {
    const cell = el("th", value);
    cell.scope = "col";
    header.append(cell);
  }
  head.append(header);
  const body = el("tbody");
  for (const values of rows) {
    const row = el("tr");
    for (const value of values) row.append(el("td", value));
    body.append(row);
  }
  content.append(head, body);
  box.append(content);
  return box;
}

export async function renderSalesReport(view, { action }) {
  const form = el("form", null, "filters");
  const today = date.format(new Date());
  const first = new Date(today + "T12:00:00Z");
  first.setUTCDate(first.getUTCDate() - 29);
  field(form, "inicio", "De", "date", date.format(first));
  field(form, "fim", "Até", "date", today);
  const submit = el("button", "Filtrar vendas", "primary");
  submit.type = "submit";
  form.append(submit);
  const results = el("div");
  view.append(
    form,
    el(
      "p",
      "Valores dos pedidos no período, sem cancelamentos. Recebimentos dependem da confirmação do pagamento.",
      "help",
    ),
    results,
  );
  async function load() {
    const data = await api(
      "admin/relatorios?" + new URLSearchParams(new FormData(form)),
    );
    const stats = el("div", null, "stat-grid");
    for (const [name, value] of [
      ["Pedidos", data.pedidos],
      ["Valor dos pedidos", money(data.total)],
      ["Ticket médio", money(data.ticket_medio)],
    ]) {
      const card = el("div", null, "stat");
      card.append(el("span", name), el("strong", value));
      stats.append(card);
    }
    results.replaceChildren(
      stats,
      table(
        "Vendas por dia",
        ["Data", "Pedidos", "Valor"],
        data.dias.map((row) => [
          row.dia.split("-").reverse().join("/"),
          row.pedidos,
          money(row.total),
        ]),
      ),
      table(
        "Meios de pagamento",
        ["Meio", "Pedidos", "Valor"],
        data.meios.map((row) => [
          labels[row.forma_pagamento],
          row.pedidos,
          money(row.total),
        ]),
      ),
      table(
        "Produtos mais vendidos",
        ["Produto", "Unidades"],
        data.produtos.map((row) => [row.nome, row.quantidade]),
      ),
    );
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    action(load);
  });
  await load();
}
