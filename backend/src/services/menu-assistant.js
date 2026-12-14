const catalog = require("./catalog");
const {
  assistantContext,
  classify,
  answer,
  wantsHuman,
} = require("./whatsapp-assistant");
const { whatsappUrl } = require("./whatsapp");

const words = (text) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.join(" ") || "";
const contains = (text, phrase) =>
  phrase && ` ${text} `.includes(` ${phrase} `);
const choice = (intent, product) => ({
  intent,
  product,
  language: "pt",
  confident: true,
});

function localChoice(text, products) {
  const matches = products
    .map((product, index) => ({ name: words(product.nome), index }))
    .filter(({ name }) => contains(text, name))
    .sort((a, b) => b.name.length - a.name.length);
  const [best, ...others] = matches;
  if (
    best &&
    others.every(({ name }) => name !== best.name && contains(best.name, name))
  )
    return choice("product", best.index);
  if (best) return choice("human");
  if (
    /\b(horarios?|abre|fecha|abert[ao]s?|fechad[ao]s?|funciona(?:mento)?)\b/.test(
      text,
    )
  )
    return choice("hours");
  if (/\b(entrega(?:m)?|retira(?:da|r)?|delivery|buscar|frete)\b/.test(text))
    return choice("fulfillment");
  if (
    /\b(cardapio|menu|como (?:eu )?peco|como (?:fazer|fac[o]?) (?:um |o )?pedido)\b/.test(
      text,
    )
  )
    return choice("menu");
  if (/^(oi+|ola|opa|bom dia|boa tarde|boa noite)( tudo bem)?$/.test(text))
    return choice("greeting");
  return null;
}

async function respond(db, shop, message, fetcher = fetch) {
  const context = assistantContext(await catalog(db, shop), message, []);
  const text = words(message);
  const contact = () => {
    let link;
    try {
      link = whatsappUrl(
        shop.whatsapp,
        "Olá! Tenho uma dúvida sobre o cardápio.",
      );
    } catch {
      // Lojas antigas podem não ter telefone válido cadastrado.
    }
    return {
      resposta: "Para essa dúvida, fale diretamente com a equipe da loja.",
      whatsapp_url: link,
    };
  };
  if (
    wantsHuman(message) ||
    /\b(alerg\w*|intoleran\w*|gluten|lactose|celiac\w*|contamin\w*|status|rastre\w*|meu pedido|ja paguei|cpf|cartao|senha)\b/.test(
      text,
    )
  )
    return contact();

  let result = localChoice(text, context.candidates);
  const groqKey = process.env.CARDAPIO_GROQ_API_KEY;
  if (!result && groqKey) {
    try {
      result = await classify(context, message, [], "", {
        groqKey,
        model: process.env.CARDAPIO_GROQ_MODEL || "llama-3.1-8b-instant",
        fetcher,
      });
    } catch {
      // Falha ou limite do plano gratuito preserva o encaminhamento à loja.
    }
  }
  if (result?.confident && result.intent === "menu")
    return {
      resposta:
        "Use as categorias ou a busca do cardápio para escolher os produtos. Depois, abra o carrinho para fazer seu pedido.",
    };
  const reply = answer(context, message, result, true);
  return reply.handoff ? contact() : { resposta: reply.text };
}

module.exports = { respond };
