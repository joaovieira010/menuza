import {
  api,
  button,
  decimalToCents,
  el,
  money,
  send,
} from "/assets/shared.js";
import { check, field } from "/assets/admin/fields.js";
import { renderExpenseChat } from "/assets/superadmin/expense-chat.js?v=poupi-categorias";
import { renderExpenseLink } from "/assets/superadmin/expense-link.js?v=poupi";

const endpoint = "superadmin/assistente-gastos";
let searchTerm = "";

export async function renderExpenses(view, { action, editor, notify }) {
  const chat = el("div");
  const search = el("form", null, "filters");
  const term = field(
    search,
    "busca",
    "Nome ou telefone",
    "search",
    searchTerm,
    false,
  );
  term.maxLength = 120;
  const submit = el("button", "Buscar");
  submit.type = "submit";
  search.append(submit);
  const list = el("div");
  const channel = el("p", null, "help");
  view.append(
    chat,
    channel,
    search,
    button("Cadastrar assinante", () => edit(), "primary"),
    list,
  );

  function edit(subscriber) {
    editor(
      subscriber ? "Gerenciar acesso" : "Cadastrar assinante",
      (form) => {
        field(form, "nome", "Nome", "text", subscriber?.nome || "").maxLength =
          120;
        if (!subscriber)
          field(
            form,
            "telefone",
            "Telefone do assinante com DDD",
            "tel",
          ).maxLength = 25;
        const value = field(
          form,
          "valor_acesso",
          "Valor combinado (R$)",
          "text",
          subscriber ? (subscriber.valor_acesso / 100).toFixed(2) : "0,00",
        );
        value.inputMode = "decimal";
        const due = field(
          form,
          "valido_ate",
          "Acesso válido até",
          "date",
          subscriber?.valido_ate || "",
        );
        due.min = "2000-01-01";
        if (subscriber)
          check(form, "ativo", "Acesso liberado", subscriber.ativo);
      },
      async (form) => {
        const data = Object.fromEntries(new FormData(form));
        data.valor_acesso = decimalToCents(data.valor_acesso);
        if (subscriber) data.ativo = form.elements.ativo.checked;
        searchTerm = "";
        await api(
          endpoint + (subscriber ? "/" + subscriber.id : ""),
          send(subscriber ? "PATCH" : "POST", data),
        );
      },
    );
  }

  async function load() {
    const { assinantes, mais, whatsapp, chat_privado, gerenciar_poupi } =
      await api(endpoint + "?" + new URLSearchParams({ busca: searchTerm }));
    channel.textContent = {
      ativo:
        "WhatsApp habilitado. Compartilhe um convite após combinar a venda com o assinante.",
      piloto: "Número de teste da Meta ativo para um único assinante.",
      pendente:
        "WhatsApp ainda pendente de configuração. Você já pode preparar os cadastros.",
      em_uso:
        "O número configurado já pertence a uma loja. Use um número próprio para o assistente.",
    }[whatsapp];
    list.replaceChildren();
    if (!assinantes.length)
      list.append(el("p", "Nenhum assinante encontrado.", "muted"));
    if (mais)
      list.append(
        el(
          "p",
          "Mostrando os 100 cadastros mais recentes. Use a busca para localizar outros assinantes.",
          "help",
        ),
      );
    for (const subscriber of assinantes) {
      const card = el("article", null, "box");
      const invite = el("div");
      const state = !subscriber.ativo
        ? "Suspenso"
        : subscriber.expirado
          ? "Vencido"
          : subscriber.vinculado_em
            ? "WhatsApp vinculado"
            : "Aguardando ativação";
      card.append(
        el("h2", subscriber.nome),
        el("p", `+${subscriber.telefone} · ${state}`),
        el(
          "p",
          `${money(subscriber.valor_acesso)} · Acesso até ${subscriber.valido_ate.split("-").reverse().join("/")}`,
        ),
      );
      const actions = el("div", null, "record-actions");
      actions.append(button("Gerenciar acesso", () => edit(subscriber)));
      if (gerenciar_poupi) {
        const web = el("div", null, "poupi-access");
        const linkStatus = el(
          "p",
          subscriber.link_poupi ? "Poupi · Link gerado" : "Poupi · Sem link",
          "help",
        );
        const url = `${endpoint}/chat-acesso/${subscriber.id}`;
        const revoke = button("Revogar link do Poupi", () =>
          action(async () => {
            await api(url, { method: "DELETE" });
            await load();
            notify("Link revogado. O histórico do cliente foi preservado.");
          }),
        );
        revoke.hidden = !subscriber.link_poupi;
        if (subscriber.ativo && !subscriber.expirado) {
          const issue = button(
            subscriber.link_poupi ? "Renovar link do Poupi" : "Liberar Poupi",
            () => {
              if (web.childElementCount) {
                web.replaceChildren();
                issue.setAttribute("aria-expanded", "false");
                return;
              }
              renderExpenseLink(web, {
                endpoint: url,
                onIssued() {
                  linkStatus.textContent = "Poupi · Link gerado";
                  issue.textContent = "Renovar link do Poupi";
                  revoke.hidden = false;
                },
              });
              issue.setAttribute("aria-expanded", "true");
            },
          );
          issue.setAttribute("aria-expanded", "false");
          actions.append(issue);
        }
        actions.append(revoke);
        card.append(linkStatus, actions, web);
      }
      if (
        (whatsapp === "ativo" || whatsapp === "piloto") &&
        subscriber.pode_convidar &&
        subscriber.ativo &&
        !subscriber.expirado &&
        !subscriber.vinculado_em
      ) {
        actions.append(
          button("Gerar link de ativação", () =>
            action(async () => {
              const { url } = await api(
                `${endpoint}/${subscriber.id}/convite`,
                send("POST", {}),
              );
              invite.replaceChildren();
              const link = field(
                invite,
                "convite",
                "Link para o assinante",
                "url",
                url,
                false,
              );
              link.readOnly = true;
              invite.append(
                button("Copiar link", () =>
                  action(async () => {
                    await navigator.clipboard.writeText(url);
                    notify("Link copiado.");
                  }),
                ),
                el(
                  "p",
                  "Válido por até 48 horas. Só funciona com o número cadastrado.",
                  "help",
                ),
              );
            }),
          ),
        );
      }
      if (!gerenciar_poupi) card.append(actions);
      card.append(invite);
      list.append(card);
    }
    return chat_privado;
  }

  search.addEventListener("submit", (event) => {
    event.preventDefault();
    searchTerm = term.value.trim();
    action(load);
  });
  if (await load())
    chat.append(
      button("Abrir chat do Poupi", () =>
        action(() => renderExpenseChat(chat, endpoint + "/chat")),
      ),
    );
}
