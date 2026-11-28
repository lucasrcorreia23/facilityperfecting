import { beforeEach, describe, expect, it, vi } from "vitest";
import { type DebateMetaDeps, runDebateMetaAction } from "./debate-meta-actions.ts";

const ORG = 73;

/** Linha como o `GET /superadmin/debates/meta` devolve. */
const row = (over: Record<string, unknown> = {}) => ({
  case_setup_id: 310,
  organization_id: ORG,
  book_slug: "filhos-do-sol",
  theme_key: "t25",
  motion: "Quem culpa os outros pelos próprios fracassos não consegue melhorar.",
  student_side: "ataque",
  bncc_codes: ["EF89LP12", "EF69LP44"],
  published: false,
  pair_case_setup_id: null,
  training_name: "Terceirização da culpa · contesta",
  updated_at: "2026-11-20T12:00:00Z",
  ...over,
});

const PAYLOAD = {
  book_slug: "filhos-do-sol",
  theme_key: "t25",
  motion: "Quem culpa os outros pelos próprios fracassos não consegue melhorar.",
  student_side: "ataque",
  bncc_codes: ["EF89LP12"],
};

let deps: { [K in keyof DebateMetaDeps]: ReturnType<typeof vi.fn<DebateMetaDeps[K]>> };

beforeEach(() => {
  deps = {
    listDebateMeta: vi.fn<DebateMetaDeps["listDebateMeta"]>().mockResolvedValue([row()]),
    putDebateMeta: vi.fn<DebateMetaDeps["putDebateMeta"]>().mockImplementation(async (caseSetupId, payload) =>
      row({ ...payload, case_setup_id: caseSetupId })
    ),
    listOwnCaseSetups: vi.fn<DebateMetaDeps["listOwnCaseSetups"]>().mockResolvedValue([{ id: 310 }, { id: 311 }]),
  };
});

describe("list", () => {
  it("lê os cadastros da organização da conexão, de todos os livros", async () => {
    const res = await runDebateMetaAction("list", { organizationId: 999 }, ORG, deps);

    expect(deps.listDebateMeta).toHaveBeenCalledTimes(1);
    expect(deps.listDebateMeta).toHaveBeenCalledWith({ organizationId: ORG, bookSlug: null });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, items: [row()] });
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
    expect(deps.listOwnCaseSetups).not.toHaveBeenCalled();
  });

  it("filtra por livro quando `bookSlug` vem", async () => {
    await runDebateMetaAction("list", { bookSlug: "filhos-do-sol" }, ORG, deps);
    expect(deps.listDebateMeta).toHaveBeenCalledWith({ organizationId: ORG, bookSlug: "filhos-do-sol" });
  });

  it.each([[""], [42], [null]])("`bookSlug` %j vale como sem filtro", async (bookSlug) => {
    await runDebateMetaAction("list", { bookSlug }, ORG, deps);
    expect(deps.listDebateMeta).toHaveBeenCalledWith({ organizationId: ORG, bookSlug: null });
  });

  it("aceita a resposta embrulhada em `items` e descarta linha sem lado válido", async () => {
    deps.listDebateMeta.mockResolvedValue({ items: [row(), row({ case_setup_id: 311, student_side: "neutro" })] });
    const res = await runDebateMetaAction("list", {}, ORG, deps);
    expect((res.body as { items: unknown[] }).items).toEqual([row()]);
  });
});

describe("roleplay inválido", () => {
  it.each([
    ["set_published", undefined],
    ["set_published", 0],
    ["register", -3],
    ["register", 1.5],
    ["register", "abc"],
    ["qualquer", null],
  ])("%s com caseSetupId %j: 400 sem tocar na conta", async (action, caseSetupId) => {
    const res = await runDebateMetaAction(action, { caseSetupId, published: true, payload: PAYLOAD }, ORG, deps);
    expect(res).toEqual({ status: 400, body: { ok: false, error: "roleplay inválido" } });
    expect(deps.listDebateMeta).not.toHaveBeenCalled();
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
    expect(deps.listOwnCaseSetups).not.toHaveBeenCalled();
  });

  it("ação desconhecida: 400", async () => {
    const res = await runDebateMetaAction("apagar", { caseSetupId: 310 }, ORG, deps);
    expect(res).toEqual({ status: 400, body: { ok: false, error: "ação desconhecida: apagar" } });
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
  });
});

describe("set_published", () => {
  it.each([[true], [false]])("relê o cadastro e manda o corpo inteiro, só com `published` = %j", async (published) => {
    deps.listDebateMeta.mockResolvedValue([row({ case_setup_id: 309, theme_key: "t01" }), row({ published: !published })]);
    const res = await runDebateMetaAction(
      "set_published",
      // O que vier da tela além do id e do sim/não é ignorado.
      { caseSetupId: 310, published, payload: { motion: "outra" }, bookSlug: "outro-livro" },
      ORG,
      deps,
    );

    // Sem filtro de livro: o cadastro é achado pelo id, em qualquer livro da conta.
    expect(deps.listDebateMeta).toHaveBeenCalledWith({ organizationId: ORG });
    expect(deps.putDebateMeta).toHaveBeenCalledTimes(1);
    expect(deps.putDebateMeta).toHaveBeenCalledWith(310, {
      book_slug: "filhos-do-sol",
      theme_key: "t25",
      motion: "Quem culpa os outros pelos próprios fracassos não consegue melhorar.",
      student_side: "ataque",
      bncc_codes: ["EF89LP12", "EF69LP44"],
      published,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, item: row({ published }) });
    expect(deps.listOwnCaseSetups).not.toHaveBeenCalled();
  });

  it("aceita o id como texto numérico", async () => {
    await runDebateMetaAction("set_published", { caseSetupId: "310", published: true }, ORG, deps);
    expect(deps.putDebateMeta).toHaveBeenCalledWith(310, expect.objectContaining({ published: true }));
  });

  it("roleplay sem cadastro nesta conta: 404 e nenhum PUT", async () => {
    const res = await runDebateMetaAction("set_published", { caseSetupId: 999, published: true }, ORG, deps);
    expect(res).toEqual({
      status: 404,
      body: { ok: false, error: "o roleplay 999 não tem cadastro de debate nesta conta" },
    });
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
  });

  it.each([[undefined], ["true"], [1], [null]])("`published` %j: 400 antes de ler a conta", async (published) => {
    const res = await runDebateMetaAction("set_published", { caseSetupId: 310, published }, ORG, deps);
    expect(res).toEqual({ status: 400, body: { ok: false, error: "diga se publica ou despublica" } });
    expect(deps.listDebateMeta).not.toHaveBeenCalled();
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
  });

  it("resposta do PUT sem o cadastro: `item` nulo, sem erro", async () => {
    deps.putDebateMeta.mockResolvedValue(null);
    const res = await runDebateMetaAction("set_published", { caseSetupId: 310, published: true }, ORG, deps);
    expect(res).toEqual({ status: 200, body: { ok: true, item: null } });
  });

  it("recusa da Perfecting ao publicar sobe para quem chama", async () => {
    deps.putDebateMeta.mockRejectedValue(new Error("409"));
    await expect(runDebateMetaAction("set_published", { caseSetupId: 310, published: true }, ORG, deps)).rejects.toThrow("409");
  });
});

describe("register", () => {
  it("grava o cadastro despublicado de um roleplay da conta", async () => {
    const res = await runDebateMetaAction(
      "register",
      { caseSetupId: 311, payload: { ...PAYLOAD, book_slug: " filhos-do-sol ", student_side: "defesa", bncc_codes: [" EF89LP12 ", "", null] } },
      ORG,
      deps,
    );

    expect(deps.listOwnCaseSetups).toHaveBeenCalledTimes(1);
    expect(deps.putDebateMeta).toHaveBeenCalledTimes(1);
    expect(deps.putDebateMeta).toHaveBeenCalledWith(311, {
      book_slug: "filhos-do-sol",
      theme_key: "t25",
      motion: PAYLOAD.motion,
      student_side: "defesa",
      bncc_codes: ["EF89LP12"],
      published: false,
    });
    expect(res.status).toBe(200);
    expect((res.body as { item: { case_setup_id: number } }).item.case_setup_id).toBe(311);
    // Não precisa ler o catálogo para registrar.
    expect(deps.listDebateMeta).not.toHaveBeenCalled();
  });

  it("nunca publica, mesmo que a tela peça", async () => {
    await runDebateMetaAction(
      "register",
      { caseSetupId: 310, published: true, payload: { ...PAYLOAD, published: true } },
      ORG,
      deps,
    );
    expect(deps.putDebateMeta.mock.calls[0][1].published).toBe(false);
  });

  it("roleplay de outra conta: 404 antes de qualquer PUT", async () => {
    const order: string[] = [];
    deps.listOwnCaseSetups.mockImplementation(async () => {
      order.push("own");
      return [{ id: 310 }];
    });
    deps.putDebateMeta.mockImplementation(async () => {
      order.push("put");
      return null;
    });
    const res = await runDebateMetaAction("register", { caseSetupId: 777, payload: PAYLOAD }, ORG, deps);

    expect(res).toEqual({
      status: 404,
      body: { ok: false, error: "o roleplay 777 não é desta conta: nada foi gravado" },
    });
    expect(order).toEqual(["own"]);
  });

  it("a conferência de dono vem antes do PUT também quando o roleplay é da conta", async () => {
    const order: string[] = [];
    deps.listOwnCaseSetups.mockImplementation(async () => {
      order.push("own");
      return [{ id: "310" }];
    });
    deps.putDebateMeta.mockImplementation(async () => {
      order.push("put");
      return null;
    });
    await runDebateMetaAction("register", { caseSetupId: 310, payload: PAYLOAD }, ORG, deps);
    expect(order).toEqual(["own", "put"]);
  });

  it("falha ao conferir o dono sobe e nada é gravado", async () => {
    deps.listOwnCaseSetups.mockRejectedValue(new Error("conexão sem gestor-alvo"));
    await expect(runDebateMetaAction("register", { caseSetupId: 310, payload: PAYLOAD }, ORG, deps)).rejects.toThrow("gestor-alvo");
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
  });

  it.each([[undefined], ["contra"], ["a_favor"], ["Ataque"], [""]])(
    "lado %j: 400 sem entrar na conta",
    async (student_side) => {
      const res = await runDebateMetaAction("register", { caseSetupId: 310, payload: { ...PAYLOAD, student_side } }, ORG, deps);
      expect(res).toEqual({ status: 400, body: { ok: false, error: "lado do aluno inválido" } });
      expect(deps.listOwnCaseSetups).not.toHaveBeenCalled();
      expect(deps.putDebateMeta).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["tema com espaço", { theme_key: "t 25" }, "tema com identificador inválido"],
    ["livro vazio", { book_slug: "" }, "livro com identificador inválido"],
    ["sem moção", { motion: "   " }, "a moção precisa ter de 1 a 600 caracteres"],
    ["moção longa", { motion: "x".repeat(601) }, "a moção precisa ter de 1 a 600 caracteres"],
    ["31 códigos", { bncc_codes: Array.from({ length: 31 }, (_, i) => `EF${i}`) }, "no máximo 30 códigos da BNCC"],
  ])("%s: 422 com a lista, sem entrar na conta", async (_name, over, issue) => {
    const res = await runDebateMetaAction("register", { caseSetupId: 310, payload: { ...PAYLOAD, ...over } }, ORG, deps);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ ok: false, error: { message: "cadastro inválido" } });
    expect((res.body as { error: { issues: string[] } }).error.issues).toContain(issue);
    expect(deps.listOwnCaseSetups).not.toHaveBeenCalled();
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
  });

  it("sem `payload`: 400 (lado ausente)", async () => {
    const res = await runDebateMetaAction("register", { caseSetupId: 310 }, ORG, deps);
    expect(res.status).toBe(400);
    expect(deps.putDebateMeta).not.toHaveBeenCalled();
  });
});
