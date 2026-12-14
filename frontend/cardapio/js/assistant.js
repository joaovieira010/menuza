import { api, el, send } from "/assets/shared.js";

export function enableMenuAssistant(slug) {
  const launch = document.querySelector("#assistant-open");
  const dialog = document.querySelector("#assistant-dialog");
  const messages = document.querySelector("#assistant-messages");
  const form = document.querySelector("#assistant-form");
  const input = document.querySelector("#assistant-message");
  const submit = form.querySelector('button[type="submit"]');
  launch.hidden = false;
  launch.addEventListener("click", () => {
    dialog.showModal();
    input.focus();
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const mensagem = input.value.trim();
    if (submit.disabled || !mensagem) return;
    messages.append(el("p", mensagem, "assistant-customer"));
    const reply = el("p", "Consultando o cardápio…", "assistant-reply");
    messages.append(reply);
    messages.scrollTop = messages.scrollHeight;
    input.value = "";
    submit.disabled = true;
    try {
      const result = await api(
        `${encodeURIComponent(slug)}/cardapio/assistente`,
        send("POST", { mensagem }),
      );
      reply.textContent = result.resposta;
      if (result.whatsapp_url) {
        const contact = el("a", "Falar com a loja no WhatsApp");
        contact.href = result.whatsapp_url;
        contact.target = "_blank";
        contact.rel = "noopener noreferrer";
        reply.append(contact);
      }
    } catch (error) {
      reply.textContent = error.message;
    } finally {
      submit.disabled = false;
      messages.scrollTop = messages.scrollHeight;
      if (dialog.open) input.focus();
    }
  });
}
