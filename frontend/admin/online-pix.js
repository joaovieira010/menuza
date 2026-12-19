import { api, button, el, send } from "/assets/shared.js";

const endpoint = "admin/pix";

export async function renderOnlinePix(view, { action, notify }) {
  const status = await api(endpoint);
  const box = el("section", null, "box");
  const outcome = new URLSearchParams(location.search).get("pix");
  if (outcome) {
    history.replaceState(null, "", location.pathname);
    notify(
      outcome === "conectado"
        ? "Conta Mercado Pago vinculada."
        : "Não foi possível vincular o Mercado Pago. Confira a conta e tente novamente.",
      outcome !== "conectado",
    );
  }
  box.append(
    el("h2", status.ativa ? "Pix online ligado" : "Pix online desligado"),
  );
  if (!status.disponivel) {
    box.append(el("p", "O Menuza ainda está configurando o Mercado Pago."));
  } else {
    box.append(
      el(
        "p",
        status.teste
          ? "Ambiente de teste. Use contas e dados de teste do Mercado Pago."
          : `Comissão Menuza por Pix online pago: ${new Intl.NumberFormat("pt-BR", { style: "percent", maximumFractionDigits: 2 }).format(status.comissao_bps / 10000)}. O Mercado Pago informa a tarifa da conta da loja.`,
      ),
    );
    box.append(
      button(
        status.conectada
          ? "Renovar vínculo do Mercado Pago"
          : "Conectar minha conta Mercado Pago",
        () =>
          action(async () => {
            const { url } = await api(`${endpoint}/conectar`, send("POST", {}));
            location.assign(url);
          }),
      ),
    );
    if (status.conectada)
      box.append(
        button(
          status.ativa ? "Desligar Pix online" : "Ligar Pix online",
          () =>
            action(async () => {
              await api(endpoint, send("PATCH", { ativa: !status.ativa }));
              await renderOnlinePix(view, { action, notify });
            }),
          "primary",
        ),
      );
  }
  view.replaceChildren(box);
}
