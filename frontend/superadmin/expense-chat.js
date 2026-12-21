import { api, button, el, input, label, send } from "/assets/shared.js";

export async function renderExpenseChat(view, endpoint) {
  const panel = el("section", null, "box expense-chat");
  const title = el("h2", "Chat privado do Porquinho");
  title.id = "expense-chat-title";
  panel.setAttribute("aria-labelledby", title.id);
  const transcript = el("div", null, "expense-chat-transcript");
  transcript.setAttribute("role", "log");
  transcript.setAttribute("aria-label", "Conversa com o Porquinho");
  transcript.tabIndex = 0;
  const prompt = el(
    "p",
    "Envie um gasto por vez, como “10 reais Uber”, ou peça “resumo do mês”.",
    "help",
  );
  const form = el("form", null, "expense-chat-form");
  const message = input("mensagem");
  message.required = true;
  message.maxLength = 500;
  message.autocomplete = "off";
  const submit = el("button", "Enviar", "primary");
  submit.type = "submit";
  const feedback = el("p", null, "error");
  feedback.setAttribute("role", "alert");
  form.append(label("Sua mensagem", message), submit);
  let oldest;
  const earlier = button("Ver mensagens anteriores", async () => {
    earlier.disabled = true;
    feedback.textContent = "";
    try {
      const previousHeight = transcript.scrollHeight;
      const previousTop = transcript.scrollTop;
      const { mensagens, mais } = await api(
        endpoint + "?" + new URLSearchParams({ antes: oldest }),
      );
      transcript.prepend(...mensagens.flatMap(bubbles));
      oldest = mensagens[0]?.id || oldest;
      earlier.hidden = !mais;
      transcript.scrollTop =
        previousTop + transcript.scrollHeight - previousHeight;
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      earlier.disabled = false;
    }
  });
  panel.append(title, prompt, earlier, transcript, form, feedback);

  function bubbles({ mensagem, resposta }) {
    return [
      el("p", "Você: " + mensagem, "expense-chat-user"),
      el("p", "Porquinho: " + resposta),
    ];
  }

  const { mensagens, mais } = await api(endpoint);
  oldest = mensagens[0]?.id;
  earlier.hidden = !mais;
  transcript.append(...mensagens.flatMap(bubbles));
  view.replaceChildren(panel);
  transcript.scrollTop = transcript.scrollHeight;
  let pending;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = message.value.trim();
    if (!text || submit.disabled) return;
    if (pending?.mensagem !== text)
      pending = { id: crypto.randomUUID(), mensagem: text };
    message.readOnly = true;
    submit.disabled = true;
    submit.textContent = "Enviando…";
    feedback.textContent = "";
    try {
      const record = await api(endpoint, send("POST", pending));
      transcript.append(...bubbles(record));
      transcript.scrollTop = transcript.scrollHeight;
      message.value = "";
      pending = undefined;
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      message.readOnly = false;
      submit.disabled = false;
      submit.textContent = "Enviar";
      if (panel.isConnected) message.focus();
    }
  });
}
