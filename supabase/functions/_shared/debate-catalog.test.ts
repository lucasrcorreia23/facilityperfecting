import { describe, expect, it } from "vitest";
import {
  buildDebateBoard,
  DEBATE_BOOKS,
  debateMetaIssues,
  debateMetaPayload,
  type DebateMetaItem,
  findDebateBook,
  ladoAlunoFor,
  parseDebateMetaItems,
  parseDebateMetaRef,
  studentSideFor,
} from "./debate-catalog.ts";

const book = findDebateBook("filhos-do-sol")!;
const item = (over: Partial<DebateMetaItem>): DebateMetaItem => ({
  case_setup_id: 1,
  organization_id: 73,
  book_slug: "filhos-do-sol",
  theme_key: "t23",
  motion: "m",
  student_side: "ataque",
  bncc_codes: [],
  published: false,
  pair_case_setup_id: null,
  training_name: null,
  updated_at: null,
  ...over,
});

describe("catálogo dos debates", () => {
  it("Filhos do Sol tem os 19 temas, com chave única e moção", () => {
    expect(book.themes).toHaveLength(19);
    expect(new Set(book.themes.map((t) => t.key)).size).toBe(19);
    for (const t of book.themes) {
      expect(t.motion.length).toBeGreaterThan(10);
      expect(book.groups.some((g) => g.id === t.group)).toBe(true);
      // O que a Perfecting aceita como identificador de tema e de livro.
      expect(debateMetaIssues(debateMetaPayload({ mocao: t.motion, lado_aluno: "contra" }, {
        book_slug: book.slug, theme_key: t.key, bncc_codes: book.bncc_codes,
      }))).toEqual([]);
    }
  });

  it("os três temas já no ar têm a moção gravada em produção", () => {
    const motion = (k: string) => book.themes.find((t) => t.key === k)?.motion;
    expect(motion("t23")).toBe("Decidir pelos outros o que é melhor para eles, sem perguntar, é errado, mesmo quando é para eles crescerem.");
    expect(motion("t25")).toBe("Quem culpa os outros pelos próprios fracassos não consegue melhorar.");
    expect(motion("t05")).toBe("Um amigo de verdade obriga você a assumir um erro, mesmo que isso machuque.");
  });

  it("todo livro tem slug único", () => {
    expect(new Set(DEBATE_BOOKS.map((b) => b.slug)).size).toBe(DEBATE_BOOKS.length);
  });
});

describe("lado do aluno", () => {
  it("contestar a moção é ataque; sustentar é defesa", () => {
    expect(studentSideFor("contra")).toBe("ataque");
    expect(studentSideFor("a_favor")).toBe("defesa");
    expect(ladoAlunoFor("ataque")).toBe("contra");
    expect(ladoAlunoFor("defesa")).toBe("a_favor");
  });
});

describe("cadastro do debate", () => {
  it("nasce despublicado e com o corpo completo do PUT", () => {
    const p = debateMetaPayload(
      { mocao: "  Uma moção.  ", lado_aluno: "a_favor" },
      { book_slug: "filhos-do-sol", theme_key: "t04", bncc_codes: [" EF89LP12 ", ""] },
    );
    expect(p).toEqual({
      book_slug: "filhos-do-sol",
      theme_key: "t04",
      motion: "Uma moção.",
      student_side: "defesa",
      bncc_codes: ["EF89LP12"],
      published: false,
    });
  });

  it("acusa o que a Perfecting recusaria", () => {
    const base = debateMetaPayload({ mocao: "x", lado_aluno: "contra" }, { book_slug: "filhos-do-sol", theme_key: "t04", bncc_codes: [] });
    expect(debateMetaIssues({ ...base, book_slug: "Filhos do Sol" })).toHaveLength(1);
    expect(debateMetaIssues({ ...base, theme_key: "tema 4" })).toHaveLength(1);
    expect(debateMetaIssues({ ...base, motion: "" })).toHaveLength(1);
    expect(debateMetaIssues({ ...base, motion: "a".repeat(601) })).toHaveLength(1);
    expect(debateMetaIssues({ ...base, bncc_codes: Array(31).fill("c") })).toHaveLength(1);
  });

  it("rascunho sem livro ou sem tema é debate avulso", () => {
    expect(parseDebateMetaRef(null)).toBeNull();
    expect(parseDebateMetaRef({ book_slug: "filhos-do-sol" })).toBeNull();
    expect(parseDebateMetaRef({ book_slug: "filhos-do-sol", theme_key: "t04" })).toEqual({
      book_slug: "filhos-do-sol", theme_key: "t04", bncc_codes: [],
    });
  });

  it("lê a lista da Perfecting e descarta linha sem id ou sem lado", () => {
    const items = parseDebateMetaItems({
      items: [
        { case_setup_id: 267, organization_id: 73, book_slug: "filhos-do-sol", theme_key: "t23", motion: "m", student_side: "ataque", bncc_codes: ["A"], published: true, pair_case_setup_id: null, training_name: "T" },
        { case_setup_id: 268, student_side: "outro" },
        { student_side: "ataque" },
      ],
      total: 3,
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ case_setup_id: 267, published: true, bncc_codes: ["A"], training_name: "T" });
  });
});

describe("quadro da calibragem", () => {
  it("conta vazia: os 38 lados faltam", () => {
    const board = buildDebateBoard(book, []);
    expect(board.totals).toEqual({ themes: 19, slots: 38, no_ar: 0, em_calibragem: 0, falta: 38 });
  });

  it("separa no ar, em calibragem e falta, por lado", () => {
    const board = buildDebateBoard(book, [
      item({ case_setup_id: 267, theme_key: "t23", student_side: "ataque", published: true }),
      item({ case_setup_id: 300, theme_key: "t23", student_side: "defesa" }),
      item({ case_setup_id: 301, theme_key: "t23", student_side: "defesa", updated_at: "2026-11-28T10:00:00Z" }),
      item({ case_setup_id: 400, theme_key: "t04", student_side: "ataque", published: true }),
      item({ case_setup_id: 401, theme_key: "t04", student_side: "ataque" }),
    ]);
    const t23 = board.rows.find((r) => r.theme.key === "t23")!;
    expect(t23.slots.ataque.state).toBe("no_ar");
    expect(t23.slots.ataque.published?.case_setup_id).toBe(267);
    expect(t23.slots.defesa.state).toBe("em_calibragem");
    // A tentativa mais nova primeiro: é ela que o "Publicar" do quadro usa.
    expect(t23.slots.defesa.drafts.map((d) => d.case_setup_id)).toEqual([301, 300]);
    const t04 = board.rows.find((r) => r.theme.key === "t04")!;
    expect(t04.slots.ataque.state).toBe("no_ar");
    expect(t04.slots.ataque.drafts.map((d) => d.case_setup_id)).toEqual([401]);
    expect(board.totals).toMatchObject({ no_ar: 2, em_calibragem: 1, falta: 35 });
  });

  it("ignora outro livro e aponta tema fora do catálogo", () => {
    const board = buildDebateBoard(book, [
      item({ case_setup_id: 1, book_slug: "dom-casmurro", theme_key: "t23", published: true }),
      item({ case_setup_id: 2, theme_key: "t99" }),
    ]);
    expect(board.totals.falta).toBe(38);
    expect(board.unknown.map((i) => i.case_setup_id)).toEqual([2]);
  });
});
