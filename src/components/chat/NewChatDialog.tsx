// @permission-scope chat
import { useEffect, useState } from "react";
import { useChatNav } from "../../lib/chatNav";
import {
  linkPayload,
  PeoplePicker,
  TaskLinkPicker,
  type TaskLinkValue,
} from "./TaskParts";
import { toast } from "sonner";
import Can from "../Can";
import {
  buttonClass,
  Field,
  inputClass,
  Modal,
  secondaryButtonClass,
} from "../form";
import { useAuth } from "../../lib/auth";
import type { Person } from "../../lib/chat";
import { friendlyError } from "../../lib/format";
import { usePermissions } from "../../lib/permissions";
import { supabase } from "../../lib/supabase";
import { useLiveVersion } from "../../lib/live";

/** Start a direct message (one person), a group chat (a name and several people) or a task (a named topic with its first chat). */
export default function NewChatDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const { can } = usePermissions();
  const { session } = useAuth();
  const me = session?.user.email?.toLowerCase() ?? "";
  const nav = useChatNav();
  const [mode, setMode] = useState<"direct" | "group" | "task">(
    can("chat.direct", "edit")
      ? "direct"
      : can("chat.groups", "edit")
        ? "group"
        : "task",
  );
  const [task, setTask] = useState({
    title: "",
    description: "",
    channel: "General",
  });
  const [link, setLink] = useState<TaskLinkValue>({ kind: "", id: "" });
  const [people, setPeople] = useState<Person[]>([]);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const liveVersion = useLiveVersion(["chat_people"]);
  useEffect(() => {
    supabase
      ?.rpc("chat_people")
      .then(({ data }) =>
        setPeople(
          ((data as Person[] | null) ?? []).filter((p) => p.email !== me),
        ),
      );
  }, [me, liveVersion]);

  const shown = people.filter((p) =>
    `${p.name} ${p.email}`.toLowerCase().includes(q.trim().toLowerCase()),
  );

  async function startDirect(email: string) {
    if (!supabase) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("start_direct_chat", {
      p_email: email,
    });
    setBusy(false);
    if (error) return toast.error(friendlyError(error));
    onCreated();
    nav.open(data as string);
  }

  async function createGroup() {
    if (!supabase) return;
    if (!name.trim()) return toast.error("Give the group chat a name.");
    if (!picked.size) return toast.error("Pick at least one person.");
    setBusy(true);
    const { data, error } = await supabase.rpc("create_group_chat", {
      p_name: name.trim(),
      p_emails: [...picked],
    });
    setBusy(false);
    if (error) return toast.error(friendlyError(error));
    onCreated();
    nav.open(data as string);
  }

  async function createTask() {
    if (!supabase) return;
    if (!task.title.trim()) return toast.error("Give the task a name.");
    if (link.kind && !link.id)
      return toast.error(
        "Choose what the task is linked to, or choose Not linked.",
      );
    setBusy(true);
    const { data, error } = await supabase.rpc("create_chat_task", {
      p: {
        title: task.title.trim(),
        description: task.description,
        channel: task.channel,
        emails: [...picked],
        ...linkPayload(link),
      },
    });
    setBusy(false);
    if (error) return toast.error(friendlyError(error));
    onCreated();
    nav.open((data as { conversation_id: string }).conversation_id);
  }

  return (
    <Modal
      title="New Chat"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button
            type="button"
            className={secondaryButtonClass}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          {mode === "group" && (
            <Can permission="chat.groups" level="edit">
              <button
                type="button"
                className={buttonClass}
                onClick={createGroup}
                disabled={busy}
              >
                Create Group Chat
              </button>
            </Can>
          )}
          {mode === "task" && (
            <Can permission="chat.tasks" level="edit">
              <button
                type="button"
                className={buttonClass}
                onClick={createTask}
                disabled={busy}
              >
                Create Task
              </button>
            </Can>
          )}
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex gap-2" role="tablist">
          <Can permission="chat.direct" level="edit">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "direct"}
              className={mode === "direct" ? buttonClass : secondaryButtonClass}
              onClick={() => setMode("direct")}
            >
              Direct Message
            </button>
          </Can>
          <Can permission="chat.groups" level="edit">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "group"}
              className={mode === "group" ? buttonClass : secondaryButtonClass}
              onClick={() => setMode("group")}
            >
              Group Chat
            </button>
          </Can>
          <Can permission="chat.tasks" level="edit">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "task"}
              className={mode === "task" ? buttonClass : secondaryButtonClass}
              onClick={() => setMode("task")}
            >
              Task
            </button>
          </Can>
        </div>
        {mode === "task" && (
          <Can permission="chat.tasks" level="edit">
            <div className="space-y-3">
              <p className="text-xs text-slate-500">
                A task is a named topic with one or more separate chats, each
                with its own people. Start with one chat now and add more from
                its Details.
              </p>
              <Field label="Task name" htmlFor="nc-task">
                <input
                  id="nc-task"
                  className={inputClass}
                  maxLength={120}
                  value={task.title}
                  placeholder="For example Frame redesign"
                  onChange={(e) => setTask({ ...task, title: e.target.value })}
                />
              </Field>
              <Field label="Description (optional)" htmlFor="nc-task-desc">
                <textarea
                  id="nc-task-desc"
                  className={inputClass}
                  rows={2}
                  maxLength={2000}
                  value={task.description}
                  onChange={(e) =>
                    setTask({ ...task, description: e.target.value })
                  }
                />
              </Field>
              <TaskLinkPicker
                value={link}
                onChange={setLink}
                idPrefix="nc-link"
              />
              <Field label="Name of the first chat" htmlFor="nc-channel">
                <input
                  id="nc-channel"
                  className={inputClass}
                  maxLength={80}
                  value={task.channel}
                  onChange={(e) =>
                    setTask({ ...task, channel: e.target.value })
                  }
                />
              </Field>
              <PeoplePicker
                people={people}
                picked={picked}
                onChange={setPicked}
              />
            </div>
          </Can>
        )}
        {mode === "group" && (
          <Field label="Group chat name" htmlFor="nc-name">
            <input
              id="nc-name"
              className={inputClass}
              value={name}
              placeholder="For example Calgary install"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        )}
        {mode !== "task" && (
          <>
            <input
              type="search"
              aria-label="Find a person"
              className={inputClass}
              placeholder="Find a person"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 text-sm">
              {shown.length === 0 && (
                <li className="p-3 text-slate-500">No one matches.</li>
              )}
              {shown.map((p) => (
                <li key={p.email}>
                  {mode === "direct" ? (
                    <button
                      type="button"
                      className="w-full px-3 py-2 text-left hover:bg-slate-50"
                      disabled={busy}
                      onClick={() => startDirect(p.email)}
                    >
                      {p.name}{" "}
                      <span className="text-xs text-slate-500">{p.email}</span>
                    </button>
                  ) : (
                    <label className="flex items-center gap-2 px-3 py-2">
                      <input
                        type="checkbox"
                        checked={picked.has(p.email)}
                        onChange={() =>
                          setPicked((s) => {
                            const n = new Set(s);
                            if (n.has(p.email)) n.delete(p.email);
                            else n.add(p.email);
                            return n;
                          })
                        }
                      />
                      {p.name}{" "}
                      <span className="text-xs text-slate-500">{p.email}</span>
                    </label>
                  )}
                </li>
              ))}
            </ul>
            {mode === "group" && (
              <p className="text-xs text-slate-500">
                {picked.size} selected. Only the people in a group chat can read
                it.
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
