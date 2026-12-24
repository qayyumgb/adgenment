"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { Check, Lightbulb } from "lucide-react";
import { useApiClient, type CommandView } from "@/lib/api";
import { Button } from "@/components/app/ui";

/**
 * "Ask for this" under something Command couldn't do: tells the Advertix team
 * (superadmin › Requests), with an optional note on what would help. Free.
 */
export function AskForThis({ cmd, onDone, className }: { cmd: CommandView; onDone: (c: CommandView) => void; className?: string }) {
  const api = useApiClient();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (cmd.requested) {
    return (
      <div className={className}>
        <span className="flex items-start gap-2 text-sm text-ink-2 [text-wrap:pretty]">
          <Check size={16} className="mt-0.5 flex-none text-pos" aria-hidden="true" />
          Thanks. The Advertix team sees this, and it helps decide what Command learns next.
        </span>
      </div>
    );
  }

  const send = async () => {
    setBusy(true);
    try {
      const { command } = await api.requestCommand(cmd.id, note.trim());
      onDone(command);
      setOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "That didn't send. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={className}>
      {!open ? (
        <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-sm text-ink-2">{cmd.gap === "blocked" ? "Want Command to handle this?" : "Want Command to do this?"}</span>
          <Button variant="secondary" size="sm" icon={<Lightbulb size={15} />} onClick={() => setOpen(true)}>
            Ask for this
          </Button>
        </span>
      ) : (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-ink-2">What would help? (optional)</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value.slice(0, 500))}
              rows={2}
              autoFocus
              placeholder="e.g. Show me last week's results for this campaign"
              disabled={busy}
              className="min-h-[64px] resize-y rounded-ctl border border-line-2 bg-surface px-3 py-2 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand focus:ring-[3px] focus:ring-brand-soft"
            />
          </label>
          <span className="flex flex-wrap items-center gap-2 max-[599px]:[&>*]:flex-1">
            <Button variant="primary" size="sm" onClick={() => void send()} loading={busy}>
              Send to the Advertix team
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
          </span>
        </div>
      )}
    </div>
  );
}
