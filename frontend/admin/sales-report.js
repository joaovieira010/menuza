import { api, el, money } from "/assets/shared.js";
import { field } from "/assets/admin/fields.js";

export const salesDate = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "America/Sao_Paulo",
});
export const paymentLabels = {
  pix: "Pix",
  cartao: "Cartão",
  dinheiro: "Dinheiro",
  outro: "Outro",
};
const originLabels = { cardapio: "Cardápio online", externa: "Venda externa" };

export function recentSalesPeriod() {
  const fim = salesDate.format(new Date());
  const first = new Date(fim + "T12:00:00Z");
  first.setUTCDate(first.getUTCDate() - 29);
  return { inicio: salesDate.format(first), fim };
}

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
  const { inicio, fim } = recentSalesPeriod();
  field(form, "inicio", "De", "date", inicio);
  field(form, "fim", "Até", "date", fim);
  const submit = el("button", "Filtrar vendas", "primary");
  submit.type = "submit";
  form.append(submit);
  const results = el("div");
  view.append(
    form,
    el(
      "p",
      "Inclui pedidos do cardápio e vendas externas no período. Cancelamentos ficam fora do total.",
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
      ["Vendas", data.pedidos],
      ["Valor das vendas", money(data.total)],
      ["Ticket médio", money(data.ticket_medio)],
    ]) {
      const card = el("div", null, "stat");
      card.append(el("span", name), el("strong", value));
      stats.append(card);
    }
    results.replaceChildren(
      stats,
      table(
        "Origem das vendas",
        ["Origem", "Vendas", "Valor"],
        data.origens.map((row) => [
          originLabels[row.origem],
          row.pedidos,
          money(row.total),
        ]),
      ),
      table(
        "Vendas por dia",
        ["Data", "Vendas", "Valor"],
        data.dias.map((row) => [
          row.dia.split("-").reverse().join("/"),
          row.pedidos,
          money(row.total),
        ]),
      ),
      table(
        "Meios de pagamento",
        ["Meio", "Vendas", "Valor"],
        data.meios.map((row) => [
          paymentLabels[row.forma_pagamento],
          row.pedidos,
          money(row.total),
        ]),
      ),
      table(
        "Produtos mais vendidos pelo cardápio",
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
