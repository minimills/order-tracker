import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import Can from "../components/Can";
import ChangeTypeDialog from "../components/contacts/ChangeTypeDialog";
import ContactImportDialog from "../components/contacts/ContactImportDialog";
import DuplicatesDialog from "../components/contacts/DuplicatesDialog";
import MergeDialog from "../components/contacts/MergeDialog";
import Icon from "../components/Icon";
import PrintButton from "../components/print/PrintButton";
import {
  buttonClass,
  inputClass,
  narrowInputClass,
  secondaryButtonClass,
} from "../components/form";
import { askText, confirmAction } from "../lib/confirm";
import { EXPORT_HEADER, exportRow, initials } from "../lib/contactRules";
import {
  activeFilterCount,
  companyNameIndex,
  EMPTY_STATE,
  filterContacts,
  filterParams,
  FILTER_KEYS,
  GROUPS,
  groupContacts,
  likelyCompanyReason,
  pageInfo,
  pageRows,
  pageText,
  readListState,
  SORTS,
  sortContacts,
  writeListState,
  type GroupKey,
  type ListState,
  type PageInfo,
  type SortKey,
  type YesNo,
} from "../lib/contactList";
import {
  loadContacts,
  tagStyle,
  useContactTags,
  type Contact,
} from "../lib/contacts";
import { countryFlag } from "../lib/country";
import { downloadCsv, downloadXlsx } from "../lib/csv";
import { showDate, todayISO } from "../lib/dates";
import { friendlyError } from "../lib/format";
import { usePermissions } from "../lib/permissions";
import { supabase } from "../lib/supabase";
import { ACTION } from "../lib/wording";
import SearchSelect from "../components/SearchSelect";
import { liveNewClass, useLiveReload, useLiveVersion } from "../lib/live";

const VIEW_KEY = "bmm.contacts.view";
const SELECTED_KEY = "bmm.contacts.selected";

function readView(): "cards" | "list" {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "cards";
  } catch {
    return "cards";
  }
}
function readSelected(): Set<string> {
  try {
    return new Set(
      JSON.parse(sessionStorage.getItem(SELECTED_KEY) ?? "[]") as string[],
    );
  } catch {
    return new Set();
  }
}

/** The round badge: a building for companies, initials for people. */
/* @rendered-inside-can */
export function ContactAvatar({
  c,
  size = "md",
}: {
  c: Pick<Contact, "name" | "is_company">;
  size?: "md" | "lg";
}) {
  const box = size === "lg" ? "h-16 w-16 text-xl" : "h-11 w-11 text-sm";
  return (
    <span
      className={`flex shrink-0 items-center justify-center rounded-full font-semibold ${box} ${c.is_company ? "bg-slate-200 text-slate-700" : "bg-blue-100 text-blue-800"}`}
      aria-hidden="true"
    >
      {c.is_company ? (
        <Icon
          name="building"
          className={size === "lg" ? "h-7 w-7" : "h-5 w-5"}
        />
      ) : (
        initials(c.name)
      )}
    </span>
  );
}

type SavedFilter = {
  id: string;
  name: string;
  params: string;
  is_default: boolean;
};
type Owner = { email: string; name: string };

/** Previous / Next pages: "1–50 of 812" with first and last page (like Odoo). */
/* @rendered-inside-can */
function Pager({
  info,
  onPage,
  label,
}: {
  info: PageInfo;
  onPage: (page: number) => void;
  label: string;
}) {
  const btn =
    "rounded border border-slate-300 bg-white px-2 py-1 text-sm disabled:opacity-40";
  return (
    <nav
      className="flex items-center gap-1 text-sm print:hidden"
      aria-label={label}
    >
      <span className="mr-1 whitespace-nowrap tabular-nums text-slate-700">
        {pageText(info)}
      </span>
      <button
        type="button"
        className={btn}
        aria-label="First page"
        disabled={info.page <= 1}
        onClick={() => onPage(1)}
      >
        «
      </button>
      <button
        type="button"
        className={btn}
        aria-label="Previous page"
        disabled={info.page <= 1}
        onClick={() => onPage(info.page - 1)}
      >
        ‹ Previous
      </button>
      <button
        type="button"
        className={btn}
        aria-label="Next page"
        disabled={info.page >= info.pages}
        onClick={() => onPage(info.page + 1)}
      >
        Next ›
      </button>
      <button
        type="button"
        className={btn}
        aria-label="Last page"
        disabled={info.page >= info.pages}
        onClick={() => onPage(info.pages)}
      >
        »
      </button>
    </nav>
  );
}

/** Contacts: companies and people, as cards or a list, in pages of 50 (laid out like Odoo's Contacts app). */
export default function ContactsPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { can } = usePermissions();
  const [all, setAll] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setViewState] = useState<"cards" | "list">(() =>
    params.get("view") === "list"
      ? "list"
      : params.get("view") === "cards"
        ? "cards"
        : readView(),
  );
  const [selected, setSelectedState] = useState<Set<string>>(readSelected);
  const [dialog, setDialog] = useState<
    null | "import" | "duplicates" | { merge: Contact[] } | { type: boolean }
  >(null);
  const [showFilters, setShowFilters] = useState(false);
  const [favMenu, setFavMenu] = useState(false);
  const [saved, setSaved] = useState<SavedFilter[]>([]);
  const [owners, setOwners] = useState<Owner[]>([]);
  const [groupPages, setGroupPages] = useState<Record<string, number>>({});
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const { tags } = useContactTags();
  const tagColour = useMemo(
    () => new Map(tags.map((t) => [t.value, t.colour])),
    [tags],
  );

  const st = useMemo(() => readListState(params), [params]);
  const setState = (change: Partial<ListState>, keepPage = false) => {
    const next = {
      ...st,
      ...change,
      page: keepPage ? (change.page ?? st.page) : 1,
    };
    setParams(writeListState(next, params), { replace: true });
    if (!keepPage) setGroupPages({});
  };
  const setView = (v: "cards" | "list") => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* private window */
    }
    const p = new URLSearchParams(params);
    p.set("view", v);
    setParams(p, { replace: true });
  };
  const setSelected = (next: Set<string>) => {
    setSelectedState(next);
    try {
      sessionStorage.setItem(SELECTED_KEY, JSON.stringify([...next]));
    } catch {
      /* private window */
    }
  };

  const load = useCallback(async () => {
    const r = await loadContacts();
    setAll(r.data);
    setError(r.error);
    setLoading(false);
  }, []);
  useLiveReload(["contact_list"], load);
  useEffect(() => {
    // load() only sets state after the database answers.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  // Saved favourite filters (own) and the people who can own a contact.
  const favVersion = useLiveVersion(["contact_saved_filters"]);
  const canFav = can("contacts.favourites", "edit");
  const applied = useRef(false);
  useEffect(() => {
    if (!supabase || !canFav) return;
    let live = true;
    supabase
      .from("contact_saved_filters")
      .select("id, name, params, is_default")
      .order("name")
      .then(({ data }) => {
        if (!live) return;
        const list = (data as SavedFilter[] | null) ?? [];
        setSaved(list);
        // The default favourite applies when the page opens without filters of its own.
        if (!applied.current) {
          applied.current = true;
          const def = list.find((f) => f.is_default);
          if (
            def &&
            !FILTER_KEYS.some((k) => params.has(k)) &&
            !params.has("page")
          ) {
            const p = new URLSearchParams(def.params);
            if (params.get("view")) p.set("view", params.get("view")!);
            setParams(p, { replace: true });
          }
        }
      });
    return () => {
      live = false;
    };
    // params is read only for the first default; reloading on every filter change is not wanted.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [canFav, favVersion]);
  useEffect(() => {
    if (!supabase || !can("contacts.owner")) return;
    supabase
      .rpc("contact_owner_choices")
      .then(({ data }) => setOwners((data as Owner[] | null) ?? []));
  }, [can]);

  const index = useMemo(() => companyNameIndex(all), [all]);
  const rows = useMemo(() => {
    const filtered = sortContacts(
      filterContacts(all, st, index),
      st.sort,
      st.dir,
    ) as Contact[];
    // A contact someone else just added shows at the top while it glows (liveNewClass).
    return [...filtered].sort(
      (a, b) =>
        Number(Boolean(liveNewClass("customers", b.id))) -
        Number(Boolean(liveNewClass("customers", a.id))),
    );
  }, [all, st, index]);
  const groups = useMemo(() => groupContacts(rows, st.group), [rows, st.group]);
  const info = pageInfo(rows.length, st.page);
  const pageList = pageRows(rows, info) as Contact[];
  const byId = useMemo(() => new Map(all.map((c) => [c.id, c])), [all]);
  const chosen = useMemo(
    () =>
      [...selected].map((id) => byId.get(id)).filter((c): c is Contact => !!c),
    [selected, byId],
  );

  const countries = useMemo(
    () =>
      [
        ...new Set(
          all.map((c) => c.country).filter((c): c is string => Boolean(c)),
        ),
      ].sort(),
    [all],
  );
  const states = useMemo(
    () =>
      [
        ...new Set(
          all
            .filter((c) => !st.country || c.country === st.country)
            .map((c) => c.state_province)
            .filter((c): c is string => Boolean(c)),
        ),
      ].sort(),
    [all, st.country],
  );
  const filterCount = activeFilterCount(st);
  const canSelect = can("contacts.select");

  async function exportRows(kind: "csv" | "xlsx") {
    const list = chosen.length ? chosen : rows;
    const data = list.map((c) => exportRow(c));
    const name = `contacts-${todayISO()}`;
    if (kind === "csv") downloadCsv(`${name}.csv`, EXPORT_HEADER, data);
    else await downloadXlsx(`${name}.xlsx`, "Contacts", EXPORT_HEADER, data);
  }

  async function archiveSelected(on: boolean) {
    if (!supabase || chosen.length === 0) return;
    if (
      on &&
      !(await confirmAction(
        `Archive ${chosen.length} ${chosen.length === 1 ? "contact" : "contacts"}? They can be restored later.`,
        { confirmLabel: ACTION.archive, danger: true },
      ))
    )
      return;
    for (const c of chosen) {
      const { error: e } = await supabase.rpc("archive_contact", {
        p_id: c.id,
        p_archived: on,
      });
      if (e) return toast.error(friendlyError(e));
    }
    toast.success(on ? "Contacts archived." : "Contacts restored.");
    setSelected(new Set());
    void load();
  }

  async function saveFavourite() {
    if (!supabase) return;
    const name = await askText("Name of this favourite filter", {
      label: "Name",
      confirmLabel: "Save Favourite",
    });
    if (!name?.trim()) return;
    const { data: me } = await supabase.auth.getUser();
    const { error: e } = await supabase
      .from("contact_saved_filters")
      .insert({
        name: name.trim(),
        params: filterParams(params),
        user_email: (me.user?.email ?? "").toLowerCase(),
      });
    if (e) return toast.error(friendlyError(e));
    toast.success("Favourite saved.");
    setFavMenu(false);
  }
  async function makeDefault(f: SavedFilter) {
    if (!supabase) return;
    await supabase
      .from("contact_saved_filters")
      .update({ is_default: false })
      .eq("is_default", true);
    const { error: e } = await supabase
      .from("contact_saved_filters")
      .update({ is_default: !f.is_default })
      .eq("id", f.id);
    if (e) toast.error(friendlyError(e));
    else
      toast.success(
        f.is_default
          ? "No favourite opens by default now."
          : `“${f.name}” now opens by default.`,
      );
  }
  async function removeFavourite(f: SavedFilter) {
    if (
      !supabase ||
      !(await confirmAction(`Remove the favourite “${f.name}”?`, {
        confirmLabel: ACTION.remove,
        danger: true,
      }))
    )
      return;
    const { error: e } = await supabase
      .from("contact_saved_filters")
      .delete()
      .eq("id", f.id);
    if (e) toast.error(friendlyError(e));
  }
  function applyFavourite(f: SavedFilter) {
    const p = new URLSearchParams(f.params);
    if (params.get("view")) p.set("view", params.get("view")!);
    setParams(p, { replace: true });
    setFavMenu(false);
    setGroupPages({});
  }

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    setSelected(next);
  };
  const onPage =
    pageList.length > 0 && pageList.every((r) => selected.has(r.id));

  /* @rendered-inside-can */ const tagChips = (c: Contact) =>
    c.tags.length > 0 && (
      <span className="mt-1 flex flex-wrap gap-1">
        {c.tags.map((t) => (
          <span
            key={t}
            className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[0.6875rem]"
            style={tagStyle(tagColour.get(t))}
          >
            {t}
          </span>
        ))}
      </span>
    );
  const checkbox = (c: Contact, className = "") => (
    <Can permission="contacts.select">
      <input
        type="checkbox"
        className={className}
        aria-label={`${ACTION.select} ${c.name}`}
        checked={selected.has(c.id)}
        onChange={(e) => toggle(c.id, e.target.checked)}
      />
    </Can>
  );
  /* @rendered-inside-can */ const likelyNote = (c: Contact) => {
    if (!st.likely) return null;
    const why = likelyCompanyReason(c, index);
    return (
      why && <span className="mt-0.5 block text-xs text-amber-800">{why}</span>
    );
  };

  // Drawn inside the page's <Can permission="contacts"> below.
  /* @rendered-inside-can */ const cards = (list: Contact[]) => (
    <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,17rem),1fr))]">
      {list.map((c) => (
        <li
          key={c.id}
          className={`relative min-w-0 rounded-lg ${liveNewClass("customers", c.id)}`}
        >
          <Link
            to={`/contacts/${c.id}`}
            className="flex h-full gap-3 rounded-lg border border-slate-200 bg-white p-3 hover:border-slate-400"
          >
            <ContactAvatar c={c} />
            <span className="min-w-0 flex-1 text-sm">
              <span className="block truncate pr-5 font-semibold">
                {c.name}
              </span>
              {likelyNote(c)}
              {!c.is_company && (c.job_title || c.parent_name || c.company) && (
                <span className="block truncate text-slate-600">
                  {[c.job_title, c.parent_name ?? c.company]
                    .filter(Boolean)
                    .join(" at ")}
                </span>
              )}
              {c.is_company && c.people_count > 0 && (
                <span className="block text-slate-600">
                  {c.people_count} {c.people_count === 1 ? "person" : "people"}
                </span>
              )}
              {c.emails[0] && (
                <span className="block truncate text-slate-600">
                  {c.emails[0]}
                </span>
              )}
              {c.phones[0] && (
                <span className="block truncate text-slate-600">
                  {c.phones[0].number}
                </span>
              )}
              {c.country && (
                <span className="block truncate text-slate-600">
                  {countryFlag(c.country)}{" "}
                  {[c.state_province, c.country].filter(Boolean).join(", ")}
                </span>
              )}
              {tagChips(c)}
            </span>
          </Link>
          {checkbox(c, "absolute top-2 right-2 print:hidden")}
        </li>
      ))}
    </ul>
  );

  /* @rendered-inside-can */ const sortHeader = (
    key: SortKey,
    label: string,
    className = "",
  ) => (
    <th
      className={`px-3 py-2 font-medium ${className}`}
      aria-sort={
        st.sort === key
          ? st.dir === "asc"
            ? "ascending"
            : "descending"
          : "none"
      }
    >
      <Can permission="contacts.views" fallback={<>{label}</>}>
        <button
          type="button"
          className="inline-flex items-center gap-1 hover:text-slate-900"
          onClick={() =>
            setState({
              sort: key,
              dir: st.sort === key && st.dir === "asc" ? "desc" : "asc",
            })
          }
        >
          {label}
          {st.sort === key && (
            <span aria-hidden="true">{st.dir === "asc" ? "▲" : "▼"}</span>
          )}
        </button>
      </Can>
    </th>
  );
  /* @rendered-inside-can */ const table = (list: Contact[]) => (
    <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
      <table className="w-full min-w-[56rem] text-left text-sm">
        <thead className="text-xs text-slate-500">
          <tr>
            <th className="px-3 py-2">
              <Can permission="contacts.select">
                <input
                  type="checkbox"
                  aria-label="Select all on this page"
                  checked={
                    list.length > 0 && list.every((r) => selected.has(r.id))
                  }
                  onChange={(e) => {
                    const next = new Set(selected);
                    for (const r of list) {
                      if (e.target.checked) next.add(r.id);
                      else next.delete(r.id);
                    }
                    setSelected(next);
                  }}
                />
              </Can>
            </th>
            {sortHeader("name", "Name")}
            <th className="px-3 py-2 font-medium">Company</th>
            <th className="px-3 py-2 font-medium">Email</th>
            <th className="px-3 py-2 font-medium">Phone</th>
            {sortHeader("country", "Country")}
            <th className="px-3 py-2 font-medium">Tags</th>
            <Can permission="contacts.owner">
              <th className="px-3 py-2 font-medium">Owner</th>
            </Can>
            {sortHeader("updated", "Updated")}
            {sortHeader("orders", "Orders", "text-right")}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {list.map((c) => (
            <tr
              key={c.id}
              className={`cursor-pointer hover:bg-slate-50 ${liveNewClass("customers", c.id)}`}
              onClick={() => navigate(`/contacts/${c.id}`)}
            >
              <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
                {checkbox(c)}
              </td>
              <td className="px-3 py-1.5 font-medium">
                {c.is_company && (
                  <Icon
                    name="building"
                    className="mr-1 inline h-3.5 w-3.5 align-[-0.125em] text-slate-500"
                  />
                )}
                <Link
                  to={`/contacts/${c.id}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  {c.name}
                </Link>
                {!c.is_company && c.job_title && (
                  <span className="block text-xs font-normal text-slate-500">
                    {c.job_title}
                  </span>
                )}
                {likelyNote(c)}
              </td>
              <td className="px-3 py-1.5">
                {c.is_company ? "" : (c.parent_name ?? c.company ?? "")}
              </td>
              <td className="max-w-[14rem] truncate px-3 py-1.5">
                {c.emails.join(", ")}
              </td>
              <td className="whitespace-nowrap px-3 py-1.5">
                {c.phones[0]?.number}
              </td>
              <td className="px-3 py-1.5">
                {countryFlag(c.country)}{" "}
                {[c.state_province, c.country].filter(Boolean).join(", ")}
              </td>
              <td className="px-3 py-1.5">{tagChips(c)}</td>
              <Can permission="contacts.owner">
                <td className="px-3 py-1.5">{c.owner_name}</td>
              </Can>
              <td className="whitespace-nowrap px-3 py-1.5 text-slate-600">
                {showDate(c.updated_at.slice(0, 10), "MMM d, yyyy")}
              </td>
              <td className="px-3 py-1.5 text-right tabular-nums">
                {c.order_count || ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  const body = (list: Contact[]) =>
    view === "cards" ? cards(list) : table(list);

  /* @rendered-inside-can */ const yesNoSelect = (
    label: string,
    value: YesNo,
    onChange: (v: YesNo) => void,
  ) => (
    <SearchSelect
      aria-label={label}
      className={narrowInputClass}
      value={value}
      onChange={(e) => onChange(e.target.value as YesNo)}
    >
      <option value="">{label}: any</option>
      <option value="yes">{label}: yes</option>
      <option value="no">{label}: none</option>
    </SearchSelect>
  );
  /* @rendered-inside-can */ const dateRange = (
    label: string,
    from: string,
    to: string,
    onFrom: (v: string) => void,
    onTo: (v: string) => void,
  ): ReactNode => (
    <fieldset className="flex flex-wrap items-center gap-1.5 text-sm">
      <legend className="sr-only">{label}</legend>
      <span className="text-slate-600">{label}</span>
      <input
        type="date"
        aria-label={`${label} from`}
        className={narrowInputClass}
        value={from}
        onChange={(e) => onFrom(e.target.value)}
      />
      <span className="text-slate-500">to</span>
      <input
        type="date"
        aria-label={`${label} to`}
        className={narrowInputClass}
        value={to}
        onChange={(e) => onTo(e.target.value)}
      />
    </fieldset>
  );

  return (
    <Can permission="contacts">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-2xl font-semibold">Contacts</h1>
          <Can permission="contacts.print">
            <PrintButton
              title="Contacts"
              subtitle={`${pageText(info)} contacts`}
            />
          </Can>
          <div className="ml-auto flex flex-wrap gap-2">
            <Can permission="contacts.create" level="edit">
              <Link
                to="/contacts/new"
                className={`${buttonClass} inline-flex items-center gap-1.5`}
              >
                <Icon name="plus" className="h-4 w-4" /> Create
              </Link>
            </Can>
            <Can permission="contacts.import" level="edit">
              <button
                type="button"
                className={secondaryButtonClass}
                onClick={() => setDialog("import")}
              >
                Import
              </button>
            </Can>
            <Can permission="contacts.merge" level="edit">
              <button
                type="button"
                className={secondaryButtonClass}
                onClick={() => setDialog("duplicates")}
              >
                Find Duplicates
              </button>
            </Can>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <Can permission="contacts.filters">
            <input
              type="search"
              aria-label="Search contacts"
              placeholder="Search name, company, email, phone, city, tag…"
              className={`${inputClass} min-w-0 flex-1 basis-60`}
              value={st.q}
              onChange={(e) => setState({ q: e.target.value })}
            />
            <button
              type="button"
              className={secondaryButtonClass}
              aria-expanded={showFilters}
              onClick={() => setShowFilters(!showFilters)}
            >
              {showFilters ? "▾" : "▸"} Filters
              {filterCount ? ` (${filterCount})` : ""}
            </button>
            <button
              type="button"
              className={`${secondaryButtonClass} ${st.likely ? "border-amber-500 bg-amber-50" : ""}`}
              aria-pressed={st.likely}
              title="People whose name looks like a business (Inc, Ltd, LLC, Farm, Mill, Co., Corp, Company, Fibre, Studio…) or is used as a company name by other contacts"
              onClick={() => setState({ likely: !st.likely, type: "" })}
            >
              Probably Companies
            </button>
          </Can>
          <Can permission="contacts.favourites" level="edit">
            <div className="relative">
              <button
                type="button"
                className={secondaryButtonClass}
                aria-expanded={favMenu}
                onClick={() => setFavMenu(!favMenu)}
              >
                Favourites {favMenu ? "▾" : "▸"}
              </button>
              {favMenu && (
                <div className="absolute right-0 z-30 mt-1 w-[min(20rem,calc(100vw-1.5rem))] rounded-md border border-slate-200 bg-white p-2 text-sm shadow-lg">
                  {saved.length === 0 && (
                    <p className="px-1 py-1 text-slate-500">
                      No favourite filters yet.
                    </p>
                  )}
                  <ul className="space-y-0.5">
                    {saved.map((f) => (
                      <li key={f.id} className="flex items-center gap-1">
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate rounded px-1.5 py-1 text-left hover:bg-slate-50"
                          onClick={() => applyFavourite(f)}
                        >
                          {f.name}
                          {f.is_default && (
                            <span className="ml-1 text-xs text-slate-500">
                              (opens by default)
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="rounded px-1.5 py-1 text-xs text-blue-700 hover:bg-slate-50"
                          onClick={() => makeDefault(f)}
                        >
                          {f.is_default ? "Not Default" : "Make Default"}
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${f.name}`}
                          className="rounded px-1.5 py-1 text-slate-500 hover:bg-slate-50"
                          onClick={() => removeFavourite(f)}
                        >
                          ✕
                        </button>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className={`${secondaryButtonClass} mt-2 w-full`}
                    onClick={saveFavourite}
                  >
                    Save Current Filters
                  </button>
                </div>
              )}
            </div>
          </Can>
          <Can permission="contacts.views">
            <SearchSelect
              aria-label="Sort by"
              className={narrowInputClass}
              value={st.sort}
              onChange={(e) => setState({ sort: e.target.value as SortKey })}
            >
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>
                  Sort: {s.label}
                </option>
              ))}
            </SearchSelect>
            <button
              type="button"
              className={secondaryButtonClass}
              aria-label={
                st.dir === "asc"
                  ? "Ascending, change to descending"
                  : "Descending, change to ascending"
              }
              onClick={() =>
                setState({ dir: st.dir === "asc" ? "desc" : "asc" })
              }
            >
              {st.dir === "asc" ? "▲" : "▼"}
            </button>
            <SearchSelect
              aria-label="Group by"
              className={narrowInputClass}
              value={st.group}
              onChange={(e) => setState({ group: e.target.value as GroupKey })}
            >
              {GROUPS.map((g) => (
                <option key={g.value} value={g.value}>
                  {g.value ? `Group by ${g.label.toLowerCase()}` : g.label}
                </option>
              ))}
            </SearchSelect>
            <div
              className="flex overflow-hidden rounded-md border border-slate-300"
              role="group"
              aria-label="View"
            >
              <button
                type="button"
                aria-pressed={view === "cards"}
                className={`px-3 py-1.5 text-sm ${view === "cards" ? "bg-slate-900 text-white" : "bg-white"}`}
                onClick={() => setView("cards")}
              >
                Cards
              </button>
              <button
                type="button"
                aria-pressed={view === "list"}
                className={`px-3 py-1.5 text-sm ${view === "list" ? "bg-slate-900 text-white" : "bg-white"}`}
                onClick={() => setView("list")}
              >
                List
              </button>
            </div>
          </Can>
        </div>

        {showFilters && (
          <Can permission="contacts.filters">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-slate-200 bg-white p-3 print:hidden">
              <SearchSelect
                aria-label="Companies or people"
                className={narrowInputClass}
                value={st.type}
                onChange={(e) =>
                  setState({ type: e.target.value as ListState["type"] })
                }
              >
                <option value="">Companies and people</option>
                <option value="company">Companies</option>
                <option value="person">People</option>
              </SearchSelect>
              <SearchSelect
                aria-label="Country"
                className={narrowInputClass}
                value={st.country}
                onChange={(e) =>
                  setState({ country: e.target.value, state: "" })
                }
              >
                <option value="">Every country</option>
                {countries.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </SearchSelect>
              <SearchSelect
                aria-label="Province or state"
                className={narrowInputClass}
                value={st.state}
                onChange={(e) => setState({ state: e.target.value })}
              >
                <option value="">Every province or state</option>
                {states.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </SearchSelect>
              <div className="flex flex-wrap items-center gap-1.5">
                <SearchSelect
                  aria-label="Add a tag to the filter"
                  className={narrowInputClass}
                  value=""
                  onChange={(e) =>
                    e.target.value &&
                    setState({
                      tags: [...new Set([...st.tags, e.target.value])],
                    })
                  }
                >
                  <option value="">Tags: type to search</option>
                  {tags
                    .filter(
                      (t) =>
                        !st.tags.includes(t.value) &&
                        (!t.archived ||
                          all.some((c) => c.tags.includes(t.value))),
                    )
                    .map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.value}
                      </option>
                    ))}
                </SearchSelect>
                {st.tags.map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs"
                    style={tagStyle(tagColour.get(t))}
                  >
                    {t}
                    <button
                      type="button"
                      aria-label={`Remove the tag ${t} from the filter`}
                      onClick={() =>
                        setState({ tags: st.tags.filter((x) => x !== t) })
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              {yesNoSelect("Orders", st.orders, (v) => setState({ orders: v }))}
              <Can permission="machines">
                {yesNoSelect("Machines", st.machines, (v) =>
                  setState({ machines: v }),
                )}
              </Can>
              <Can permission="contacts.owner">
                <SearchSelect
                  aria-label="Owner"
                  className={narrowInputClass}
                  value={st.owner}
                  onChange={(e) => setState({ owner: e.target.value })}
                >
                  <option value="">Every owner</option>
                  <option value="none">No owner</option>
                  {owners.map((o) => (
                    <option key={o.email} value={o.email}>
                      {o.name}
                    </option>
                  ))}
                </SearchSelect>
              </Can>
              {dateRange(
                "Created",
                st.createdFrom,
                st.createdTo,
                (v) => setState({ createdFrom: v }),
                (v) => setState({ createdTo: v }),
              )}
              {dateRange(
                "Last updated",
                st.updatedFrom,
                st.updatedTo,
                (v) => setState({ updatedFrom: v }),
                (v) => setState({ updatedTo: v }),
              )}
              <label className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={st.archived}
                  onChange={(e) => setState({ archived: e.target.checked })}
                />
                {ACTION.showArchived}
              </label>
              {filterCount > 0 && (
                <button
                  type="button"
                  className="text-sm underline"
                  onClick={() =>
                    setState({
                      ...EMPTY_STATE,
                      q: st.q,
                      sort: st.sort,
                      dir: st.dir,
                      group: st.group,
                    })
                  }
                >
                  Clear Filters
                </button>
              )}
            </div>
          </Can>
        )}

        {st.likely && (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 print:hidden">
            People whose name looks like a business, or is used as a company
            name by other contacts. Review them, select the ones that are
            companies and choose “Change Type to Company”.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2 text-sm print:hidden">
          <span className="text-slate-600">
            {loading
              ? "Loading…"
              : `${rows.length} ${rows.length === 1 ? "contact" : "contacts"}`}
            {chosen.length > 0 && ` · ${chosen.length} selected`}
          </span>
          {canSelect && rows.length > 0 && (
            <Can permission="contacts.select">
              {!st.group && !onPage && (
                <button
                  type="button"
                  className="text-xs underline"
                  onClick={() =>
                    setSelected(
                      new Set([...selected, ...pageList.map((r) => r.id)]),
                    )
                  }
                >
                  Select All on This Page
                </button>
              )}
              {rows.some((r) => !selected.has(r.id)) && (
                <button
                  type="button"
                  className="text-xs underline"
                  onClick={() =>
                    setSelected(
                      new Set([...selected, ...rows.map((r) => r.id)]),
                    )
                  }
                >
                  Select All Matching the Filter ({rows.length})
                </button>
              )}
              {chosen.length > 0 && (
                <button
                  type="button"
                  className="text-xs underline"
                  onClick={() => setSelected(new Set())}
                >
                  {ACTION.clearSelection}
                </button>
              )}
            </Can>
          )}
          <span className="ml-auto flex flex-wrap gap-2">
            {chosen.length > 0 && (
              <Can permission="contacts.type" level="edit">
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() => setDialog({ type: true })}
                >
                  Change Type to Company
                </button>
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() => setDialog({ type: false })}
                >
                  Change Type to Person
                </button>
              </Can>
            )}
            <Can permission="contacts.merge" level="edit">
              {chosen.length >= 2 && (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() => setDialog({ merge: chosen })}
                >
                  Merge Selected
                </button>
              )}
            </Can>
            <Can permission="contacts.archive" level="edit">
              {chosen.length > 0 && (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() => archiveSelected(!st.archived)}
                >
                  {st.archived ? ACTION.restore : ACTION.archive} Selected
                </button>
              )}
            </Can>
            <Can permission="contacts.export">
              <button
                type="button"
                className={secondaryButtonClass}
                onClick={() => exportRows("csv")}
                disabled={rows.length === 0}
              >
                Export CSV{chosen.length ? ` (${chosen.length})` : ""}
              </button>
              <button
                type="button"
                className={secondaryButtonClass}
                onClick={() => exportRows("xlsx")}
                disabled={rows.length === 0}
              >
                Export Excel{chosen.length ? ` (${chosen.length})` : ""}
              </button>
            </Can>
          </span>
        </div>

        {error && (
          <p className="text-sm text-red-700">
            The contacts could not be loaded: {error}
          </p>
        )}
        {!loading && rows.length === 0 && (
          <p className="rounded-lg border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
            {all.length === 0
              ? "No contacts yet."
              : "No contacts match these filters."}
          </p>
        )}

        {!st.group ? (
          rows.length > 0 && (
            <>
              <div className="flex justify-end">
                <Pager
                  info={info}
                  label="Pages"
                  onPage={(page) => setState({ page }, true)}
                />
              </div>
              {body(pageList)}
              <div className="flex justify-end">
                <Pager
                  info={info}
                  label="Pages (bottom)"
                  onPage={(page) => setState({ page }, true)}
                />
              </div>
            </>
          )
        ) : (
          <div className="space-y-2">
            {groups.map((g) => {
              const open = openGroups.has(g.key) || groups.length === 1;
              const gi = pageInfo(g.rows.length, groupPages[g.key] ?? 1);
              return (
                <section
                  key={g.key}
                  className="rounded-lg border border-slate-200 bg-white"
                >
                  <div className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <Can permission="contacts.views">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-2 text-left font-medium"
                        aria-expanded={open}
                        onClick={() => {
                          const next = new Set(openGroups);
                          if (open) next.delete(g.key);
                          else next.add(g.key);
                          setOpenGroups(next);
                        }}
                      >
                        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
                        {st.group === "country" && g.key && countryFlag(g.key)}
                        <span className="truncate">{g.label}</span>
                        <span className="text-sm font-normal text-slate-500">
                          ({g.rows.length})
                        </span>
                      </button>
                    </Can>
                    {open && gi.pages > 1 && (
                      <Pager
                        info={gi}
                        label={`Pages of ${g.label}`}
                        onPage={(page) =>
                          setGroupPages({ ...groupPages, [g.key]: page })
                        }
                      />
                    )}
                  </div>
                  {open && (
                    <div className="border-t border-slate-100 p-2">
                      {body(pageRows(g.rows, gi) as Contact[])}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

        {dialog === "import" && (
          <ContactImportDialog
            existing={all}
            onClose={() => setDialog(null)}
            onDone={() => {
              void load();
            }}
          />
        )}
        {dialog === "duplicates" && (
          <DuplicatesDialog
            byId={byId}
            onClose={() => setDialog(null)}
            onReview={(pair) => setDialog({ merge: pair })}
          />
        )}
        {dialog && typeof dialog === "object" && "merge" in dialog && (
          <MergeDialog
            contacts={dialog.merge}
            onClose={() => setDialog(null)}
            onMerged={(keep) => {
              setDialog(null);
              setSelected(new Set());
              navigate(`/contacts/${keep}`);
            }}
          />
        )}
        {dialog && typeof dialog === "object" && "type" in dialog && (
          <ChangeTypeDialog
            ids={chosen.map((c) => c.id)}
            toCompany={dialog.type}
            onClose={() => setDialog(null)}
            onDone={() => {
              setDialog(null);
              setSelected(new Set());
              void load();
            }}
          />
        )}
      </div>
    </Can>
  );
}
