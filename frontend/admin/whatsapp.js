import { api, button, el, input, label, send } from "/assets/shared.js";

const endpoint = "admin/whatsapp";
const connections = {
  pending: "Aguardando configuração da Menuza",
  not_connected: "Não conectado",
  connected: "Conectado",
  disconnected: "Desconectado",
  error: "A Meta recusou a conexão. Reconecte para restaurar os envios.",
};
const conversations = {
  ai_active: "Com a IA",
  waiting_human: "Aguardando atendente",
  human_takeover: "Atendimento humano",
  opted_out: "Cliente pediu para não receber mensagens",
};
const deliveries = {
  queued: "Na fila",
  preparing: "Na fila",
  sending: "Enviando",
  sent: "Aceito pela Meta",
  delivered: "Entregue",
  read: "Lido",
  failed: "Falha no envio",
  uncertain: "Envio incerto. Confira antes de responder novamente.",
  skipped: "Envio cancelado",
};
const date = (value) => new Date(value).toLocaleString("pt-BR");
let sdk;

function loadSdk(meta) {
  if (!sdk)
    sdk = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://connect.facebook.net/pt_BR/sdk.js";
      script.crossOrigin = "anonymous";
      script.onload = () => {
        try {
          window.FB.init({
            appId: meta.appId,
            version: meta.version,
            xfbml: false,
          });
          resolve(window.FB);
        } catch (error) {
          reject(error);
        }
      };
      script.onerror = () =>
        reject(new Error("O login da Meta está indisponível."));
      document.head.append(script);
    }).catch((error) => {
      sdk = undefined;
      throw error;
    });
  return sdk;
}

function signup(FB, meta) {
  return new Promise((resolve, reject) => {
    let code, assets;
    function finish(error, result) {
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      if (error) reject(new Error(error));
      else resolve(result);
    }
    function complete() {
      if (code && assets) finish(null, { code, ...assets });
    }
    function onMessage(event) {
      if (
        !["https://www.facebook.com", "https://web.facebook.com"].includes(
          event.origin,
        )
      )
        return;
      let data;
      try {
        data =
          typeof event.data === "string" ? JSON.parse(event.data) : event.data;
      } catch {
        return;
      }
      if (data?.type !== "WA_EMBEDDED_SIGNUP") return;
      if (
        data.event === "FINISH" &&
        data.data?.waba_id &&
        data.data?.phone_number_id
      ) {
        assets = {
          waba: String(data.data.waba_id),
          phone: String(data.data.phone_number_id),
        };
        complete();
      } else if (data.event === "CANCEL") {
        finish("Conexão cancelada.");
      } else {
        finish(
          "Conclua a conexão de um número pela opção WhatsApp Cloud API da Meta.",
        );
      }
    }
    const timer = setTimeout(
      () => finish("O login expirou. Abra uma nova conexão com a Meta."),
      10 * 60000,
    );
    window.addEventListener("message", onMessage);
    try {
      FB.login(
        (response) => {
          code = response?.authResponse?.code;
          if (!code)
            finish("O login da Meta foi cancelado ou a janela foi bloqueada.");
          else complete();
        },
        {
          config_id: meta.configId,
          response_type: "code",
          override_default_response_type: true,
          extras: { setup: {} },
        },
      );
    } catch {
      finish("Não foi possível abrir o login da Meta.");
    }
  });
}

export async function renderWhatsapp(view, { action, notify }, selected) {
  const [config, inbox] = await Promise.all([
    api(endpoint),
    api(endpoint + "/conversas"),
  ]);
  const settings = el("section", null, "box");
  const controls = el("div", null, "whatsapp-actions");
  const refresh = (id = selected) =>
    renderWhatsapp(view, { action, notify }, id);
  const run = (work, message, id = selected) =>
    action(async () => {
      await work();
      await refresh(id);
      notify(message);
    });
  settings.append(
    el("h2", "Conexão com o WhatsApp"),
    el(
      "p",
      connections[config.estado] + (config.numero ? " · " + config.numero : ""),
    ),
  );

  if (config.estado === "connected") {
    settings.append(
      el(
        "p",
        config.ultimoWebhook
          ? "Último evento da Meta " + date(config.ultimoWebhook)
          : "Aguardando o primeiro evento da Meta.",
        "help",
      ),
    );
    settings.append(
      el(
        "p",
        { off: "IA desligada", paused: "IA pausada", on: "IA ativa" }[
          config.modo
        ],
      ),
    );
    if (!config.iaDisponivel)
      settings.append(
        el("p", "Peça à Menuza para configurar o provedor de IA.", "help"),
      );
    for (const [modo, name] of [
      ["on", "Ativar IA"],
      ["paused", "Pausar IA"],
      ["off", "Desligar IA"],
    ]) {
      if (
        modo === config.modo ||
        (modo === "on" && !config.iaDisponivel) ||
        (modo === "paused" && config.modo !== "on")
      )
        continue;
      controls.append(
        button(name, () =>
          run(
            () => api(endpoint + "/modo", send("PATCH", { modo })),
            "Modo atualizado.",
          ),
        ),
      );
    }
    controls.append(
      button("Desconectar", () => {
        if (
          window.confirm(
            "Desconectar o WhatsApp suspende os envios e remove a credencial da Menuza.",
          )
        ) {
          run(
            () => api(endpoint + "/conexao", { method: "DELETE" }),
            "WhatsApp desconectado.",
          );
        }
      }),
    );
    const policy = el("form", null, "settings-form");
    const guidance = el("textarea");
    guidance.maxLength = 1000;
    guidance.value = config.orientacoes;
    guidance.placeholder =
      "Ex.: Encaminhar dúvidas sobre encomendas para a equipe.";
    policy.append(
      label("Quando chamar a equipe", guidance),
      el("button", "Salvar orientações"),
    );
    policy.addEventListener("submit", (event) => {
      event.preventDefault();
      run(
        () =>
          api(
            endpoint + "/orientacoes",
            send("PUT", { orientacoes: guidance.value }),
          ),
        "Orientações salvas.",
      );
    });
    settings.append(controls, policy);
  } else if (config.meta) {
    const form = el("form", null, "settings-form");
    const pin = input("pin", "password");
    pin.autocomplete = "off";
    pin.inputMode = "numeric";
    pin.maxLength = 6;
    pin.pattern = "[0-9]{6}";
    pin.required = true;
    const connect = el("button", "Conectar com a Meta", "primary");
    const info = el(
      "p",
      "Informe um PIN de seis dígitos para o registro do número. Se já houver PIN, use o mesmo.",
      "help",
    );
    connect.disabled = true;
    form.append(label("PIN de verificação em duas etapas", pin), info, connect);
    settings.append(form);
    loadSdk(config.meta)
      .then((FB) => {
        connect.disabled = false;
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          run(async () => {
            const digits = pin.value;
            try {
              const result = await signup(FB, config.meta);
              await api(
                endpoint + "/conectar",
                send("POST", { ...result, pin: digits }),
              );
            } finally {
              pin.value = "";
            }
          }, "WhatsApp conectado. Ative a IA quando quiser começar.");
        });
      })
      .catch(() => {
        info.textContent =
          "Não foi possível carregar o login da Meta. Atualize a página para tentar novamente.";
      });
  }

  if (config.teste && config.estado !== "connected")
    controls.append(
      button("Conectar número de teste", () =>
        run(
          () => api(endpoint + "/conectar-teste", send("POST", {})),
          "Número de teste conectado.",
        ),
      ),
    );
  if (!controls.parentNode) settings.append(controls);

  const list = el("section", null, "box");
  const toolbar = el("div", null, "whatsapp-actions");
  toolbar.append(button("Atualizar conversas", () => action(() => refresh())));
  list.append(
    el("h2", "Conversas"),
    el("p", config.aguardando + " aguardando atendimento humano"),
    toolbar,
  );
  if (!inbox.length)
    list.append(
      el(
        "p",
        "As conversas aparecerão quando o número receber mensagens.",
        "help",
      ),
    );
  const rows = el("ul", null, "whatsapp-list");
  for (const chat of inbox) {
    const row = el("li");
    const open = button(chat.contato + " · " + conversations[chat.estado], () =>
      action(() => refresh(chat.id)),
    );
    if (chat.id === selected) open.setAttribute("aria-current", "true");
    row.append(open, el("span", date(chat.ultima_entrada), "muted"));
    rows.append(row);
  }
  list.append(rows);
  const detail = inbox.some((chat) => chat.id === selected)
    ? await api(endpoint + "/conversas/" + selected)
    : null;

  if (detail) {
    const panel = el("section", null, "box whatsapp-thread");
    const path = endpoint + "/conversas/" + selected;
    const takingOver = detail.estado !== "human_takeover";
    panel.append(el("h2", conversations[detail.estado]));
    if (detail.estado !== "opted_out")
      panel.append(
        button(takingOver ? "Assumir conversa" : "Devolver à IA", () =>
          run(
            () =>
              api(
                path,
                send("PATCH", {
                  estado: takingOver ? "human_takeover" : "ai_active",
                }),
              ),
            takingOver ? "Conversa assumida." : "Conversa devolvida à IA.",
          ),
        ),
      );
    const timeline = el("ol", null, "whatsapp-list whatsapp-history");
    for (const message of detail.mensagens) {
      if (message.tipo !== "human") {
        const row = el("li");
        row.append(
          el("strong", "Cliente"),
          el("time", date(message.criado_em)),
          el(
            "p",
            message.entrada ||
              (message.tipo === "text"
                ? "Mensagem expirada"
                : "Mensagem sem texto"),
          ),
        );
        timeline.append(row);
      }
      if (
        message.resposta ||
        ["failed", "uncertain"].includes(message.estado)
      ) {
        const row = el("li");
        row.append(
          el("strong", message.tipo === "human" ? "Equipe" : "Assistente"),
          el(
            "span",
            deliveries[message.entrega || message.estado] || "",
            "help",
          ),
          el("p", message.resposta),
        );
        timeline.append(row);
      }
    }
    panel.append(timeline);
    if (detail.podeResponder) {
      const form = el("form", null, "settings-form");
      const reply = el("textarea");
      reply.maxLength = 2000;
      reply.required = true;
      let key = crypto.randomUUID();
      reply.addEventListener("input", () => {
        key = crypto.randomUUID();
      });
      form.append(
        label("Responder pelo WhatsApp", reply),
        el("button", "Enviar resposta", "primary"),
      );
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (reply.value.trim())
          run(
            () =>
              api(
                path + "/respostas",
                send("POST", { texto: reply.value, chave: key }),
              ),
            "Resposta adicionada à fila.",
          );
      });
      panel.append(form);
    } else if (!takingOver && config.estado === "connected") {
      panel.append(
        el(
          "p",
          "Para responder, aguarde uma nova mensagem dentro da janela de 24 horas.",
          "help",
        ),
      );
    }
    view.replaceChildren(settings, list, panel);
  } else {
    view.replaceChildren(settings, list);
  }
}
