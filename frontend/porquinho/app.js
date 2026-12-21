import { api, send } from "/assets/shared.js";
import { renderExpenseChat } from "/assets/superadmin/expense-chat.js?v=poupi-categorias";

const login = document.querySelector("#login");
const panel = document.querySelector("#login-panel");
const logout = document.querySelector("#logout");
const feedback = document.querySelector("#feedback");
const chat = document.querySelector("#chat");
const page = document.querySelector(".conta-page");
const invite = location.hash.slice(1);

async function openChat() {
  await renderExpenseChat(chat, "porquinho/chat", { exit: logout });
  panel.hidden = true;
  logout.hidden = false;
  page.classList.add("is-open");
}

if (/^[A-Za-z0-9_-]{43}$/.test(invite)) {
  feedback.textContent = "Use a senha do seu link privado para entrar.";
  login.hidden = false;
} else {
  try {
    await openChat();
  } catch (error) {
    feedback.textContent =
      error.status === 401
        ? "Abra seu link individual para entrar."
        : error.message;
  }
}

login.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = login.querySelector("button");
  submit.disabled = true;
  feedback.textContent = "";
  try {
    await api(
      "porquinho/login",
      send("POST", { link: invite, senha: login.elements.senha.value }),
    );
    login.reset();
    await openChat();
    window.history.replaceState(null, "", location.pathname);
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

logout.addEventListener("click", async () => {
  logout.disabled = true;
  try {
    await api("porquinho/logout", send("POST", {}));
    chat.replaceChildren();
    logout.hidden = true;
    login.hidden = true;
    panel.hidden = false;
    page.classList.remove("is-open");
    feedback.textContent =
      "Você saiu. Abra seu link individual para entrar novamente.";
  } catch (error) {
    chat.querySelector(".conta-chat-error").textContent = error.message;
  } finally {
    logout.disabled = false;
  }
});
