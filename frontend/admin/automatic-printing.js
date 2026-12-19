import { api, button, el, label, send } from "/assets/shared.js";

const endpoint = "admin/impressao";

export async function renderAutomaticPrinting(view, { action, notify }) {
  const status = await api(endpoint);
  const setup = el("section", null, "box");
  const download = el("a", "Baixar estação Menuza para Windows");
  download.href = "/assets/admin/estacao-menuza.ps1";
  download.download = "estacao-menuza.ps1";

  const keyArea = el("div");
  const keyButton = button(
    status.vinculada ? "Gerar nova chave de vínculo" : "Gerar chave de vínculo",
    () =>
      action(async () => {
        if (
          status.vinculada &&
          !confirm(
            "Gerar uma nova chave desativa a estação anterior. Continuar?",
          )
        )
          return;
        const { chave } = await api(endpoint + "/chave", send("POST", {}));
        await renderAutomaticPrinting(view, { action, notify });
        const keyInput = el("input");
        keyInput.readOnly = true;
        keyInput.value = chave;
        const current = view.querySelector(".print-station-key");
        current.append(label("Chave desta loja", keyInput));
        keyInput.focus();
        keyInput.select();
        notify("Vínculo gerado. Use esta chave somente no computador da loja.");
      }),
  );
  keyArea.className = "print-station-key";

  const instructions = el("ol");
  for (const step of [
    "Baixe o arquivo no computador da loja e mantenha o nome estacao-menuza.ps1.",
    "Gere uma chave de vínculo. No Windows PowerShell, rode os dois comandos abaixo.",
    "Escolha a impressora e cole a chave quando a estação pedir. Faça uma impressão de teste antes de ativar.",
  ])
    instructions.append(el("li", step));
  const commands = el(
    "pre",
    String.raw`Unblock-File -LiteralPath "$env:USERPROFILE\Downloads\estacao-menuza.ps1"
powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File "$env:USERPROFILE\Downloads\estacao-menuza.ps1" -Configurar -Teste`,
  );
  const run = el(
    "pre",
    String.raw`powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File "$env:USERPROFILE\Downloads\estacao-menuza.ps1"`,
  );
  setup.append(
    el("h2", "Estação Windows"),
    download,
    instructions,
    commands,
    el(
      "p",
      "Depois de conferir o papel, rode este comando e mantenha a janela aberta enquanto a loja recebe pedidos.",
    ),
    run,
    keyButton,
    keyArea,
  );

  const controls = el("section", null, "box");
  const toggle = button(
    status.ativa
      ? "Desligar impressão automática"
      : "Ligar impressão automática",
    () =>
      action(async () => {
        await api(endpoint, send("PATCH", { ativa: !status.ativa }));
        await renderAutomaticPrinting(view, { action, notify });
        notify(
          status.ativa
            ? "Impressão automática desligada."
            : "Impressão automática ligada nesta loja.",
        );
      }),
    "primary",
  );
  toggle.disabled = !status.ativa && !status.impressora;
  controls.append(
    el(
      "h2",
      status.ativa
        ? "Impressão automática ligada"
        : "Impressão automática desligada",
    ),
    el(
      "p",
      status.impressora
        ? `Impressora ${status.impressora} · estação ${status.online ? "online" : "offline"}`
        : "Aguardando a estação Windows e a seleção de uma impressora.",
    ),
    el("p", `${status.pendentes} na fila · ${status.revisar} para verificar`),
    toggle,
    button("Atualizar situação", () =>
      action(() => renderAutomaticPrinting(view, { action, notify })),
    ),
  );
  if (status.pedidosRevisar.length) {
    const numbers = status.pedidosRevisar.map(
      (number) => "#" + String(number).padStart(6, "0"),
    );
    controls.append(
      el(
        "p",
        `Confira na impressora os pedidos ${numbers.join(", ")}. Se necessário, reimprima em Pedidos.`,
        "help",
      ),
    );
  }
  view.replaceChildren(controls, setup);
}
