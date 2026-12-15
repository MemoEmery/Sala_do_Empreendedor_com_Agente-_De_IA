// api/courses.js
// Lê a página pública de cursos EAD da Loja Sebrae (PE) e devolve a lista de
// cursos em JSON para o site. A resposta fica guardada no cache da própria
// Vercel por 1 dia, então a Loja Sebrae é consultada, no máximo, uma vez por
// dia (por região) — e não a cada visitante.
//
// Se algo falhar (Sebrae fora do ar, página mudou, acesso bloqueado), esta
// função responde com erro e o site continua mostrando a lista fixa de
// cursos. Ou seja: o pior cenário é "não atualizar", nunca "quebrar".
//
// Para conferir se está funcionando, abra no navegador:
//   https://SEU-SITE.vercel.app/api/courses?debug=1

import * as cheerio from "cheerio";

const SOURCE_URL = "https://pe.loja.sebrae.com.br/capacitacoesonline/cursos-online";
const SITE_HOST = "pe.loja.sebrae.com.br";

// Cada curso na Loja Sebrae tem um rótulo próprio, no formato
// "Curso online / Finanças". Aqui dizemos a qual categoria do nosso site
// cada rótulo pertence. Para sincronizar outras categorias no futuro
// (ex.: Planejamento, Empreendedorismo), basta acrescentar linhas aqui.
const LABEL_TO_CATEGORY = {
  "marketing": "marketing",
  "marketing e vendas": "marketing",
  "mercado e vendas": "marketing",
  "finanças": "financas",
  "financas": "financas",
};

// Cache: 1 dia "fresco" + até 7 dias servindo a versão anterior enquanto
// atualiza (ou se a Loja Sebrae estiver fora do ar).
const CACHE_OK = "s-maxage=86400, stale-while-revalidate=604800, stale-if-error=604800";

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

/** Junta todos os textos de um elemento separando por espaço (evita "OnlineMarketing"). */
function textOf($, $el) {
  const parts = [];
  const walk = (nodes) => {
    nodes.each((_, n) => {
      if (n.type === "text") parts.push(n.data);
      else if (n.type === "tag" && n.name !== "script" && n.name !== "style") {
        walk($(n).contents());
      }
    });
  };
  walk($el.contents());
  return clean(parts.join(" "));
}

/** Devolve a URL limpa se o link parece ser de um curso da loja; senão null. */
function toCourseUrl(href) {
  if (!href) return null;
  let u;
  try {
    u = new URL(href, SOURCE_URL);
  } catch {
    return null;
  }
  if (u.hostname !== SITE_HOST) return null;
  const path = u.pathname.replace(/\/+$/, "");
  if (!/^\/[^/]+$/.test(path)) return null; // curso = um único trecho de caminho
  if (!/-[a-z0-9]*\d[a-z0-9]*$/i.test(path)) return null; // termina com um código
  return `https://${SITE_HOST}${path}`;
}

/** Sobe na árvore da página até o maior bloco que contém apenas UM curso. */
function findCard($, a) {
  let card = $(a);
  for (let depth = 0; depth < 8; depth++) {
    const parent = card.parent();
    const node = parent[0];
    if (!node || node.type !== "tag" || node.name === "body" || node.name === "html") break;
    const urls = new Set();
    parent.find("a[href]").each((_, x) => {
      const u = toCourseUrl($(x).attr("href"));
      if (u) urls.add(u);
    });
    if (urls.size > 1) break;
    card = parent;
  }
  return card;
}

function parseDuration(text) {
  const m = text.match(
    /Dura[çc][ãa]o\s*:?\s*(\d+\s*h(?:\s*\d+\s*(?:min)?)?|\d+\s*min)/i
  );
  return m ? clean(m[1]).replace(/\s+/g, "") : null;
}

function parseSebraeHtml(html) {
  const $ = cheerio.load(html);
  const seen = new Set();
  const processedCards = new Set();
  const courses = [];
  const stats = {
    cardsFound: 0,
    labelsSeen: {},
    keptByCategory: {},
    skippedOtherLabel: 0,
    skippedPaid: 0,
    skippedNoLabelOrTitle: [],
  };

  $("a[href]").each((_, a) => {
    const url = toCourseUrl($(a).attr("href"));
    if (!url) return;

    const $card = findCard($, a);
    if (processedCards.has($card[0])) return;
    processedCards.add($card[0]);

    const text = textOf($, $card);
    // Um card de curso sempre mostra a duração e/ou "Gratuito".
    // Isso descarta links do menu, banners etc.
    if (!/Dura[çc][ãa]o|Gratuito/i.test(text)) return;
    stats.cardsFound++;

    // Título = texto do link do curso (o link da imagem não tem texto)
    let title = "";
    $card.find("a[href]").each((__, x) => {
      if (title) return;
      if (toCourseUrl($(x).attr("href")) === url) title = textOf($, $(x));
    });
    if (!title) title = clean($card.find("img").first().attr("alt"));

    // Rótulo = o que vem antes do título, no formato "Curso online / Finanças"
    const idx = title ? text.indexOf(title) : -1;
    const before = idx > 0 ? text.slice(0, idx) : text;
    const m = before.match(/(?:^|\s)([A-Za-zÀ-ÿ]+(?:\s+[A-Za-zÀ-ÿ]+)?)\s*\/\s*([^/]+?)\s*$/);

    if (!title || !m) {
      if (stats.skippedNoLabelOrTitle.length < 5) {
        stats.skippedNoLabelOrTitle.push(clean(text).slice(0, 80));
      }
      return;
    }

    const label = clean(m[2]);
    stats.labelsSeen[label] = (stats.labelsSeen[label] || 0) + 1;

    const category = LABEL_TO_CATEGORY[label.toLowerCase()];
    if (!category) {
      stats.skippedOtherLabel++;
      return;
    }

    const isFree = /Gratuito/i.test(text);
    if (!isFree && /R\$\s*\d/.test(text)) {
      stats.skippedPaid++;
      return;
    }

    if (seen.has(url)) return;
    seen.add(url);

    const modality = /whatsapp/i.test(before)
      ? "Curso por WhatsApp"
      : /^curso\s+online$/i.test(clean(m[1]))
      ? "Curso online"
      : clean(m[1]);

    courses.push({
      title,
      url,
      category,
      label,
      modality,
      duration: parseDuration(text),
      free: isFree,
    });
    stats.keptByCategory[category] = (stats.keptByCategory[category] || 0) + 1;
  });

  return { courses, stats };
}

export default async function handler(req, res) {
  const debug = req.query && req.query.debug;
  let httpStatus = null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(SOURCE_URL, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; SalaDoEmpreendedorTriunfo/1.0; +https://pe.loja.sebrae.com.br)",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "pt-BR,pt;q=0.9",
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    httpStatus = response.status;

    if (!response.ok) {
      throw new Error(`A Loja Sebrae respondeu com erro HTTP ${httpStatus}`);
    }

    const html = await response.text();
    const { courses, stats } = parseSebraeHtml(html);

    if (debug) {
      res.setHeader("Cache-Control", "s-maxage=20");
      return res.status(200).json({
        ok: courses.length > 0,
        httpStatus,
        htmlBytes: html.length,
        pageTitle: clean(cheerio.load(html)("title").text()),
        found: courses.length,
        stats,
        sample: courses.slice(0, 5),
      });
    }

    if (!courses.length) {
      throw new Error("Nenhum curso reconhecido na página (a estrutura do site pode ter mudado)");
    }

    res.setHeader("Cache-Control", CACHE_OK);
    return res.status(200).json({
      updatedAt: new Date().toISOString(),
      source: SOURCE_URL,
      count: courses.length,
      courses,
    });
  } catch (err) {
    const message = err && err.name === "AbortError" ? "A Loja Sebrae demorou demais para responder" : err.message;
    console.error("[SYNC CURSOS]", message);
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).json({ error: message, httpStatus, courses: [] });
  }
}
