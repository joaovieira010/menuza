import { api, button, el, money, send } from "/assets/shared.js";

const dialog = document.querySelector("#checkout-dialog");
const content = document.querySelector("#success");
const storageKey = (slug) => `menuza:pix:${slug}`;
const statuses = {
  pendente: "Aguardando confirmação do Mercado Pago.",
  approved: "Pix confirmado.",
  rejected: "O Mercado Pago recusou o pagamento.",
  cancelled: "O pagamento foi cancelado.",
  refunded: "O pagamento foi estornado.",
  charged_back: "O pagamento está em contestação.",
  expirado: "O código Pix expirou.",
};

export function showPix(slug, order) {
  const { pix_referencia: reference, numero, total } = order;
  try {
    sessionStorage.setItem(
      storageKey(slug),
      JSON.stringify({ pix_referencia: reference, numero, total }),
    );
  } catch {}
  const state = el("p");
  state.setAttribute("role", "status");
  const instructions = el("div");
  let timer, current;
  const update = (data) => {
    const replaced = current !== data.estado;
    current = data.estado;
    state.textContent = statuses[current] || "Consultando o pagamento.";
    if (!replaced && instructions.children.length) return;
    instructions.replaceChildren();
    if (current !== "pendente") return;
    if (data.teste)
      instructions.append(
        el(
          "p",
          "Ambiente de teste. Use somente dados de teste do Mercado Pago.",
        ),
      );
    if (data.imagem) {
      const qr = el("img");
      qr.src = "data:image/png;base64," + data.imagem;
      qr.alt = "QR Code para pagar com Pix";
      qr.width = qr.height = 180;
      instructions.append(qr);
    }
    if (data.qr) {
      const code = el("textarea");
      code.readOnly = true;
      code.value = data.qr;
      code.rows = 3;
      code.setAttribute("aria-label", "Pix copia e cola");
      instructions.append(
        code,
        button("Copiar código Pix", async () => {
          try {
            await navigator.clipboard.writeText(code.value);
            state.textContent = "Código Pix copiado.";
          } catch {
            code.focus();
            code.select();
          }
        }),
      );
    }
  };
  const refresh = async () => {
    clearTimeout(timer);
    if (!dialog.open || !state.isConnected) return;
    try {
      update(
        await api(
          `${encodeURIComponent(slug)}/pix/status`,
          send("POST", { referencia: reference }),
        ),
      );
    } catch {
      state.textContent =
        "Não foi possível consultar o pagamento. Tentando novamente…";
    }
    if (!current || current === "pendente") timer = setTimeout(refresh, 6000);
  };
  content.replaceChildren(
    el("h3", `Pix do pedido nº ${String(numero).padStart(6, "0")}`),
    el("p", money(total)),
    state,
    instructions,
    button("Atualizar pagamento", refresh),
  );
  content.hidden = false;
  dialog.addEventListener("close", () => clearTimeout(timer), { once: true });
  if (order.pix) {
    update(order.pix);
    if (current === "pendente") timer = setTimeout(refresh, 6000);
  } else refresh();
}

export function addPixResume(slug) {
  if (document.querySelector("#pix-resume")) return;
  let order;
  try {
    order = JSON.parse(sessionStorage.getItem(storageKey(slug)));
  } catch {}
  if (!order?.pix_referencia) return;
  const link = button("Acompanhar meu Pix", () => {
    document.querySelector("#checkout").hidden = true;
    if (!dialog.open) dialog.showModal();
    showPix(slug, order);
  });
  link.id = "pix-resume";
  document.querySelector("#notice").after(link);
}
