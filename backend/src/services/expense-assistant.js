const { todaySQL } = require("./billing");
const { parseExpenseIntent } = require("./expense-intent");

const visibleMoney = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
});
const money = (cents) => visibleMoney.format(Number(cents) / 100);
const help =
  "Envie um gasto por vez, por exemplo: 10 reais Uber ou mercado 82,90. Peça resumo do mês, resumo da semana, resumo de hoje ou últimos gastos.";

async function answerExpense(
  db,
  subscriberId,
  text,
  timestamp,
  { poupi = false } = {},
) {
  const intent = parseExpenseIntent(text);
  const emoji = poupi
    ? { expense: "✅ ", undo: "↩️ ", recent: "🧾 ", summary: "📊 " }[
        intent.type
      ] || ""
    : "";
  if (intent.type === "expense") {
    const {
      rows: [record],
    } = await db.query(
      `INSERT INTO gastos_pessoais(assinante_id,dia,valor,descricao,categoria)
       VALUES($1,($2::timestamptz AT TIME ZONE 'America/Sao_Paulo')::date - $3::int,$4,$5,$6) RETURNING id`,
      [
        subscriberId,
        timestamp,
        intent.yesterday ? 1 : 0,
        intent.value,
        intent.description,
        intent.category,
      ],
    );
    return `${emoji}Registrei #${record.id}: ${money(intent.value)} · ${intent.description} · ${intent.category}${intent.yesterday ? " · ontem" : ""}. Para corrigir, envie desfazer ${record.id}.`;
  }
  if (intent.type === "undo") {
    const { rowCount } = await db.query(
      "UPDATE gastos_pessoais SET cancelado_em=now() WHERE assinante_id=$1 AND id=$2 AND cancelado_em IS NULL",
      [subscriberId, intent.id],
    );
    return rowCount
      ? `${emoji}Gasto #${intent.id} retirado do seu resumo.`
      : (poupi ? "🔎 " : "") +
          "Esse gasto não está nos seus registros ativos. Envie últimos gastos para consultar.";
  }
  if (intent.type === "recent") {
    const { rows } = await db.query(
      "SELECT id,to_char(dia,'DD/MM') AS data,descricao,valor FROM gastos_pessoais WHERE assinante_id=$1 AND cancelado_em IS NULL ORDER BY dia DESC,id DESC LIMIT 5",
      [subscriberId],
    );
    return rows.length
      ? emoji +
          "Seus últimos gastos:\n" +
          rows
            .map(
              ({ id, data, descricao, valor }) =>
                `#${id} · ${data} · ${descricao} · ${money(valor)}`,
            )
            .join("\n")
      : emoji + "Você ainda não tem gastos registrados.";
  }
  if (intent.type === "summary") {
    const { rows } = await db.query(
      `SELECT categoria,sum(valor)::text AS total FROM gastos_pessoais
       WHERE assinante_id=$1 AND cancelado_em IS NULL AND dia BETWEEN
         CASE $2 WHEN 'today' THEN ${todaySQL} WHEN 'week' THEN ${todaySQL}-6
           ELSE date_trunc('month',${todaySQL}::timestamp)::date END AND ${todaySQL}
       GROUP BY categoria ORDER BY sum(valor) DESC,categoria`,
      [subscriberId, intent.period],
    );
    if (!rows.length) return emoji + "Você ainda não tem gastos nesse período.";
    const label = { today: "Hoje", week: "Últimos 7 dias", month: "Este mês" }[
      intent.period
    ];
    const total = rows.reduce((sum, row) => sum + Number(row.total), 0);
    return (
      `${emoji}${label} · ${money(total)}\n` +
      rows.map((row) => `${row.categoria}: ${money(row.total)}`).join("\n")
    );
  }
  return poupi
    ? "👋 Oi, eu sou o Poupi! Me envie um gasto por vez, como «10 reais Uber», ou peça o resumo do mês. 💜"
    : help;
}

module.exports = { answerExpense, help };
