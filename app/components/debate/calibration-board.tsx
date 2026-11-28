"use client";

import { useEffect, useMemo, useState } from "react";
import { addToast } from "@heroui/react";
import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { Button } from "@/app/components/ui/button";
import type { ConfirmConfig } from "@/app/components/ui/confirm-dialog";
import { isProduction } from "@/app/lib/connection-label";
import { listDebateMeta, setDebatePublished } from "@/app/lib/db";
import { perfectingRoleplayUrl } from "@/app/lib/perfecting-app";
import type { Connection } from "@/app/lib/types";
import {
  type BoardSlot,
  buildDebateBoard,
  type DebateBook,
  type DebateMetaItem,
  type DebateTheme,
  STUDENT_SIDES,
  type StudentSide,
  studentSideLabel,
} from "@/supabase/functions/_shared/debate-catalog";

interface Props {
  connection: Connection | null;
  book: DebateBook;
  /** Tema e lado que estão sendo calibrados agora na tela. */
  selected: { theme_key: string; side: StudentSide } | null;
  onPick: (theme: DebateTheme, side: StudentSide) => void;
  /** Muda quando um envio termina: o quadro relê a conta. */
  reloadKey: number;
  /** Confirmações usam o diálogo da página. */
  onConfirm: (config: ConfirmConfig) => void;
}

const STATE_STYLE: Record<BoardSlot["state"], string> = {
  no_ar: "bg-emerald-50 text-emerald-800 border-emerald-200",
  em_calibragem: "bg-amber-50 text-amber-800 border-amber-200",
  falta: "bg-slate-50 text-slate-500 border-slate-200",
};
const STATE_LABEL: Record<BoardSlot["state"], string> = {
  no_ar: "No ar",
  em_calibragem: "Em calibragem",
  falta: "Falta",
};

/**
 * Quadro da calibragem: cada tema do livro, nos dois lados do aluno, com o que a conta
 * escolhida já tem. Lê o catálogo de debates da própria conta, então mostra o mesmo
 * para qualquer pessoa da equipe, tenha ou não criado os rascunhos.
 */
export function CalibrationBoard({ connection, book, selected, onPick, reloadKey, onConfirm }: Props) {
  // Resultado da última leitura, com a chave do pedido que o gerou: enquanto a chave
  // não bate com o pedido atual, o quadro está carregando (sem setState dentro do efeito).
  const [result, setResult] = useState<{ key: string; connectionId: string; items: DebateMetaItem[] | null; error: string | null } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const connectionId = connection?.id ?? "";
  const requestKey = `${connectionId}|${book.slug}|${reloadKey}|${tick}`;

  useEffect(() => {
    if (!connectionId) return;
    let cancelled = false;
    listDebateMeta(connectionId, book.slug)
      .then((list) => {
        if (!cancelled) setResult({ key: requestKey, connectionId, items: list, error: null });
      })
      .catch((e) => {
        if (!cancelled) setResult({ key: requestKey, connectionId, items: null, error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, book.slug, requestKey]);

  // O que foi lido de outra conta nunca aparece nesta.
  const current = result && result.connectionId === connectionId ? result : null;
  const items = current?.items ?? null;
  const error = current?.error ?? null;
  const loading = Boolean(connectionId) && result?.key !== requestKey;

  const board = useMemo(() => (items ? buildDebateBoard(book, items) : null), [book, items]);
  const prod = isProduction(connection);
  const account = connection?.org_name ?? `organização ${connection?.org_id ?? ""}`;

  async function publish(item: DebateMetaItem, theme: DebateTheme, published: boolean) {
    setBusyId(item.case_setup_id);
    try {
      await setDebatePublished(connectionId, item.case_setup_id, published);
      addToast({
        title: published ? `"${theme.name}" publicado` : `"${theme.name}" saiu do ar`,
        description: `${studentSideLabel(item.student_side)} · roleplay ${item.case_setup_id}`,
        color: "success",
      });
      setTick((n) => n + 1);
    } catch (e) {
      addToast({
        title: published ? "Não foi possível publicar" : "Não foi possível tirar do ar",
        description: e instanceof Error ? e.message : String(e),
        color: "danger",
      });
    } finally {
      setBusyId(null);
    }
  }

  function askPublish(item: DebateMetaItem, theme: DebateTheme, published: boolean) {
    onConfirm({
      title: published ? `Publicar "${theme.name}"?` : `Tirar "${theme.name}" do ar?`,
      message: published ? (
        <span>
          O roleplay <b>{item.case_setup_id}</b> ({studentSideLabel(item.student_side).toLowerCase()}) passa a aparecer
          no app de Debates para os alunos de <b>{account}</b>. Publique só depois de testar a oponente numa chamada.
        </span>
      ) : (
        <span>
          O roleplay <b>{item.case_setup_id}</b> ({studentSideLabel(item.student_side).toLowerCase()}) deixa de aparecer
          no app de Debates de <b>{account}</b>. O roleplay e o histórico continuam na conta.
        </span>
      ),
      confirmLabel: published ? (prod ? "Publicar em produção" : "Publicar") : "Tirar do ar",
      tone: published ? "primary" : "danger",
      onConfirm: () => void publish(item, theme, published),
    });
  }

  if (!connection) {
    return <p className="text-sm text-slate-500">Escolha a conta acima para ver os temas e o que já está calibrado nela.</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
        {board ? (
          <>
            <span>
              <b className="text-slate-800">{board.totals.no_ar}</b> de {board.totals.slots} lados no ar
            </span>
            <span><b className="text-slate-800">{board.totals.em_calibragem}</b> em calibragem</span>
            <span><b className="text-slate-800">{board.totals.falta}</b> faltam</span>
          </>
        ) : (
          <span>{loading ? "Lendo o catálogo da conta…" : ""}</span>
        )}
        <div className="flex-1" />
        <Button variant="link" size="sm" onPress={() => setTick((n) => n + 1)} isLoading={loading}
          startContent={!loading ? <ArrowPathIcon className="w-4 h-4" /> : undefined}>
          Atualizar
        </Button>
      </div>

      {error && (
        <div className="rounded-sm bg-red-50 p-3 text-sm text-red-800">
          Não deu para ler o catálogo de debates desta conta: {error}. Dá para calibrar mesmo assim; confira depois se o
          tema já existia.
        </div>
      )}

      <div className="overflow-x-auto rounded-sm border border-slate-200">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-slate-50 text-left text-xs text-slate-500">
              <th scope="col" className="px-3 py-2 font-medium">Tema</th>
              {STUDENT_SIDES.map((side) => (
                <th key={side} scope="col" className="px-3 py-2 font-medium w-[30%]">{studentSideLabel(side)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {book.groups.map((group) => {
              const themes = book.themes.filter((t) => t.group === group.id);
              if (themes.length === 0) return null;
              return [
                <tr key={`g-${group.id}`} className="border-t border-slate-200 bg-white">
                  <th colSpan={3} scope="colgroup" className="px-3 pt-3 pb-1 text-left text-xs font-medium uppercase tracking-wide text-slate-400">
                    {group.title}
                  </th>
                </tr>,
                ...themes.map((theme) => {
                  const row = board?.rows.find((r) => r.theme.key === theme.key) ?? null;
                  return (
                    <tr key={theme.key} className="border-t border-slate-100 align-top">
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-slate-800">
                          {theme.name}
                          {theme.level === "medio" && (
                            <span className="ml-2 rounded-sm border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[11px] font-medium text-violet-700"
                              title="Só Ensino médio no app. Tema de conteúdo forte: calibre com mais cuidado.">
                              Ensino médio
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-slate-500">{theme.chapter} · {theme.pages} · <span className="font-mono">{theme.key}</span></p>
                        <p className="mt-1 text-xs text-slate-600">{theme.motion}</p>
                      </td>
                      {STUDENT_SIDES.map((side) => {
                        const slot = row?.slots[side] ?? null;
                        const state = slot?.state ?? "falta";
                        const isSelected = selected?.theme_key === theme.key && selected.side === side;
                        const item = slot?.published ?? slot?.drafts[0] ?? null;
                        return (
                          <td key={side} className={`px-3 py-2.5 ${isSelected ? "bg-blue-50/60" : ""}`}>
                            <div className="flex flex-col items-start gap-1.5">
                              <span className={`rounded-sm border px-2 py-0.5 text-xs font-medium ${board ? STATE_STYLE[state] : "bg-slate-50 text-slate-400 border-slate-200"}`}>
                                {board ? STATE_LABEL[state] : "—"}
                              </span>
                              {item && (
                                <a href={perfectingRoleplayUrl(connection.environment, item.case_setup_id)} target="_blank" rel="noreferrer"
                                  className="text-xs text-[#2E63CD] hover:underline">
                                  Roleplay {item.case_setup_id}
                                </a>
                              )}
                              {slot && slot.published && slot.drafts.length > 0 && (
                                <span className="text-xs text-slate-500">
                                  + {slot.drafts.length} em calibragem ({slot.drafts.map((d) => d.case_setup_id).join(", ")})
                                </span>
                              )}
                              {slot && !slot.published && slot.drafts.length > 1 && (
                                <span className="text-xs text-slate-500">
                                  Outras tentativas: {slot.drafts.slice(1).map((d) => d.case_setup_id).join(", ")}
                                </span>
                              )}
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                <button type="button" className="text-xs font-medium text-[#2E63CD] hover:underline"
                                  onClick={() => onPick(theme, side)}>
                                  {isSelected ? "Calibrando agora" : state === "falta" ? "Calibrar" : "Calibrar de novo"}
                                </button>
                                {slot?.state === "em_calibragem" && slot.drafts[0] && (
                                  <button type="button" className="text-xs font-medium text-emerald-700 hover:underline disabled:opacity-50"
                                    disabled={busyId != null} onClick={() => askPublish(slot.drafts[0], theme, true)}>
                                    Publicar
                                  </button>
                                )}
                                {slot?.published && (
                                  <button type="button" className="text-xs font-medium text-slate-500 hover:underline disabled:opacity-50"
                                    disabled={busyId != null} onClick={() => askPublish(slot.published!, theme, false)}>
                                    Tirar do ar
                                  </button>
                                )}
                              </div>
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                }),
              ];
            })}
          </tbody>
        </table>
      </div>

      {board && board.unknown.length > 0 && (
        <p className="text-xs text-amber-800">
          A conta tem {board.unknown.length} cadastro(s) deste livro com tema fora do catálogo:{" "}
          {board.unknown.map((i) => `${i.theme_key} (roleplay ${i.case_setup_id})`).join(", ")}. Eles não aparecem no app.
        </p>
      )}
    </div>
  );
}
