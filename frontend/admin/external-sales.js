import {
  api,
  button,
  decimalToCents,
  el,
  money,
  send,
} from "/assets/shared.js";
import { field, pick, textarea } from "/assets/admin/fields.js";
import {
  paymentLabels,
  recentSalesPeriod,
  salesDate,
} from "/assets/admin/sales-report.js";

const endpoint = "admin/vendas-externas";

export async function renderExternalSales(view, { action, notify }) {
  const entry = el("form", null, "box settings-form");
  entry.append(el("h2", "Registrar venda externa"));
  const today = salesDate.format(new Date());
  const date = field(entry, "dia", "Data da venda", "date", today);
  date.max = today;
  date.min = "2000-01-01";
  const amount = field(entry, "total", "Valor recebido (R$)");
  amount.inputMode = "decimal";
  pick(
    entry,
    "forma_pagamento",
    "Forma de pagamento",
    Object.entries(paymentLabels),
  );
  textarea(entry, "descricao", "Cliente, itens ou observações (opcional)");
  const submit = el("button", "Registrar venda", "primary");
  submit.type = "submit";
  entry.append(submit);

  const list = el("section", null, "box");
  const filter = el("form", null, "filters");
  const period = recentSalesPeriod();
  const start = field(filter, "inicio", "De", "date", period.inicio);
  const end = field(filter, "fim", "Até", "date", period.fim);
  const search = el("button", "Filtrar registros", "primary");
  search.type = "submit";
  filter.append(search);
  const results = el("div", null, "records");
  list.append(el("h2", "Vendas registradas"), filter, results);
  view.append(entry, list);

  async function load() {
    const { vendas, mais } = await api(
      endpoint + "?" + new URLSearchParams(new FormData(filter)),
    );
    results.replaceChildren();
    if (!vendas.length)
      results.append(el("p", "Nenhuma venda externa no período.", "muted"));
    if (mais)
      results.append(
        el(
          "p",
          "Mostrando as 200 vendas mais recentes. Use as datas para consultar outros registros.",
          "help",
        ),
      );
    for (const record of vendas) {
      const row = el("article", null, "order-card");
      row.append(
        el(
          "h3",
          `${money(record.total)} · ${paymentLabels[record.forma_pagamento]}`,
        ),
      );
      row.append(el("p", record.dia.split("-").reverse().join("/")));
      if (record.descricao) row.append(el("p", record.descricao));
      if (record.cancelado_em) row.append(el("p", "Cancelada", "muted"));
      else
        row.append(
          button("Cancelar registro", () => {
            if (
              !window.confirm(
                "Cancelar este registro e retirar o valor dos relatórios?",
              )
            )
              return;
            action(async () => {
              await api(`${endpoint}/${record.id}/cancelar`, send("PATCH", {}));
              await load();
              notify("Registro cancelado.");
            });
          }),
        );
      results.append(row);
    }
  }

  let idempotencia = crypto.randomUUID();
  entry.addEventListener("input", () => {
    idempotencia = crypto.randomUUID();
  });
  entry.addEventListener("submit", (event) => {
    event.preventDefault();
    action(async () => {
      submit.disabled = true;
      try {
        const data = Object.fromEntries(new FormData(entry));
        await api(
          endpoint,
          send("POST", {
            ...data,
            total: decimalToCents(data.total),
            idempotencia,
          }),
        );
        entry.reset();
        idempotencia = crypto.randomUUID();
        if (data.dia < start.value || data.dia > end.value)
          start.value = end.value = data.dia;
        notify("Venda externa registrada.");
        await load();
      } finally {
        submit.disabled = false;
      }
    });
  });
  filter.addEventListener("submit", (event) => {
    event.preventDefault();
    action(load);
  });
  await load();
}
