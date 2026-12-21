import { api, button, el, input, send } from "/assets/shared.js";

const messageTime = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const emojis = [
  ["😊", "Sorriso"],
  ["👍", "Positivo"],
  ["💜", "Coração roxo"],
  ["💸", "Dinheiro"],
  ["🧾", "Recibo"],
  ["🚗", "Carro"],
  ["🍔", "Hambúrguer"],
  ["🛒", "Carrinho"],
];

export async function renderExpenseChat(view, endpoint, { exit } = {}) {
  const panel = el("section", null, "expense-chat conta-chat");
  const header = el("header", null, "conta-chat-header");
  const brand = el("div", null, "conta-chat-brand");
  const mark = el("img", null, "conta-mark");
  mark.src = "/assets/porquinho/poupi.webp";
  mark.alt = "";
  const heading = el("div");
  const title = el("h2", "Poupi");
  title.id = "conta-chat-title";
  heading.append(title, el("p", "Assistente de gastos"));
  brand.append(mark, heading);
  header.append(
    brand,
    exit || el("span", "Chat privado", "conta-chat-private"),
  );
  panel.setAttribute("aria-labelledby", title.id);
  const scroll = el("div", null, "conta-chat-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("aria-label", "Histórico da conversa");
  const transcript = el("div", null, "conta-chat-thread");
  transcript.setAttribute("role", "log");
  transcript.setAttribute("aria-label", "Conversa com o Poupi");
  const welcome = el("div", null, "conta-chat-welcome");
  welcome.append(
    el("h3", "👋 Oi, eu sou o Poupi!"),
    el("p", "Digite um gasto, como “10 reais Uber”, ou consulte seu resumo."),
  );
  const footer = el("div", null, "conta-chat-footer");
  const form = el("form", null, "conta-chat-form");
  const message = input("mensagem");
  message.required = true;
  message.maxLength = 500;
  message.autocomplete = "off";
  message.placeholder = "Digite uma mensagem";
  message.setAttribute("aria-label", "Sua mensagem");
  const submit = el("button", "Enviar", "conta-chat-send");
  submit.type = "submit";
  const feedback = el("p", null, "conta-chat-error");
  feedback.setAttribute("role", "alert");
  const status = el("p", null, "conta-chat-status");
  status.setAttribute("role", "status");
  const picker = el("div", null, "conta-emoji-picker");
  picker.id = "conta-emoji-picker";
  picker.hidden = true;
  function showEmojis(open) {
    picker.hidden = !open;
    emojiToggle.setAttribute("aria-expanded", String(open));
  }
  const emojiToggle = button(
    "☺",
    () => showEmojis(picker.hidden),
    "conta-emoji-toggle",
  );
  emojiToggle.setAttribute("aria-label", "Adicionar emoji");
  emojiToggle.setAttribute("aria-controls", picker.id);
  emojiToggle.setAttribute("aria-expanded", "false");
  emojis.forEach(([symbol, name]) => {
    const option = button(
      symbol,
      () => {
        const start = message.selectionStart;
        const end = message.selectionEnd;
        if (
          message.value.length - (end - start) + symbol.length <=
          message.maxLength
        )
          message.setRangeText(symbol, start, end, "end");
        showEmojis(false);
        message.focus();
      },
      "conta-emoji-option",
    );
    option.setAttribute("aria-label", name);
    picker.append(option);
  });
  footer.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !picker.hidden) {
      event.stopPropagation();
      showEmojis(false);
      emojiToggle.focus();
    }
  });
  const shortcuts = el("div", null, "conta-chat-shortcuts");
  const shortcutButtons = ["Resumo do mês", "Últimos gastos"].map((text) =>
    button(
      text,
      () => {
        message.value = text;
        form.requestSubmit();
      },
      "conta-chat-chip",
    ),
  );
  shortcuts.append(...shortcutButtons);
  form.append(emojiToggle, message, submit);
  footer.append(shortcuts, status, picker, form, feedback);
  let oldest;
  const earlier = button(
    "Ver mensagens anteriores",
    async () => {
      earlier.disabled = true;
      feedback.textContent = "";
      try {
        const previousHeight = scroll.scrollHeight;
        const previousTop = scroll.scrollTop;
        const { mensagens, mais } = await api(
          endpoint + "?" + new URLSearchParams({ antes: oldest }),
        );
        transcript.prepend(...mensagens.flatMap(bubbles));
        oldest = mensagens[0]?.id || oldest;
        earlier.hidden = !mais;
        scroll.scrollTop = previousTop + scroll.scrollHeight - previousHeight;
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        earlier.disabled = false;
      }
    },
    "conta-chat-earlier",
  );
  scroll.append(earlier, welcome, transcript);
  panel.append(header, scroll, footer);

  function bubbles({ mensagem, resposta, criado_em, icone }) {
    const date = new Date(criado_em);
    const userText =
      icone && !mensagem.startsWith(icone) ? `${icone} ${mensagem}` : mensagem;
    return [
      [userText, "Você", true],
      [resposta, "Poupi", false],
    ].map(([text, author, own]) => {
      const bubble = el(
        "div",
        null,
        own ? "conta-bubble conta-bubble-own" : "conta-bubble",
      );
      const time = el("time", messageTime.format(date));
      time.dateTime = date.toISOString();
      bubble.append(el("span", author, "conta-chat-sr"), el("p", text), time);
      return bubble;
    });
  }

  const { mensagens, mais } = await api(endpoint);
  oldest = mensagens[0]?.id;
  earlier.hidden = !mais;
  welcome.hidden = mensagens.length > 0;
  transcript.append(...mensagens.flatMap(bubbles));
  view.replaceChildren(panel);
  scroll.scrollTop = scroll.scrollHeight;
  let pending;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = message.value.trim();
    if (!text || submit.disabled) return;
    if (pending?.mensagem !== text)
      pending = { id: crypto.randomUUID(), mensagem: text };
    message.readOnly = true;
    submit.disabled = true;
    showEmojis(false);
    emojiToggle.disabled = true;
    shortcutButtons.forEach((shortcut) => (shortcut.disabled = true));
    status.textContent = "Poupi está respondendo…";
    feedback.textContent = "";
    try {
      const record = await api(endpoint, send("POST", pending));
      welcome.hidden = true;
      transcript.append(...bubbles(record));
      scroll.scrollTop = scroll.scrollHeight;
      message.value = "";
      pending = undefined;
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      message.readOnly = false;
      submit.disabled = false;
      emojiToggle.disabled = false;
      shortcutButtons.forEach((shortcut) => (shortcut.disabled = false));
      status.textContent = "";
      if (panel.isConnected) message.focus();
    }
  });
}
