// @permission-scope reports.custom, prototyping.report
import { cellText, isNumeric, periodText, totalText, type ReportBlock } from '../../lib/reports'

/** Draws report blocks (the same blocks as the weekly summary email). Each block is a print section. */
export default function ReportView({ blocks }: { blocks: ReportBlock[] }) {
  return (
    <div className="space-y-4">
      {blocks.map((b) => (
        <section key={b.key} data-print-section={b.title} className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 md:p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold">{b.title}</h2>
            <span className="text-xs text-slate-500">
              {b.group} · {periodText(b.from, b.to)}
            </span>
          </div>
          {b.denied ? (
            <p className="text-sm text-slate-500">You do not have access to this part.</p>
          ) : (
            <div className="space-y-4">
              {!!b.summary?.length && (
                <dl className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))]">
                  {b.summary.map((s) => (
                    <div key={s.label} className="rounded-md bg-slate-50 p-2">
                      <dt className="text-xs text-slate-500">{s.label}</dt>
                      <dd className={`text-lg font-semibold tabular-nums ${s.type === 'money' && Number(s.value) < 0 ? 'text-red-700' : ''}`}>{cellText(s.value, s.type)}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {(b.tables ?? []).map((t) => (
                <div key={t.title} className="min-w-0">
                  <h3 className="mb-1 text-sm font-medium text-slate-700">{t.title}</h3>
                  {t.rows.length === 0 ? (
                    <p className="text-sm text-slate-500">{t.empty}</p>
                  ) : (
                    <div className="max-h-[32rem] overflow-auto rounded-md border border-slate-100">
                      <table className="w-full text-left text-sm">
                        <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500">
                          <tr>
                            {t.columns.map((c) => (
                              <th key={c.label} className={`px-2 py-1.5 font-medium ${isNumeric(c.type) ? 'text-right' : ''}`}>
                                {c.label}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {t.rows.map((r, i) => (
                            <tr key={i}>
                              {r.map((v, j) => {
                                const type = t.columns[j]?.type ?? 'text'
                                return (
                                  <td key={j} className={`px-2 py-1 ${isNumeric(type) ? 'text-right tabular-nums' : ''} ${type === 'money' && Number(v) < 0 ? 'text-red-700' : ''}`}>
                                    {cellText(v, type)}
                                  </td>
                                )
                              })}
                            </tr>
                          ))}
                        </tbody>
                        {t.total && (
                          <tfoot className="border-t border-slate-300 font-semibold">
                            <tr>
                              {t.columns.map((c, j) => (
                                <td key={c.label} className={`px-2 py-1 ${isNumeric(c.type) ? 'text-right tabular-nums' : ''}`}>
                                  {j > 0 && t.total?.[j] == null ? '' : totalText(t, j)}
                                </td>
                              ))}
                            </tr>
                          </tfoot>
                        )}
                      </table>
                    </div>
                  )}
                </div>
              ))}
              {(b.texts ?? []).map((x, xi) => (
                <div key={`${x.title}-${xi}`} className="min-w-0 rounded-md border border-slate-100 p-3">
                  <h3 className="text-sm font-medium text-slate-800">{x.title}</h3>
                  {x.items.length === 0 ? (
                    <p className="mt-1 text-sm text-slate-500">Nothing written yet.</p>
                  ) : (
                    <dl className="mt-2 space-y-2">
                      {x.items.map((i) => (
                        <div key={i.label}>
                          <dt className="text-xs font-medium text-slate-500">{i.label}</dt>
                          <dd className="text-sm break-words whitespace-pre-line">{i.text}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </div>
              ))}
              {(b.notes ?? []).map((n) => (
                <p key={n} className="text-xs text-slate-500">
                  {n}
                </p>
              ))}
            </div>
          )}
        </section>
      ))}
    </div>
  )
}
