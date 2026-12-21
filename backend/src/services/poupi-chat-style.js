const { expenseCategory, parseExpenseIntent } = require("./expense-intent");

const categoryIcons = new Map([
  ["Mercado", "🛒"],
  ["Transporte", "🚗"],
  ["Alimentação", "🍽️"],
  ["Moradia", "🏠"],
  ["Saúde", "💊"],
  ["Educação", "📚"],
  ["Lazer", "🎬"],
  ["Compras", "🛍️"],
  ["Outros", "💸"],
]);
const commandIcons = { undo: "↩️", recent: "🧾", summary: "📊" };
const emojiSequence =
  /[0-9#*]\uFE0F?\u20E3|(?:\p{Extended_Pictographic}|\p{Regional_Indicator})[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*/gu;
const leadingEmoji = new RegExp(`^(?:${emojiSequence.source})\\s*`, "u");

function commandText(message) {
  return message.replace(emojiSequence, " ").replace(/\s+/g, " ").trim();
}

function styleChatMessage(record) {
  const text = commandText(record.mensagem);
  const intent = parseExpenseIntent(text);
  const category = intent.category || expenseCategory(text);
  const icon =
    intent.type === "help" && category === "Outros"
      ? "💬"
      : commandIcons[intent.type] || categoryIcons.get(category);
  const answerIcon = record.resposta.startsWith("🔎")
    ? "🔎"
    : icon === "💬"
      ? "👋"
      : icon;
  const [headline, ...details] = record.resposta.split("\n");
  return {
    ...record,
    icone: icon,
    resposta: [
      `${answerIcon} ${headline.replace(leadingEmoji, "")}`,
      ...details.map((line) => {
        const plain = line.replace(leadingEmoji, "");
        const summaryCategory = /^([^:]+):/.exec(plain)?.[1];
        const recentDescription = /^#\d+ · \d{2}\/\d{2} · (.+) · R\$/u.exec(
          plain,
        )?.[1];
        const detailIcon =
          categoryIcons.get(summaryCategory) ||
          (recentDescription &&
            categoryIcons.get(expenseCategory(recentDescription)));
        return detailIcon ? `${detailIcon} ${plain}` : line;
      }),
    ].join("\n"),
  };
}

module.exports = { commandText, styleChatMessage };
