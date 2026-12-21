import { api, button, el, input, label, send } from "/assets/shared.js";

export function renderExpenseLink(
  view,
  { endpoint = "superadmin/assistente-gastos/chat-acesso", onIssued } = {},
) {
  const panel = el("section", null, "box expense-chat");
  panel.append(
    el("h2", "Link individual"),
    el(
      "p",
      "O link usa uma senha própria. Gerar outro link encerra as sessões antigas e mantém a conversa.",
      "help",
    ),
  );
  const form = el("form", null, "expense-chat-form");
  const password = input("senha", "password");
  password.autocomplete = "new-password";
  password.required = true;
  password.minLength = 12;
  password.maxLength = 72;
  const submit = el("button", "Gerar link", "primary");
  submit.type = "submit";
  const result = el("div");
  const feedback = el("p");
  feedback.setAttribute("role", "status");
  form.append(
    label("Senha do chat (mínimo de 12 caracteres)", password),
    submit,
  );
  panel.append(form, result, feedback);
  view.append(panel);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    feedback.textContent = "";
    try {
      const { url } = await api(
        endpoint,
        send("POST", { senha: password.value }),
      );
      form.reset();
      const link = input("link", "url", url);
      link.readOnly = true;
      result.replaceChildren(
        label("Link privado do Poupi", link),
        button("Copiar link", async () => {
          try {
            await navigator.clipboard.writeText(link.value);
            feedback.textContent = "Link copiado.";
          } catch {
            link.select();
            feedback.textContent = "Selecione e copie o link.";
          }
        }),
      );
      onIssued?.();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}
