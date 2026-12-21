import { api, el, input, label, send } from "/assets/shared.js";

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
  panel.append(title, prompt, transcript, form, feedback);

  function append({ mensagem, resposta }) {
    transcript.append(
      el("p", "Você: " + mensagem, "expense-chat-user"),
      el("p", "Porquinho: " + resposta),
    );
  }

  const { mensagens } = await api(endpoint);
  mensagens.forEach(append);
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
      append(await api(endpoint, send("POST", pending)));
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
