/**
 * Catálogo dos debates: livros e temas que o app de Debates mostra na estante.
 *
 * O app de Debates casa um roleplay com um tema por dois textos exatos: `book_slug` e
 * `theme_key` (cadastro `debates.debate_meta` na Perfecting). Esta lista repete o
 * catálogo do front de Debates (`lib/data/catalog.ts`, repositório `perfectingapp/debate`):
 * as chaves e as moções têm de ser as mesmas de lá, senão o tema fica "Em breve" no app
 * mesmo com o roleplay pronto. Ao entrar tema ou livro novo lá, entra aqui.
 *
 * Tudo aqui é puro (sem rede) e sem imports de runtime, porque o front importa este
 * arquivo direto, como o `debate.ts`.
 */
import type { DebateSide } from "./debate.ts";

export type StudentSide = "ataque" | "defesa";
export type ThemeLevel = "fundamental" | "medio";

export interface DebateTheme {
  /** `theme_key` na Perfecting e id do tema no app de Debates. */
  key: string;
  group: string;
  name: string;
  chapter: string;
  pages: string;
  /** "medio" = só Ensino médio no app; pede cuidado de conteúdo na calibragem. */
  level: ThemeLevel;
  /** A moção, igual ao `principle` do app de Debates. */
  motion: string;
}

export interface DebateBook {
  /** `book_slug` na Perfecting e slug do livro no app de Debates. */
  slug: string;
  title: string;
  author: string;
  /** Como a obra entra no rascunho: "Título", de Autor. */
  obra: string;
  /** Códigos da BNCC gravados com cada debate do livro (editáveis no envio). */
  bncc_codes: string[];
  groups: Array<{ id: string; title: string }>;
  themes: DebateTheme[];
}

export const DEBATE_BOOKS: DebateBook[] = [
  {
    slug: "filhos-do-sol",
    title: "Filhos do Sol",
    author: "Theo Orosco",
    obra: '"Filhos do Sol", de Theo Orosco',
    // Os da demonstração; a confirmar com o Theo (plano dos debates, pendência de BNCC).
    bncc_codes: ["EF89LP12", "EF69LP44", "Competência geral 7"],
    groups: [
      { id: "razao", title: "Razão ou coração" },
      { id: "lealdade", title: "Lealdade ou responsabilidade" },
      { id: "meios", title: "O fim justifica os meios?" },
    ],
    themes: [
      { key: "t23", group: "meios", name: "A separação da trinca", chapter: "Cap. 4", pages: "pp. 65–69", level: "fundamental",
        motion: "Decidir pelos outros o que é melhor para eles, sem perguntar, é errado, mesmo quando é para eles crescerem." },
      { key: "t21", group: "meios", name: "Exposição precoce", chapter: "Cap. 6", pages: "pp. 87–90", level: "fundamental",
        motion: "Passar por situações difíceis de propósito deixa a gente mais forte." },
      { key: "t10", group: "meios", name: "Risco controlado", chapter: "Cap. 12", pages: "pp. 145–146", level: "medio",
        motion: "É aceitável colocar pessoas queridas em risco para acabar com uma ameaça maior." },
      { key: "t12", group: "meios", name: "Objetivo acima do julgamento social", chapter: "Cap. 9", pages: "pp. 116–123", level: "medio",
        motion: "Quem lidera não precisa explicar suas escolhas se elas servem ao objetivo." },
      { key: "t13", group: "meios", name: "Decisão letal", chapter: "Cap. 12", pages: "p. 146", level: "medio",
        motion: "Usar força extrema é justificável para proteger alguém da família." },
      { key: "t17", group: "meios", name: "Proteção nacional", chapter: "Caps. 8 e 10–12", pages: "p. 109", level: "medio",
        motion: "Tecnologias que podem virar armas devem ficar sob controle do governo." },
      { key: "t04", group: "razao", name: "A frieza", chapter: "Cap. 4", pages: "pp. 63–65", level: "fundamental",
        motion: "Numa decisão difícil, deixar a emoção de fora é o certo." },
      { key: "t01", group: "razao", name: "Decisão pela estatística", chapter: "Cap. 6", pages: "pp. 92–93", level: "fundamental",
        motion: "Salvar o maior número de pessoas é sempre a decisão certa, mesmo que alguns fiquem para trás." },
      { key: "t06", group: "razao", name: "A intuição", chapter: "Cap. 11", pages: "pp. 133–135", level: "fundamental",
        motion: "Em decisões importantes, os números valem mais que a intuição." },
      { key: "t07", group: "razao", name: "Sangue nos olhos", chapter: "Cap. 11", pages: "p. 138", level: "fundamental",
        motion: "Agir na hora, com coragem, vale mais do que parar para planejar." },
      { key: "t24", group: "razao", name: "Tangibilização negativa", chapter: "Cap. 4", pages: "pp. 60–61", level: "fundamental",
        motion: "Encarar o pior cenário é o melhor jeito de vencer o medo." },
      { key: "t02", group: "razao", name: "Redução de risco", chapter: "Cap. 4", pages: "p. 54", level: "fundamental",
        motion: "Focar numa única meta e cortar as alternativas é o melhor jeito de não fracassar." },
      { key: "t09", group: "razao", name: "Isolamento dos estrategistas", chapter: "Cap. 5", pages: "p. 76", level: "fundamental",
        motion: "Ficar sozinho ajuda a pensar e a decidir melhor." },
      { key: "t05", group: "lealdade", name: "A real amizade", chapter: "Cap. 8", pages: "pp. 110–114", level: "fundamental",
        motion: "Um amigo de verdade obriga você a assumir um erro, mesmo que isso machuque." },
      { key: "t25", group: "lealdade", name: "Terceirização da culpa", chapter: "Cap. 6", pages: "p. 94", level: "fundamental",
        motion: "Quem culpa os outros pelos próprios fracassos não consegue melhorar." },
      { key: "t11", group: "lealdade", name: "Confidencialidade", chapter: "Cap. 8", pages: "pp. 106–107", level: "fundamental",
        motion: "As regras do grupo valem mais do que o pedido de alguém próximo." },
      { key: "t03", group: "lealdade", name: "Foco no gargalo", chapter: "Cap. 5", pages: "p. 83", level: "fundamental",
        motion: "Os mais avançados de um grupo devem ajudar os mais lentos, mesmo que isso os atrase." },
      { key: "t19", group: "lealdade", name: "A matrícula", chapter: "Cap. 4", pages: "pp. 52–53", level: "fundamental",
        motion: "Vale se afastar da família por uma oportunidade de crescer." },
      { key: "t14b", group: "lealdade", name: "Ambiente militarizado", chapter: "Cap. 9", pages: "p. 126", level: "fundamental",
        motion: "Numa crise, um grupo preparado protege melhor do que a família." },
    ],
  },
];

export const findDebateBook = (slug: string) => DEBATE_BOOKS.find((b) => b.slug === slug) ?? null;
export const findDebateTheme = (book: DebateBook | null, key: string) =>
  book?.themes.find((t) => t.key === key) ?? null;

/**
 * Lado do aluno nas duas línguas. No Facility: "contra" = contesta a moção. Na Perfecting
 * (vocabulário do Theo): contestar é "ataque", sustentar é "defesa".
 */
export function studentSideFor(lado: DebateSide): StudentSide {
  return lado === "contra" ? "ataque" : "defesa";
}
export function ladoAlunoFor(side: StudentSide): DebateSide {
  return side === "ataque" ? "contra" : "a_favor";
}
export const STUDENT_SIDES: StudentSide[] = ["ataque", "defesa"];
export const studentSideLabel = (side: StudentSide) =>
  side === "ataque" ? "Aluno contesta" : "Aluno sustenta";

/** O que o rascunho guarda para o roleplay entrar no catálogo do app de Debates. */
export interface DebateMetaRef {
  book_slug: string;
  theme_key: string;
  bncc_codes: string[];
}

/** Corpo do `PUT /superadmin/debates/meta/{case_setup_id}` (substitui o cadastro inteiro). */
export interface DebateMetaPayload {
  book_slug: string;
  theme_key: string;
  motion: string;
  student_side: StudentSide;
  bncc_codes: string[];
  published: boolean;
}

/** Cadastro lido de `GET /superadmin/debates/meta`. */
export interface DebateMetaItem extends DebateMetaPayload {
  case_setup_id: number;
  organization_id: number;
  pair_case_setup_id: number | null;
  training_name: string | null;
  updated_at: string | null;
}

const BOOK_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const THEME_KEY = /^[a-z0-9]+([_-][a-z0-9]+)*$/;
const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** O que a Perfecting recusaria no cadastro. Vazio = pode gravar. */
export function debateMetaIssues(p: DebateMetaPayload): string[] {
  const issues: string[] = [];
  if (!BOOK_SLUG.test(p.book_slug) || p.book_slug.length > 80) issues.push("livro com identificador inválido");
  if (!THEME_KEY.test(p.theme_key) || p.theme_key.length > 40) issues.push("tema com identificador inválido");
  if (!p.motion || p.motion.length > 600) issues.push("a moção precisa ter de 1 a 600 caracteres");
  if (p.bncc_codes.length > 30) issues.push("no máximo 30 códigos da BNCC");
  if (p.bncc_codes.some((c) => !c || c.length > 120)) issues.push("código da BNCC vazio ou longo demais");
  return issues;
}

/**
 * Cadastro do debate a partir do rascunho. Nasce sempre despublicado: publicar é um
 * passo à parte, depois de testar a oponente (o app de Debates só lista o publicado).
 */
export function debateMetaPayload(
  d: { mocao: string; lado_aluno: DebateSide },
  ref: DebateMetaRef,
  published = false,
): DebateMetaPayload {
  return {
    book_slug: clean(ref.book_slug),
    theme_key: clean(ref.theme_key),
    motion: clean(d.mocao),
    student_side: studentSideFor(d.lado_aluno),
    bncc_codes: (ref.bncc_codes ?? []).map(clean).filter(Boolean),
    published,
  };
}

export function parseDebateMetaRef(v: unknown): DebateMetaRef | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const book = clean(o.book_slug);
  const theme = clean(o.theme_key);
  if (!book || !theme) return null;
  const codes = Array.isArray(o.bncc_codes) ? o.bncc_codes.map(clean).filter(Boolean) : [];
  return { book_slug: book, theme_key: theme, bncc_codes: codes };
}

export function parseDebateMetaItems(data: unknown): DebateMetaItem[] {
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)
      ? (data as { items: unknown[] }).items
      : [];
  const out: DebateMetaItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const side = o.student_side === "ataque" || o.student_side === "defesa" ? o.student_side : null;
    if (typeof o.case_setup_id !== "number" || !side) continue;
    out.push({
      case_setup_id: o.case_setup_id,
      organization_id: typeof o.organization_id === "number" ? o.organization_id : 0,
      book_slug: clean(o.book_slug),
      theme_key: clean(o.theme_key),
      motion: clean(o.motion),
      student_side: side,
      bncc_codes: Array.isArray(o.bncc_codes) ? o.bncc_codes.map(clean).filter(Boolean) : [],
      published: o.published === true,
      pair_case_setup_id: typeof o.pair_case_setup_id === "number" ? o.pair_case_setup_id : null,
      training_name: clean(o.training_name) || null,
      updated_at: clean(o.updated_at) || null,
    });
  }
  return out;
}

/** Situação de um lado de um tema na conta. */
export type SlotState = "no_ar" | "em_calibragem" | "falta";

export interface BoardSlot {
  side: StudentSide;
  state: SlotState;
  /** O publicado (no máximo um por lado: a Perfecting recusa o segundo). */
  published: DebateMetaItem | null;
  /** Enviados e ainda não publicados, do mais novo para o mais antigo. */
  drafts: DebateMetaItem[];
}

export interface BoardRow {
  theme: DebateTheme;
  slots: Record<StudentSide, BoardSlot>;
}

export interface DebateBoard {
  rows: BoardRow[];
  /** Cadastros da conta para este livro com tema que não está no catálogo daqui. */
  unknown: DebateMetaItem[];
  totals: { themes: number; slots: number; no_ar: number; em_calibragem: number; falta: number };
}

/** Quadro da calibragem: cada tema do livro, nos dois lados, com o que a conta já tem. */
export function buildDebateBoard(book: DebateBook, items: readonly DebateMetaItem[]): DebateBoard {
  const ofBook = items.filter((i) => i.book_slug === book.slug);
  const known = new Set(book.themes.map((t) => t.key));
  const newest = (a: DebateMetaItem, b: DebateMetaItem) =>
    (b.updated_at ?? "").localeCompare(a.updated_at ?? "") || b.case_setup_id - a.case_setup_id;
  const totals = { themes: book.themes.length, slots: book.themes.length * 2, no_ar: 0, em_calibragem: 0, falta: 0 };
  const rows = book.themes.map((theme) => {
    const slot = (side: StudentSide): BoardSlot => {
      const mine = ofBook.filter((i) => i.theme_key === theme.key && i.student_side === side);
      const published = mine.filter((i) => i.published).sort(newest)[0] ?? null;
      const drafts = mine.filter((i) => !i.published).sort(newest);
      const state: SlotState = published ? "no_ar" : drafts.length > 0 ? "em_calibragem" : "falta";
      totals[state] += 1;
      return { side, state, published, drafts };
    };
    return { theme, slots: { ataque: slot("ataque"), defesa: slot("defesa") } };
  });
  return { rows, unknown: ofBook.filter((i) => !known.has(i.theme_key)), totals };
}
