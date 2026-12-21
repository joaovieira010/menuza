const categories = [
  [
    "Transporte",
    /\b(uber|99|taxi|onibus|metro|gasolina|combustivel|estacionamento|pedagio)\b/,
  ],
  [
    "Mercado",
    /\b(mercado|supermercado|acougue|hortifruti|feira|compras do mes)\b/,
  ],
  [
    "Alimentação",
    /\b(almoco|lanche|jantar|ifood|restaurante|delivery|cafe|pizza|padaria)\b/,
  ],
  ["Moradia", /\b(aluguel|condominio|luz|agua|internet|energia)\b/],
  ["Saúde", /\b(farmacia|medico|remedio|consulta|exame|dentista)\b/],
  ["Educação", /\b(curso|escola|faculdade|livro|aula)\b/],
  ["Lazer", /\b(cinema|netflix|spotify|jogo|show|passeio)\b/],
  ["Compras", /\b(roupa|tenis|sapato|camisa|presente|shopping)\b/],
];
const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
function expenseCategory(description) {
  const normalized = fold(description);
  return (
    categories.find(([, pattern]) => pattern.test(normalized))?.[0] || "Outros"
  );
}
const amountPattern =
  /(?<![\p{L}\p{N}.,-])(?:r\$\s*)?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2}|\.\d{1,2})?(?:\s+rea(?:is|l)\b)?(?![\p{L}\p{N}]|[.,]\d)/giu;

function parseExpenseIntent(text) {
  const normalized = fold(text)
    .trim()
    .replace(/[?!]+$/, "");
  if (/^(ultimos gastos|ultimos|extrato|historico)$/.test(normalized))
    return { type: "recent" };
  const undo = normalized.match(/^(?:desfazer|cancelar)\s+#?([1-9]\d{0,17})$/);
  if (undo) return { type: "undo", id: undo[1] };
  const report = normalized.match(
    /^(?:(?:resumo|relatorio)(?: (?:de|do|da|dos))?\s*)?(hoje|mes|semana|7 dias|este mes|esta semana)$/,
  );
  if (report || /^(resumo|relatorio)$/.test(normalized)) {
    const period = report?.[1];
    return {
      type: "summary",
      period:
        period === "hoje"
          ? "today"
          : /semana|dias/.test(period || "")
            ? "week"
            : "month",
    };
  }
  if (
    /\d\s*[/:-]\s*\d|[€£]|(?<!r)\$|\b(?:usd|dolar(?:es)?|euro(?:s)?|amanha|estorno|recebi|salario)\b|(?:^|\s)-\s*(?:r\$\s*)?\d/.test(
      normalized,
    )
  )
    return { type: "help" };
  const amounts = [...text.matchAll(amountPattern)];
  const explicit = amounts.filter(([part]) =>
    /r\$|\brea(?:is|l)\b/i.test(fold(part)),
  );
  const candidates =
    explicit.length === 1 &&
    amounts.every((part) => part === explicit[0] || part[0] === "99")
      ? explicit
      : amounts;
  if (candidates.length !== 1) return { type: "help" };
  const [{ 0: raw, index }] = candidates;
  let number = raw.replace(/r\$|reais|real|\s/gi, "");
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(number))
    number = number.replaceAll(".", "");
  const [whole, cents = ""] = number.split(/[,.]/);
  const value = Number(whole) * 100 + Number(cents.padEnd(2, "0"));
  const description = (
    text.slice(0, index) +
    " " +
    text.slice(index + raw.length)
  )
    .replace(/\b(?:ontem|hoje)\b/gi, " ")
    .trim()
    .replace(
      /^(?:(?:gastei|paguei|comprei|gasto|despesa|foi|de|em|no|na|com)\b[\s:–-]*)+/i,
      "",
    )
    .replace(/\s+\b(?:em|no|na|de|com)$/i, "")
    .replace(/^[\s:,.–-]+|[\s:,.–-]+$/g, "")
    .replace(/\s+/g, " ");
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 100000000 ||
    !/\p{L}/u.test(description) ||
    description.length > 160
  )
    return { type: "help" };
  return {
    type: "expense",
    value,
    description,
    yesterday: /\bontem\b/.test(normalized),
    category: expenseCategory(description),
  };
}

module.exports = { expenseCategory, parseExpenseIntent };
